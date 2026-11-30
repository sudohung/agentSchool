import { afterEach, describe, expect, it, vi } from 'vitest';
import { TopologyFlowMonitor } from '../src/access/topologyFlowMonitor';
import type { SessionEvent } from '../src/session/sessionManager';
import type { SessionRecord, TurnRecord } from '../src/store/dao';

describe('topology flow monitor', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function createMonitor() {
    const listeners = new Set<(event: SessionEvent) => void>();
    const turns = new Map<string, TurnRecord>();
    const sessions = new Map<string, SessionRecord>();
    const monitor = new TopologyFlowMonitor({
      sessions: {
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        getSession(id) {
          return sessions.get(id);
        },
      },
      store: {
        turns: {
          get(id) {
            return turns.get(id);
          },
        },
      },
    });
    return {
      monitor,
      turns,
      sessions,
      emit(event: SessionEvent) {
        for (const listener of listeners) listener(event);
      },
      listenerCount() {
        return listeners.size;
      },
    };
  }

  it('starts lazily and stops after the admin stops polling', () => {
    vi.useFakeTimers();
    const { monitor, listenerCount } = createMonitor();
    expect(listenerCount()).toBe(0);
    monitor.snapshot();
    expect(listenerCount()).toBe(1);
    vi.advanceTimersByTime(12_500);
    expect(listenerCount()).toBe(0);
    monitor.snapshot();
    expect(listenerCount()).toBe(1);
    monitor.dispose();
    expect(listenerCount()).toBe(0);
  });

  it('maps route and result events to topology node flows', () => {
    vi.useFakeTimers();
    const { monitor, turns, sessions, emit } = createMonitor();
    monitor.snapshot();
    const cursor = 0;
    sessions.set('web-session', {
      id: 'web-session',
      ownerNode: 'x-a',
      channel: 'web',
      status: 'running',
    } as SessionRecord);
    turns.set('peer-turn', {
      id: 'peer-turn',
      sessionId: 'web-session',
      status: 'running',
      startedAt: Date.now(),
      agentId: 'oc-b',
      agentScope: 'peer',
      agentPeerId: 'x-b',
    });
    turns.set('local-turn', {
      id: 'local-turn',
      sessionId: 'web-session',
      status: 'running',
      startedAt: Date.now(),
      agentId: 'oc-a',
      agentScope: 'local',
      agentInstanceId: 'oc-a',
    });

    emit({
      type: 'route',
      sessionId: 'web-session',
      turnId: 'peer-turn',
      at: Date.now(),
      data: { kind: 'peer', peerId: 'x-b', agentId: 'oc-b' },
    });
    vi.advanceTimersByTime(250);
    const routed = monitor.snapshot(cursor).events;
    expect(routed).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: 'X', target: 'peer_x_b', kind: 'x-peer' }),
      expect.objectContaining({ source: 'peer_x_b', target: 'remote_x_b_oc_b', kind: 'peer-agent' }),
    ]));

    const nextCursor = monitor.snapshot(cursor).latestId;
    emit({
      type: 'chunk',
      sessionId: 'web-session',
      turnId: 'local-turn',
      at: Date.now(),
      data: { kind: 'text', text: 'hello' },
    });
    vi.advanceTimersByTime(250);
    const result = monitor.snapshot(nextCursor).events;
    expect(result).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: 'instance_oc_a', target: 'POOL', kind: 'agent-x' }),
      expect.objectContaining({ source: 'POOL', target: 'X', kind: 'agent-x' }),
      expect.objectContaining({ source: 'X', target: 'WEB', kind: 'web-x' }),
    ]));
    monitor.dispose();
  });
});
