export type TurnState = 'running' | 'done' | 'error' | 'interrupted' | 'cancelled';
export type TerminalSource = 'sse' | 'snapshot' | 'user';

export interface TurnScope {
  readonly turnId: string;
  nextSeq(): number;
}

export interface TurnSnapshotObservation {
  state: 'running' | 'idle' | 'error' | 'missing' | 'unknown';
  text?: string;
  error?: string;
  reason?: string;
}

export class TurnRuntime implements TurnScope {
  readonly turnId: string;
  readonly executionId: string;
  readonly promptId: string;
  readonly startedAt: number;
  lastSseAt: number;
  state: TurnState = 'running';
  terminalAt?: number;
  terminalSource?: TerminalSource;
  seq = 0;
  readonly partTexts = new Map<string, string>();
  finalText = '';

  constructor(input: { turnId: string; executionId: string; promptId: string; startedAt?: number }) {
    this.turnId = input.turnId;
    this.executionId = input.executionId;
    this.promptId = input.promptId;
    this.startedAt = input.startedAt ?? Date.now();
    this.lastSseAt = this.startedAt;
  }

  nextSeq(): number {
    this.seq += 1;
    return this.seq;
  }

  touch(now = Date.now()): void {
    this.lastSseAt = now;
  }

  markTerminal(state: TurnState, source: TerminalSource, now = Date.now()): boolean {
    if (this.terminalAt) return false;
    this.state = state;
    this.terminalAt = now;
    this.terminalSource = source;
    return true;
  }
}
