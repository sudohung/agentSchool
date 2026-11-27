export type LinkState =
  | 'CONNECTING'
  | 'CHALLENGE_SENT'
  | 'AUTH_PENDING'
  | 'ACTIVE'
  | 'DRAINING'
  | 'CLOSED';

const TRANSITIONS: Record<LinkState, LinkState[]> = {
  CONNECTING: ['CHALLENGE_SENT', 'AUTH_PENDING', 'CLOSED'],
  CHALLENGE_SENT: ['AUTH_PENDING', 'CLOSED'],
  AUTH_PENDING: ['ACTIVE', 'CLOSED'],
  ACTIVE: ['DRAINING', 'CONNECTING', 'CLOSED'],
  DRAINING: ['CLOSED'],
  CLOSED: ['CONNECTING'],
};

export class InvalidTransitionError extends Error {
  constructor(from: LinkState, to: LinkState) {
    super(`invalid link state transition: ${from} -> ${to}`);
    this.name = 'InvalidTransitionError';
  }
}

export class LinkStateMachine {
  private current: LinkState;
  private readonly onChange?: (from: LinkState, to: LinkState) => void;

  constructor(initial: LinkState = 'CONNECTING', onChange?: (from: LinkState, to: LinkState) => void) {
    this.current = initial;
    this.onChange = onChange;
  }

  get state(): LinkState {
    return this.current;
  }

  canTransition(to: LinkState): boolean {
    return TRANSITIONS[this.current].includes(to);
  }

  transition(to: LinkState): void {
    if (this.current === to) {
      return;
    }
    if (!this.canTransition(to)) {
      throw new InvalidTransitionError(this.current, to);
    }
    const from = this.current;
    this.current = to;
    this.onChange?.(from, to);
  }
}
