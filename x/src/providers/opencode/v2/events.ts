import type { AgentEvent } from '../../../agent/types';
import { normalizeField, stringOf } from '../shared';

export function translateV2Event(raw: unknown): AgentEvent | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const event = raw as { type?: unknown; data?: Record<string, any> };
  const data = event.data ?? {};
  const sessionID = stringOf(data.sessionID ?? data.sessionId);
  const messageID = stringOf(data.messageID ?? data.messageId ?? data.id ?? data.info?.id);
  switch (event.type) {
    case 'session.text.delta':
      return {
        type: 'message.part.updated',
        properties: {
          sessionID,
          messageID,
          part: {
            id: `text:${stringOf(data.partID) ?? messageID ?? 'default'}`,
            sessionID,
            messageID,
            type: 'text',
            delta: true,
            text: stringOf(data.delta) ?? '',
          },
        },
      };
    case 'session.reasoning.delta':
      return {
        type: 'message.part.updated',
        properties: {
          sessionID,
          messageID,
          part: {
            id: `reasoning:${stringOf(data.partID) ?? messageID ?? 'default'}`,
            sessionID,
            messageID,
            type: 'reasoning',
            delta: true,
            text: stringOf(data.delta) ?? '',
          },
        },
      };
    case 'message.updated':
    case 'session.message.updated':
    case 'message.finished': {
      const info = (data.info ?? data.message ?? data) as Record<string, any>;
      return {
        type: 'message.updated',
        properties: {
          sessionID: stringOf(info.sessionID ?? data.sessionID) ?? sessionID,
          messageID: stringOf(info.id ?? data.messageID) ?? messageID,
          finish: stringOf(info.finish ?? info.state),
          message: info,
        },
      };
    }
    case 'session.idle':
    case 'session.execution.succeeded':
      return { type: 'session.idle', properties: { sessionID, messageID } };
    case 'session.execution.interrupted':
      return { type: 'session.interrupted', properties: { sessionID, messageID } };
    case 'session.execution.failed':
      return { type: 'session.error', properties: { sessionID, messageID, error: data.error } };
    case 'permission.asked':
      return {
        type: 'permission.asked',
        properties: {
          id: stringOf(data.id),
          sessionID,
          title: stringOf(data.action ?? data.permission ?? data.title) ?? 'permission requested',
          type: stringOf(data.type),
        },
      };
    case 'form.created': {
      const form = data.form as { id?: unknown; sessionID?: unknown; fields?: Array<Record<string, any>> } | undefined;
      const fields = (Array.isArray(form?.fields) ? form!.fields : [])
        .filter((field) => !field?.hidden)
        .map((field) => normalizeField(field));
      const first = fields[0];
      const options = first?.options?.map((option) => option.label);
      const formId = stringOf(form?.id) ?? '';
      return {
        type: 'question.asked',
        properties: {
          id: formId,
          sessionID: stringOf(form?.sessionID) ?? sessionID,
          text: first?.title ?? 'form input',
          options,
          fields,
          schema: { formId, fields },
        },
      };
    }
    default:
      return undefined;
  }
}
