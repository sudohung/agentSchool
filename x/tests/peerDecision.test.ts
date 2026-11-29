import { describe, expect, it } from 'vitest';
import { AgentPool, type AgentClient } from '../src/pool/pool';
import { AgentPoolDecisionModule, buildPrompt, parseDecision } from '../src/decision/agentPoolDecision';
import { silentLogger } from '../src/logger';
import type { AgentEvent } from '../src/agent/types';
import { TEST_AGENT_CAPABILITIES } from './helpers/agentCapabilities';
import type { PeerCandidate } from '../src/decision/peerDecision';

class DecisionClient implements AgentClient {
  readonly provider = 'fake';
  readonly capabilities = TEST_AGENT_CAPABILITIES;
  listeners = new Set<(event: AgentEvent) => void>();
  response: string;
  created?: { title?: string; model?: string; agent?: string };
  constructor(response: string) {
    this.response = response;
  }
  async health() { return true; }
  async createSession(input?: { title?: string; model?: string; agent?: string }) {
    this.created = input;
    return { id: 'decision-session' };
  }
  async prompt(sessionId: string, _text: string) {
    setTimeout(() => {
      this.emit({ type: 'message.part.updated', properties: { part: { id: 'p1', sessionID: sessionId, type: 'text', text: this.response } } });
      this.emit({ type: 'session.idle', properties: { sessionID: sessionId } });
    }, 5);
    return {};
  }
  async abort() {}
  async replyPermission() {}
  async answerQuestion() {}
  onEvent(listener: (event: AgentEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  startEvents() {}
  stopEvents() {}
  private emit(event: AgentEvent) {
    for (const listener of this.listeners) listener(event);
  }
}

const candidates: PeerCandidate[] = [
  {
    peerId: 'x-b',
    name: 'x-b',
    summary: 'Java backend',
    tags: ['java'],
    domains: [{ id: 'java', description: 'Java' }],
    whenToUse: ['Java'],
    notFor: [],
    health: 'healthy',
    activeSessions: 0,
    maxConcurrency: 2,
  },
  {
    peerId: 'x-c',
    name: 'x-c',
    summary: 'GPU ML',
    tags: ['gpu'],
    domains: [{ id: 'gpu', description: 'GPU' }],
    whenToUse: ['GPU'],
    notFor: [],
    health: 'healthy',
    activeSessions: 1,
    maxConcurrency: 2,
  },
];

describe('peer decision module', () => {
  it('selects a candidate through the internal x-router profile', async () => {
    const client = new DecisionClient(JSON.stringify({ peerId: 'x-c', confidence: 0.91, reason: 'GPU match' }));
    const pool = new AgentPool({
      profiles: [
        { id: 'oc-1', instanceId: 'oc-1', baseUrl: 'http://a', tags: ['java'], maxConcurrency: 1, enabled: true },
        { id: 'x-router', instanceId: 'oc-1', baseUrl: 'http://a', model: 'qwenplatform/auto', agent: 'decision', tags: ['internal'], maxConcurrency: 1, enabled: true, internal: true },
      ],
      globalConcurrency: 2,
      clientFactory: () => client,
      healthIntervalMs: 60000,
      logger: silentLogger,
    });
    const module = new AgentPoolDecisionModule({ pool, profileId: 'x-router', logger: silentLogger });
    const decision = await module.select({ text: 'train model', tags: ['gpu'], candidates, timeoutMs: 2000 });
    expect(decision).toMatchObject({ peerId: 'x-c', confidence: 0.91 });
    expect(client.created).toMatchObject({ model: 'qwenplatform/auto', agent: 'decision' });
  });

  it('returns null for invalid or low-quality provider output', async () => {
    expect(parseDecision('not json', candidates)).toBeNull();
    expect(parseDecision('{"peerId":"x-z","confidence":0.9}', candidates)).toBeNull();
    expect(parseDecision('```json\n{"peerId":"x-b","confidence":0.5,"reason":"ok"}\n```', candidates)).toMatchObject({
      peerId: 'x-b',
      confidence: 0.5,
    });
  });

  it('builds a bounded prompt containing only candidates', () => {
    const prompt = buildPrompt({ text: 'task', tags: ['gpu'], candidates, timeoutMs: 1000 }, 2000);
    expect(prompt.length).toBeLessThanOrEqual(2000);
    expect(prompt).toContain('x-b');
    expect(prompt).toContain('x-c');
    expect(prompt).toContain('untrusted');
    expect(prompt).toContain('recentMessages');
  });

  it('preserves candidates when recent history exceeds the prompt budget', () => {
    const history = Array.from({ length: 5 }, (_, index) => ({
      role: index % 2 ? 'assistant' as const : 'user' as const,
      content: `history-${index}-` + 'x'.repeat(2000),
    }));
    const prompt = buildPrompt({
      text: 'next task',
      tags: ['gpu'],
      candidates,
      timeoutMs: 1000,
      recentMessages: history,
    }, 2000);
    expect(prompt.length).toBeLessThanOrEqual(2000);
    expect(prompt).toContain('x-b');
    expect(prompt).toContain('x-c');
    expect(prompt).toContain('recentMessages');
    const payload = prompt.split('PAYLOAD:\n').at(-1) ?? '';
    expect(() => JSON.parse(payload)).not.toThrow();
  });

  it('includes recent conversation messages in the decision prompt', () => {
    const prompt = buildPrompt({
      text: 'next task',
      tags: ['gpu'],
      candidates,
      timeoutMs: 1000,
      recentMessages: [
        { role: 'user', content: 'previous user message' },
        { role: 'assistant', content: 'previous assistant message' },
      ],
    }, 4000);
    expect(prompt).toContain('previous user message');
    expect(prompt).toContain('previous assistant message');
  });
});
