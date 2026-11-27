import { describe, expect, it, vi } from 'vitest';
import { LinkStateMachine, InvalidTransitionError } from '../src/connection/stateMachine';

describe('link state machine', () => {
  it('walks the initiator path', () => {
    const fsm = new LinkStateMachine();
    const changes: string[] = [];
    const watched = new LinkStateMachine('CONNECTING', (from, to) => changes.push(`${from}->${to}`));
    fsm.transition('CHALLENGE_SENT');
    fsm.transition('AUTH_PENDING');
    fsm.transition('ACTIVE');
    fsm.transition('DRAINING');
    fsm.transition('CLOSED');
    expect(fsm.state).toBe('CLOSED');
    watched.transition('CHALLENGE_SENT');
    watched.transition('AUTH_PENDING');
    watched.transition('ACTIVE');
    expect(changes).toEqual(['CONNECTING->CHALLENGE_SENT', 'CHALLENGE_SENT->AUTH_PENDING', 'AUTH_PENDING->ACTIVE']);
  });

  it('rejects illegal transitions', () => {
    const fsm = new LinkStateMachine();
    expect(() => fsm.transition('ACTIVE')).toThrow(InvalidTransitionError);
    expect(fsm.canTransition('CHALLENGE_SENT')).toBe(true);
    expect(fsm.canTransition('ACTIVE')).toBe(false);
  });

  it('allows teardown from any state', () => {
    for (const state of ['CONNECTING', 'CHALLENGE_SENT', 'AUTH_PENDING', 'ACTIVE', 'DRAINING'] as const) {
      const fsm = new LinkStateMachine(state);
      fsm.transition('CLOSED');
      expect(fsm.state).toBe('CLOSED');
    }
  });

  it('notifies only on real changes', () => {
    const spy = vi.fn();
    const fsm = new LinkStateMachine('ACTIVE', spy);
    fsm.transition('ACTIVE');
    expect(spy).not.toHaveBeenCalled();
  });
});
