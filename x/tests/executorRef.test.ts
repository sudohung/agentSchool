import { describe, expect, it } from 'vitest';
import {
  executorKey,
  parseExecutorRef,
} from '../src/decision/executorRef';

const ctx = {
  localNodeId: 'x-a',
  resolvePeerAgent: (peerId: string) => (peerId === 'x-b' ? 'role-a' : undefined),
};

describe('parseExecutorRef', () => {
  it('parses local and bare targets as opencode executors', () => {
    expect(parseExecutorRef('local:oc-1', ctx)).toMatchObject({
      provider: 'opencode',
      nodeId: 'x-a',
      agentId: 'oc-1',
    });
    expect(parseExecutorRef('oc-1', ctx)).toMatchObject({
      provider: 'opencode',
      nodeId: 'x-a',
      agentId: 'oc-1',
    });
  });

  it('parses peer targets with and without an explicit agent', () => {
    expect(parseExecutorRef('peer:x-b/role-b', ctx)).toMatchObject({
      provider: 'xpeer',
      nodeId: 'x-b',
      agentId: 'role-b',
    });
    expect(parseExecutorRef('peer:x-b', ctx)).toMatchObject({
      provider: 'xpeer',
      nodeId: 'x-b',
      agentId: 'role-a',
    });
  });

  it('parses canonical URIs and keeps keys stable', () => {
    const ref = parseExecutorRef('xpeer://x-b/role-b', ctx);
    expect(ref?.uri).toBe('xpeer://x-b/role-b');
    expect(executorKey(ref!)).toBe('xpeer|x-b|role-b');
    const roundTrip = parseExecutorRef(ref!.uri, ctx);
    expect(roundTrip?.provider).toBe('xpeer');
    expect(roundTrip?.nodeId).toBe('x-b');
    expect(roundTrip?.agentId).toBe('role-b');
  });

  it('rejects empty input', () => {
    expect(parseExecutorRef('   ', ctx)).toBeUndefined();
  });
});
