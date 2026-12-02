import type {
  InteractionKind,
  InteractionSource,
  InteractionStatus,
  PendingInteractionRecord,
  SessionChannel,
  Store,
} from '../store/dao';
import type { SessionEvent } from './sessionManager';

export interface InteractionView {
  id: string;
  sessionId: string;
  peerId?: string;
  turnId?: string;
  bindingId?: string;
  channel: SessionChannel;
  kind: InteractionKind;
  externalId: string;
  source: InteractionSource;
  status: InteractionStatus;
  payload: unknown;
  attempts: number;
  lastError?: string;
  createdAt: number;
  expiresAt?: number;
  resolvedAt?: number;
}

export interface CreateInteractionInput {
  sessionId: string;
  peerId?: string;
  turnId?: string;
  bindingId?: string;
  channel: SessionChannel;
  kind: InteractionKind;
  externalId: string;
  source?: InteractionSource;
  payload: unknown;
  expiresAt?: number;
}

function parsePayload(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

export function toInteractionView(record: PendingInteractionRecord): InteractionView {
  return {
    id: record.id,
    sessionId: record.sessionId,
    peerId: record.peerId,
    turnId: record.turnId,
    bindingId: record.bindingId,
    channel: record.channel,
    kind: record.kind,
    externalId: record.externalId,
    source: record.source,
    status: record.status,
    payload: parsePayload(record.payload),
    attempts: record.attempts,
    lastError: record.lastError,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    resolvedAt: record.resolvedAt,
  };
}

export class InteractionManager {
  constructor(
    private readonly store: Store,
    private readonly emit: (event: SessionEvent) => void,
  ) {}

  create(input: CreateInteractionInput): InteractionView {
    const existing = this.store.interactions.getByExternal(input.sessionId, input.kind, input.externalId);
    if (existing) {
      if (existing.status === 'pending') {
        this.store.interactions.updatePayload(existing.id, input.payload);
        const view = toInteractionView({ ...existing, payload: JSON.stringify(input.payload) });
        this.emit(this.event('interaction.updated', view));
      }
      return toInteractionView(this.store.interactions.get(existing.id) ?? existing);
    }
    const id = this.store.interactions.add(input);
    const view = toInteractionView(this.store.interactions.get(id)!);
    this.emit(this.event('interaction.created', view));
    return view;
  }

  get(id: string): InteractionView | undefined {
    const record = this.store.interactions.get(id);
    return record ? toInteractionView(record) : undefined;
  }

  getByExternal(sessionId: string, kind: InteractionKind, externalId: string): InteractionView | undefined {
    const record = this.store.interactions.getByExternal(sessionId, kind, externalId);
    return record ? toInteractionView(record) : undefined;
  }

  listActive(sessionId?: string): InteractionView[] {
    const records = sessionId
      ? this.store.interactions.listActiveBySession(sessionId)
      : this.store.interactions.listActive();
    return records.map(toInteractionView);
  }

  listAll(): InteractionView[] {
    return this.store.interactions.listActive().map(toInteractionView);
  }

  markSubmitting(id: string): InteractionView {
    this.store.interactions.incrementAttempts(id);
    this.store.interactions.setStatus(id, 'submitting');
    const view = this.get(id);
    if (!view) throw new Error('INTERACTION_NOT_FOUND');
    this.emit(this.event('interaction.updated', view));
    return view;
  }

  resolve(id: string): InteractionView {
    const existing = this.get(id);
    if (!existing) throw new Error('INTERACTION_NOT_FOUND');
    this.store.interactions.setStatus(id, 'resolved');
    const view = this.get(id)!;
    this.emit(this.event('interaction.resolved', view));
    return view;
  }

  fail(id: string, error: string): InteractionView {
    const existing = this.get(id);
    if (!existing) throw new Error('INTERACTION_NOT_FOUND');
    this.store.interactions.setStatus(id, 'failed', { lastError: error });
    const view = this.get(id)!;
    this.emit(this.event('interaction.updated', view));
    return view;
  }

  expire(id: string): InteractionView {
    const existing = this.get(id);
    if (!existing) throw new Error('INTERACTION_NOT_FOUND');
    this.store.interactions.setStatus(id, 'expired');
    const view = this.get(id)!;
    this.emit(this.event('interaction.expired', view));
    return view;
  }

  resolveSession(sessionId: string): void {
    for (const item of this.store.interactions.listActiveBySession(sessionId)) {
      this.store.interactions.setStatus(item.id, 'resolved');
      this.emit(this.event('interaction.resolved', toInteractionView({ ...item, status: 'resolved' })));
    }
  }

  private event(type: SessionEvent['type'], interaction: InteractionView): SessionEvent {
    return {
      type,
      sessionId: interaction.sessionId,
      turnId: interaction.turnId,
      at: Date.now(),
      data: { interaction },
    };
  }
}
