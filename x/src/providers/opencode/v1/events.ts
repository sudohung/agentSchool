import type { AgentEvent } from '../../../agent/types';
import { stringOf } from '../shared';

export function decodeV1Event(raw: unknown): AgentEvent | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const event = raw as { type?: unknown; properties?: Record<string, unknown> };
  if (typeof event.type !== 'string') return undefined;
  const properties = event.properties ?? {};

  if (event.type === 'message.updated') {
    const info = (properties.message ?? properties.info ?? {}) as {
      id?: string;
      sessionID?: string;
      sessionId?: string;
      finish?: string;
      time?: { completed?: number };
    };
    const sessionID = stringOf(info.sessionID ?? info.sessionId ?? properties.sessionID ?? properties.sessionId);
    const messageID = stringOf(properties.messageID ?? info.id);
    const finish = typeof properties.finish === 'string'
      ? properties.finish
      : info.finish ?? (info.time?.completed ? 'stop' : undefined);
    return {
      type: 'message.updated',
      properties: {
        sessionID,
        messageID,
        finish,
        message: info,
      },
    };
  }

  if (event.type === 'session.status') {
    const status = properties.status as { type?: string } | undefined;
    if (status?.type !== 'idle') return undefined;
    return {
      type: 'session.idle',
      properties: {
        sessionID: properties.sessionID ?? properties.sessionId,
        messageID: properties.messageID,
      },
    };
  }

  return {
    type: event.type,
    properties,
  };
}
