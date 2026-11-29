import { describe, expect, it } from 'vitest';
import { CapabilityRegistry } from '../src/decision/registry';
import { Router } from '../src/decision/router';
import { PeerDirectory } from '../src/decision/peerDirectory';
import type { PeerDecision, PeerDecisionInput, PeerDecisionModule } from '../src/decision/peerDecision';
import type { CapabilityEntry, PeerDescriptorPayload } from '../src/protocol/types';
import { DEFAULT_ROUTING } from '../src/config/config';

const localEntries: CapabilityEntry[] = [
  { agentId: 'oc-1', instanceId: 'oc-1', tags: ['java', 'backend'], maxConcurrency: 2, status: 'healthy', source: 'local', version: 1 },
  { agentId: 'oc-2', instanceId: 'oc-2', tags: ['frontend'], maxConcurrency: 1, status: 'healthy', source: 'local', version: 1 },
];

const remoteEntries: CapabilityEntry[] = [
  { agentId: 'oc-b', instanceId: 'oc-b', tags: ['gpu', 'cuda'], maxConcurrency: 1, status: 'healthy', source: 'peer', peerId: 'x-b', version: 1 },
  { agentId: 'oc-c', instanceId: 'oc-c', tags: ['gpu'], maxConcurrency: 2, status: 'healthy', source: 'peer', peerId: 'x-c', version: 1 },
];

function descriptor(id: string, tags: string[], summary: string): PeerDescriptorPayload {
  return {
    id,
    name: id,
    summary,
    tags,
    domains: [{ id: tags[0] ?? 'general', description: summary }],
    whenToUse: tags,
    notFor: [],
    version: '1',
    hash: `hash-${id}`,
    share: 'summary',
  };
}

class FakeDecision implements PeerDecisionModule {
  readonly calls: PeerDecisionInput[] = [];
  constructor(private readonly result: PeerDecision | null) {}
  async select(input: PeerDecisionInput): Promise<PeerDecision | null> {
    this.calls.push(input);
    return this.result;
  }
}

function setup(options: {
  decision?: PeerDecisionModule;
  peerActive?: boolean;
  peerReady?: boolean;
  allowTagFallback?: boolean;
  minConfidence?: number;
} = {}) {
  const registry = new CapabilityRegistry({ local: () => localEntries });
  registry.setPeer('x-b', [remoteEntries[0]]);
  registry.setPeer('x-c', [remoteEntries[1]]);
  const directory = new PeerDirectory();
  directory.set('x-b', descriptor('x-b', ['gpu', 'cuda'], 'GPU and CUDA specialist'));
  directory.set('x-c', descriptor('x-c', ['gpu', 'ml'], 'GPU and ML specialist'));
  const router = new Router({
    registry,
    peerDirectory: directory,
    peerDecision: options.decision,
    peerSelection: {
      ...DEFAULT_ROUTING.peerSelection,
      allowTagFallback: options.allowTagFallback ?? true,
      minConfidence: options.minConfidence ?? 0.6,
    },
    isPeerActive: () => options.peerActive ?? true,
    isPeerReady: () => options.peerReady ?? true,
    loadOf: () => 0,
    peerLoadOf: (peerId) => (peerId === 'x-c' ? 3 : 1),
  });
  return { registry, directory, router };
}

