import { describe, expect, it } from 'vitest';
import { EventHub, type EventSource } from '../src/pool/eventHub';
import type { AgentEvent } from '../src/agent/types';
import { silentLogger } from '../src/logger';

class Source implements EventSource {
  listeners = new Set<(event: AgentEvent) => void>();
  onEvent(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(event: AgentEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

describe('event hub', () => {
  it('deduplicates the same upstream event id on the same stream identity', () => {
    const hub = new EventHub({ logger: silentLogger });
    const a = new Source();
    const b = new Source();
    hub.attach('ep-a', 'opencode|http://oc', a);
    hub.attach('ep-b', 'opencode|http://oc', b);
    const seen: string[] = [];
    hub.subscribe((event) => seen.push(event.eventId ?? ''));

    a.emit({ id: 'evt-1', type: 'message.part.updated' });
    b.emit({ id: 'evt-1', type: 'message.part.updated' });
    a.emit({ id: 'evt-2', type: 'message.part.updated' });

    expect(seen).toEqual(['evt-1', 'evt-2']);
    expect(hub.stats()).toMatchObject({ received: 3, deduped: 1, delivered: 2 });
  });

  it('keeps identical ids from different streams and events without ids', () => {
    const hub = new EventHub({ logger: silentLogger });
    const a = new Source();
    const b = new Source();
    hub.attach('ep-a', 'opencode|http://a', a);
    hub.attach('ep-b', 'opencode|http://b', b);
    const seen: string[] = [];
    hub.subscribe((event) => seen.push(`${event.endpointId}:${event.eventId ?? 'none'}`));

    a.emit({ id: 'evt-1', type: 'message.part.updated' });
    b.emit({ id: 'evt-1', type: 'message.part.updated' });
    a.emit({ type: 'message.part.updated' });
    a.emit({ type: 'message.part.updated' });

    expect(seen).toEqual(['ep-a:evt-1', 'ep-b:evt-1', 'ep-a:none', 'ep-a:none']);
  });

  it('stops delivering after detach and isolates listener errors', () => {
    const hub = new EventHub({ logger: silentLogger });
    const source = new Source();
    hub.attach('ep-a', 'opencode|http://a', source);
    const seen: string[] = [];
    hub.subscribe(() => {
      throw new Error('listener failed');
    });
    hub.subscribe((event) => seen.push(event.eventId ?? 'none'));
    source.emit({ id: 'evt-1', type: 'message.part.updated' });
    hub.detach('ep-a');
    source.emit({ id: 'evt-2', type: 'message.part.updated' });
    expect(seen).toEqual(['evt-1']);
  });
});
