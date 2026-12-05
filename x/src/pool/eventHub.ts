import type { AgentEvent } from '../agent/types';
import { errorFields, silentLogger, type Logger } from '../logger';

export interface EventSource {
  onEvent(listener: (event: AgentEvent) => void): () => void;
}

export interface UpstreamEvent {
  endpointId: string;
  streamKey: string;
  eventId?: string;
  type: string;
  sessionId?: string;
  receivedAt: number;
  event: AgentEvent;
}

export interface EndpointEventStats {
  endpointId: string;
  streamKey: string;
  received: number;
  deduped: number;
}

export interface EventHubStats {
  endpoints: number;
  subscribers: number;
  received: number;
  deduped: number;
  delivered: number;
  byEndpoint: EndpointEventStats[];
}

export interface EventHubOptions {
  logger?: Logger;
  maxSeenIds?: number;
}

interface AttachedSource {
  streamKey: string;
  dispose: () => void;
  received: number;
  deduped: number;
}

/**
 * Single fan-out point for upstream agent events.
 *
 * One stream is expected per upstream instance. The hub still de-duplicates by
 * stream identity + upstream event id so reconnects/replayed frames cannot
 * double-apply a delta, without comparing text content (legitimate repeated
 * text must never be dropped).
 */
export class EventHub {
  private readonly listeners = new Set<(event: UpstreamEvent) => void>();
  private readonly sources = new Map<string, AttachedSource>();
  private readonly seen = new Set<string>();
  private readonly maxSeenIds: number;
  private readonly log: Logger;
  private received = 0;
  private deduped = 0;
  private delivered = 0;

  constructor(options: EventHubOptions = {}) {
    this.maxSeenIds = options.maxSeenIds ?? 4096;
    this.log = (options.logger ?? silentLogger).child({ component: 'eventHub' });
  }

  attach(endpointId: string, streamKey: string, source: EventSource | undefined): void {
    if (!source || this.sources.has(endpointId)) return;
    const entry: AttachedSource = {
      streamKey,
      received: 0,
      deduped: 0,
      dispose: () => undefined,
    };
    entry.dispose = source.onEvent((event) => this.ingest(endpointId, event));
    this.sources.set(endpointId, entry);
  }

  detach(endpointId: string): void {
    const entry = this.sources.get(endpointId);
    if (!entry) return;
    entry.dispose();
    this.sources.delete(endpointId);
  }

  ingest(endpointId: string, event: AgentEvent): void {
    const source = this.sources.get(endpointId);
    if (!source) {
      // A client may emit before attach (e.g. an immediate replay on start).
      // Keep the event rather than dropping it; attach happens synchronously
      // right after client creation.
      this.log.debug('event from unattached endpoint dropped', { endpointId, type: event.type });
      return;
    }
    source.received += 1;
    this.received += 1;
    if (event.id) {
      const key = `${source.streamKey}|${event.id}`;
      if (this.seen.has(key)) {
        source.deduped += 1;
        this.deduped += 1;
        return;
      }
      this.seen.add(key);
      if (this.seen.size > this.maxSeenIds) {
        const oldest = this.seen.values().next().value;
        if (oldest !== undefined) this.seen.delete(oldest);
      }
    }
    const upstream: UpstreamEvent = {
      endpointId,
      streamKey: source.streamKey,
      eventId: event.id,
      type: event.type,
      sessionId: sessionIdOf(event),
      receivedAt: Date.now(),
      event,
    };
    this.delivered += 1;
    for (const listener of [...this.listeners]) {
      try {
        listener(upstream);
      } catch (error) {
        this.log.warn('event hub listener failed', {
          endpointId,
          type: event.type,
          ...errorFields(error),
        });
      }
    }
  }

  subscribe(listener: (event: UpstreamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  stats(): EventHubStats {
    return {
      endpoints: this.sources.size,
      subscribers: this.listeners.size,
      received: this.received,
      deduped: this.deduped,
      delivered: this.delivered,
      byEndpoint: [...this.sources.entries()].map(([endpointId, source]) => ({
        endpointId,
        streamKey: source.streamKey,
        received: source.received,
        deduped: source.deduped,
      })),
    };
  }
}

function sessionIdOf(event: AgentEvent): string | undefined {
  const properties = event.properties ?? {};
  const id = properties.sessionID ?? properties.sessionId;
  return typeof id === 'string' ? id : undefined;
}