describe('router', () => {
  it('prefers an explicit local target', async () => {
    const { router } = setup();
    const decision = await router.route({ text: 'x', traceId: 't', target: 'local:oc-2' });
    expect(decision.kind).toBe('local');
    expect(decision.agentId).toBe('oc-2');
  });

  it('does not silently reroute an unavailable explicit target even when tags match', async () => {
    const { router } = setup();
    const decision = await router.route({ text: 'x', traceId: 't', target: 'local:missing', tags: ['java'] });
    expect(decision.kind).toBe('user');
    expect(decision.reason).toContain('explicit target');
  });

  it('routes explicitly to a ready peer', async () => {
    const { router } = setup();
    const decision = await router.route({ text: 'x', traceId: 't', target: 'peer:x-b' });
    expect(decision.kind).toBe('peer');
    expect(decision.peerId).toBe('x-b');
    expect(decision.agentId).toBe('oc-b');
    expect(decision.peerName).toBe('x-b');
  });

  it('does not execute an explicit peer before describe ready', async () => {
    const { router } = setup({ peerReady: false });
    const decision = await router.route({ text: 'x', traceId: 't', target: 'peer:x-b' });
    expect(decision.kind).toBe('user');
  });

  it('routes to an exact peer agent and fails closed when that agent is missing', async () => {
    const registry = new CapabilityRegistry({ local: () => localEntries });
    const second = { ...remoteEntries[0], agentId: 'oc-b2', instanceId: 'oc-b2', tags: ['gpu', 'special'] };
    registry.setPeer('x-b', [remoteEntries[0], second]);
    const router = new Router({
      registry,
      peerSelection: { ...DEFAULT_ROUTING.peerSelection, minConfidence: 0.6 },
      isPeerActive: () => true,
      isPeerReady: () => true,
      loadOf: (_agentId, peerId) => (peerId === 'x-b' ? 1 : 0),
      peerLoadOf: () => 1,
    });
    const exact = await router.route({ text: 'x', traceId: 't', target: 'peer:x-b/oc-b2' });
    expect(exact).toMatchObject({ kind: 'peer', peerId: 'x-b', agentId: 'oc-b2' });
    const missing = await router.route({ text: 'x', traceId: 't', target: 'peer:x-b/missing' });
    expect(missing.kind).toBe('user');
    const legacy = await router.route({ text: 'x', traceId: 't', target: 'peer:x-b', tags: ['special'] });
    expect(legacy).toMatchObject({ kind: 'peer', peerId: 'x-b', agentId: 'oc-b2' });
  });

  it('matches exact local tags before remote tags', async () => {
    const { router } = setup();
    const decision = await router.route({ text: 'x', traceId: 't', tags: ['java'] });
    expect(decision.kind).toBe('local');
    expect(decision.agentId).toBe('oc-1');
  });

  it('routes to a unique remote tag match without LLM', async () => {
    const decisionModule = new FakeDecision(null);
    const { router } = setup({ decision: decisionModule });
    const decision = await router.route({ text: 'x', traceId: 't', tags: ['cuda'] });
    expect(decision.kind).toBe('peer');
    expect(decision.peerId).toBe('x-b');
    expect(decision.agentId).toBe('oc-b');
    expect(decisionModule.calls).toHaveLength(0);
  });

  it('passes the latest five conversation messages to the LLM decision', async () => {
    const decisionModule = new FakeDecision({ peerId: 'x-c', confidence: 0.9, reason: 'history match' });
    const { router } = setup({ decision: decisionModule });
    const recentMessages = [
      { role: 'user' as const, content: 'first' },
      { role: 'assistant' as const, content: 'second' },
      { role: 'user' as const, content: 'third' },
      { role: 'assistant' as const, content: 'fourth' },
      { role: 'user' as const, content: 'fifth' },
      { role: 'assistant' as const, content: 'sixth' },
    ];
    await router.route({ text: 'next', traceId: 't', tags: ['gpu'], recentMessages });
    expect(decisionModule.calls[0].recentMessages?.map((message) => message.content)).toEqual([
      'second',
      'third',
      'fourth',
      'fifth',
      'sixth',
    ]);
  });

  it('uses the peer decision module when multiple remote peers match tags', async () => {
    const decisionModule = new FakeDecision({ peerId: 'x-c', confidence: 0.9, reason: 'ML domain' });
    const { router } = setup({ decision: decisionModule });
    const decision = await router.route({ text: 'train a model', traceId: 't', tags: ['gpu'] });
    expect(decision.kind).toBe('peer');
    expect(decision.peerId).toBe('x-c');
    expect(decision.decisionSource).toBe('llm');
    expect(decisionModule.calls[0].candidates.map((candidate) => candidate.peerId).sort()).toEqual(['x-b', 'x-c']);
    expect(decisionModule.calls[0].candidates.some((candidate) => candidate.name === 'oc-1')).toBe(false);
  });

  it('uses semantic peer selection when tags do not match exactly', async () => {
    const decisionModule = new FakeDecision({ peerId: 'x-b', confidence: 0.75, reason: 'GPU task' });
    const { router } = setup({ decision: decisionModule });
    const decision = await router.route({ text: 'run cuda kernel', traceId: 't', tags: ['ml'] });
    expect(decision.kind).toBe('peer');
    expect(decision.peerId).toBe('x-b');
    expect(decision.agentId).toBe('oc-b');
  });

  it('falls back to least load when LLM confidence is low', async () => {
    const decisionModule = new FakeDecision({ peerId: 'x-c', confidence: 0.2, reason: 'unsure' });
    const { router } = setup({ decision: decisionModule, minConfidence: 0.6 });
    const decision = await router.route({ text: 'x', traceId: 't', tags: ['gpu'] });
    expect(decision.kind).toBe('peer');
    expect(decision.peerId).toBe('x-b');
    expect(decision.agentId).toBe('oc-b');
    expect(decision.decisionSource).toBe('fallback');
  });

  it('falls back to local primary when remote entries are not ready', async () => {
    const { router } = setup({ peerReady: false });
    const decision = await router.route({ text: 'x', traceId: 't', tags: ['gpu'] });
    expect(decision.kind).toBe('local');
    expect(decision.agentId).toBe('oc-1');
    expect(decision.decisionSource).toBe('fallback');
  });

  it('falls back to local primary when no descriptor/rules match', async () => {
    const { router } = setup();
    const decision = await router.route({ text: 'x', traceId: 't', tags: ['unmatched'] });
    expect(decision.kind).toBe('local');
    expect(decision.agentId).toBe('oc-1');
    expect(decision.candidates.length).toBeGreaterThan(0);
  });

  it('exposes candidates for the route card', async () => {
    const { router } = setup();
    const decision = await router.route({ text: 'x', traceId: 't' });
    expect(decision.candidates.map((c) => c.agentId).sort()).toEqual(['oc-1', 'oc-2', 'oc-b', 'oc-c']);
  });
});
