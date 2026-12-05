export type TurnState = 'running' | 'done' | 'error' | 'interrupted' | 'cancelled';
export type TerminalSource = 'sse' | 'snapshot' | 'user';

export interface TurnScope {
  readonly turnId: string;
  nextSeq(): number;
  result(): TurnResult;
  sourceMessageIds?(): string[];
}

/**
 * Identity of one logical turn. `startedAt` is diagnostics only; message ids
 * are the source of truth for deciding which events belong to this turn.
 */
export interface TurnAnchor {
  turnId: string;
  promptId: string;
  sessionId?: string;
  startedAt: number;
  baselineMessageIds: string[];
  userMessageId?: string;
  userMessageOrder?: number;
  providerTurnId?: string;
}

export interface TurnSnapshotAnchor {
  baselineMessageIds: string[];
  userMessageId?: string;
  userMessageOrder?: number;
}

export interface TurnPart {
  messageId: string;
  partId: string;
  kind: 'text' | 'reasoning' | 'tool';
  text?: string;
  tool?: {
    name: string;
    state: 'running' | 'done' | 'error';
    input?: unknown;
    output?: unknown;
  };
}

export interface ToolSummary {
  toolId: string;
  name: string;
  state: 'running' | 'done' | 'error';
  input?: unknown;
  output?: unknown;
}

export interface TurnResult {
  turnId: string;
  text: string;
  reasoning?: string;
  toolSummary: ToolSummary[];
  sourceMessageId?: string;
}

export interface TurnSnapshotObservation {
  state: 'running' | 'idle' | 'error' | 'missing' | 'unknown';
  text?: string;
  reasoning?: string;
  error?: string;
  reason?: string;
  finalMessageId?: string;
  messageIds?: string[];
  anchor?: TurnSnapshotAnchor;
}

export type TurnEvent =
  | {
      type: 'part';
      turnId: string;
      messageId: string;
      partId: string;
      kind: 'text' | 'reasoning' | 'tool';
      payload: unknown;
    }
  | { type: 'permission'; turnId: string; permissionId: string; title: string; kind?: string }
  | { type: 'question'; turnId: string; formId: string; fields: unknown[] }
  | { type: 'idle'; turnId: string; messageId?: string }
  | { type: 'error'; turnId: string; error: string; code?: string }
  | { type: 'interrupted'; turnId: string; reason: string };

export class TurnRuntime implements TurnScope {
  readonly turnId: string;
  readonly executionId: string;
  readonly promptId: string;
  readonly startedAt: number;
  readonly anchor: TurnAnchor;
  lastSseAt: number;
  state: TurnState = 'running';
  terminalAt?: number;
  terminalSource?: TerminalSource;
  seq = 0;
  readonly partTexts = new Map<string, string>();
  readonly messageParts = new Map<string, Map<string, TurnPart>>();
  private readonly partOrdinals = new Map<string, number>();
  private nextPartOrdinalValue = 0;
  readonly messageFinishes = new Map<string, string>();
  finalMessageId?: string;
  finalText = '';
  snapshotText?: string;
  reasoningText = '';
  toolSummary: ToolSummary[] = [];
  messageError?: string;

  constructor(input: {
    turnId: string;
    executionId: string;
    promptId: string;
    sessionId?: string;
    startedAt?: number;
    baselineMessageIds?: string[];
    userMessageId?: string;
    userMessageOrder?: number;
  }) {
    this.turnId = input.turnId;
    this.executionId = input.executionId;
    this.promptId = input.promptId;
    this.startedAt = input.startedAt ?? Date.now();
    this.lastSseAt = this.startedAt;
    this.anchor = {
      turnId: input.turnId,
      promptId: input.promptId,
      sessionId: input.sessionId,
      startedAt: this.startedAt,
      baselineMessageIds: [...(input.baselineMessageIds ?? [])],
      userMessageId: input.userMessageId,
      userMessageOrder: input.userMessageOrder,
    };
  }

  nextSeq(): number {
    this.seq += 1;
    return this.seq;
  }

  touch(now = Date.now()): void {
    this.lastSseAt = now;
  }

  setBaselineMessageIds(messageIds: string[]): void {
    this.anchor.baselineMessageIds = [...messageIds];
  }

  setUserMessage(messageId: string | undefined, order?: number): void {
    if (!messageId) return;
    this.anchor.userMessageId = messageId;
    if (order !== undefined) this.anchor.userMessageOrder = order;
  }

  setProviderTurnId(turnId: string | undefined): void {
    if (turnId) this.anchor.providerTurnId = turnId;
  }

  snapshotAnchor(): TurnSnapshotAnchor {
    return {
      baselineMessageIds: [...this.anchor.baselineMessageIds],
      userMessageId: this.anchor.userMessageId,
      userMessageOrder: this.anchor.userMessageOrder,
    };
  }

  isBaselineMessage(messageId: string | undefined): boolean {
    return Boolean(messageId && this.anchor.baselineMessageIds.includes(messageId));
  }

  isCurrentMessage(messageId: string | undefined): boolean {
    if (!messageId) return true;
    return !this.isBaselineMessage(messageId);
  }

  hasOutput(): boolean {
    return this.finalText.length > 0 || this.reasoningText.length > 0 || this.messageParts.size > 0;
  }

