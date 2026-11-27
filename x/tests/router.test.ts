import { describe, expect, it } from 'vitest';
import { CapabilityRegistry } from '../src/decision/registry';
import { Router } from '../src/decision/router';
import type { CapabilityEntry } from '../src/protocol/types';
import type { LlmDecider } from '../src/decision/llm';

const localEntries: CapabilityEntry[] = [
  { agentId: 'oc-1', instanceId: 'oc-1', tags: ['java', 'backend'], maxConcurrency: 2, status: 'healthy', source: 'local', version: 1 },
  { agentId: 'oc-2', instanceId: 'oc-2', tags: ['frontend'], maxConcurrency: 1, status: 'healthy', source: 'local', version: 1 },
];

const remoteEntries: CapabilityEntry[] = [
  { agentId: 'oc-9', instanceId: 'oc-9', tags: ['gpu', 'java'], maxConcurrency: 1, status: 'healthy', source: 'peer', peerId: 'x-b', version: 1 },
];

function setup(decider?: LlmDecider, peerActive = true) {
  const registry = new CapabilityRegistry({ local: () => localEntries });
  registry.setPeer('x-b', remoteEntries);
  const router = new Router({
    registry,
    isPeerActive: () => peerActive,
    loadOf: () => 0,
    decider,
  });
  return { registry, router };
}

describe('router', () => {
  it('prefers an explicit local target', async () => {
    const { router } = setup();
    const decision = await router.route({ text: 'x', traceId: 't', target: 'local:oc-2' });
    expect(decision.kind).toBe('local');
    expect(decision.agentId).toBe('oc-2');
  });

  it('routes explicitly to a peer', async () => {
    const { router } = setup();
    const decision = await router.route({ text: 'x', traceId: 't', target: 'peer:x-b' });
    expect(decision.kind).toBe('peer');
    expect(decision.peerId).toBe('x-b');
  });

  it('matches exact local tags before remote tags', async () => {
    const { router } = setup();
    const decision = await router.route({ text: 'x', traceId: 't', tags: ['java'] });
    expect(decision.kind).toBe('local');
    expect(decision.agentId).toBe('oc-1');
  });

  it('falls back to remote tag match when local has none', async () => {
    const { router } = setup();
    const decision = await router.route({ text: 'x', traceId: 't', tags: ['gpu'] });
    expect(decision.kind).toBe('peer');
    expect(decision.peerId).toBe('x-b');
  });

  it('ignores remote entries when the peer is disconnected', async () => {
    const { router } = setup(undefined, false);
    const decision = await router.route({ text: 'x', traceId: 't', tags: ['gpu'] });
    expect(decision.kind).toBe('user');
  });

  it('uses the LLM decider only as a fallback', async () => {
    const decider: LlmDecider = {
      choose: async () => ({ agentId: 'oc-2', reason: 'frontend task' }),
    };
    const { router } = setup(decider);
    const decision = await router.route({ text: 'build a page', traceId: 't' });
    expect(decision.kind).toBe('local');
    expect(decision.agentId).toBe('oc-2');
    expect(decision.reason).toContain('llm');
  });

  it('asks the user when nothing matches', async () => {
    const { router } = setup();
    const decision = await router.route({ text: 'x', traceId: 't', tags: ['unmatched'] });
    expect(decision.kind).toBe('user');
    expect(decision.candidates.length).toBeGreaterThan(0);
  });

  it('exposes the full candidate list for the web route card', async () => {
    const { router } = setup();
    const decision = await router.route({ text: 'x', traceId: 't' });
    expect(decision.candidates.map((c) => c.agentId).sort()).toEqual(['oc-1', 'oc-2', 'oc-9']);
  });
});