  /**
   * Apply one streamed part. OpenCode v2 delta events carry only the delta,
   * while v1/part snapshots carry the full text. Both forms converge here.
   */
  observePart(input: {
    messageId: string;
    partId: string;
    kind: 'text' | 'reasoning' | 'tool';
    text?: string;
    delta?: boolean;
    tool?: ToolSummary;
  }): string {
    if (!this.isCurrentMessage(input.messageId)) return '';
    if (input.kind !== 'tool') this.ordinalForPart(input.messageId, input.partId);
    if (input.kind === 'tool') {
      if (input.tool) {
        const index = this.toolSummary.findIndex((item) => item.toolId === input.tool!.toolId);
        if (index >= 0) this.toolSummary[index] = input.tool;
        else this.toolSummary.push(input.tool);
      }
      return '';
    }
    const full = input.text ?? '';
    let parts = this.messageParts.get(input.messageId);
    if (!parts) {
      parts = new Map();
      this.messageParts.set(input.messageId, parts);
    }
    const partKey = `${input.messageId}:${input.partId}`;
    const previous = parts.get(input.partId)?.text ?? this.partTexts.get(partKey) ?? '';
    let cumulative: string;
    let delta: string;
    if (input.delta) {
      cumulative = previous + full;
      delta = full;
    } else {
      // v1/part snapshots are authoritative full text. Never append a
      // snapshot that does not extend the previous value; that is the path
      // that produced duplicated "A A B B" streams.
      cumulative = full;
      delta = full.startsWith(previous) ? full.slice(previous.length) : '';
    }
    if (!delta && cumulative === previous) return '';
    const part: TurnPart = {
      messageId: input.messageId,
      partId: input.partId,
      kind: input.kind,
      text: cumulative,
    };
    parts.set(input.partId, part);
    this.partTexts.set(partKey, cumulative);
    if (input.kind === 'reasoning') {
      if (delta) this.reasoningText += delta;
      else if (!input.delta) this.reasoningText = this.recomputeReasoning();
    } else if (delta) {
      this.finalText += delta;
    } else if (!input.delta) {
      this.finalText = this.recomputeText();
    }
    return delta;
  }

  private recomputeText(): string {
    const chunks: string[] = [];
    for (const parts of this.messageParts.values()) {
      for (const part of parts.values()) {
        if (part.kind === 'text' && part.text) chunks.push(part.text);
      }
    }
    return chunks.join('');
  }

  private recomputeReasoning(): string {
    const chunks: string[] = [];
    for (const parts of this.messageParts.values()) {
      for (const part of parts.values()) {
        if (part.kind === 'reasoning' && part.text) chunks.push(part.text);
      }
    }
    return chunks.join('');
  }

  observeMessageFinish(messageId: string, finish: string | undefined): void {
    if (!messageId || !finish || !this.isCurrentMessage(messageId)) return;
    this.messageFinishes.set(messageId, finish);
    if (finish === 'stop') {
      this.finalMessageId = messageId;
    } else if (finish === 'error') {
      this.messageError = `assistant message ${messageId} failed`;
    }
  }

  ordinalForPart(messageId: string, partId: string): number {
    const key = `${messageId}:${partId}`;
    const existing = this.partOrdinals.get(key);
    if (existing !== undefined) return existing;
    this.nextPartOrdinalValue += 1;
    this.partOrdinals.set(key, this.nextPartOrdinalValue);
    return this.nextPartOrdinalValue;
  }

  sourceMessageIds(): string[] {
    const ids = [...this.messageParts.keys()];
    if (this.finalMessageId && !ids.includes(this.finalMessageId)) ids.push(this.finalMessageId);
    return ids;
  }

  aggregatedText(): string {
    const snapshot = this.snapshotText ?? '';
    return snapshot.length > this.finalText.length ? snapshot : this.finalText;
  }

  partText(messageId: string, partId: string): string {
    return this.partTexts.get(`${messageId}:${partId}`) ?? '';
  }

  textForMessage(messageId: string): string {
    const parts = this.messageParts.get(messageId);
    if (!parts) return '';
    return [...parts.values()]
      .filter((part) => part.kind === 'text')
      .map((part) => part.text ?? '')
      .join('');
  }

  applySnapshot(snapshot: TurnSnapshotObservation): void {
    if (snapshot.finalMessageId) this.finalMessageId = snapshot.finalMessageId;
    if (snapshot.text !== undefined) {
      // The snapshot can be more complete than a partial SSE final part. Never
      // let a shorter local reconstruction overwrite the authoritative text.
      this.snapshotText = snapshot.text;
      if (!this.finalText || snapshot.text.length >= this.finalText.length) {
        this.finalText = snapshot.text;
      }
    }
    if (snapshot.reasoning !== undefined) this.reasoningText = snapshot.reasoning;
  }

  result(): TurnResult {
    const selected = this.finalMessageId ? this.textForMessage(this.finalMessageId) : '';
    const snapshot = this.snapshotText ?? '';
    const text = [snapshot, selected, this.finalText].reduce(
      (best, candidate) => (candidate.length > best.length ? candidate : best),
      '',
    );
    return {
      turnId: this.turnId,
      text,
      reasoning: this.reasoningText || undefined,
      toolSummary: this.toolSummary,
      sourceMessageId: this.finalMessageId,
    };
  }

  markTerminal(state: TurnState, source: TerminalSource, now = Date.now()): boolean {
    if (this.terminalAt) return false;
    this.state = state;
    this.terminalAt = now;
    this.terminalSource = source;
    return true;
  }
}
