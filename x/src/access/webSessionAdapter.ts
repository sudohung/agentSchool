import type { SessionManager } from '../session/sessionManager';

/**
 * Transport-neutral commands accepted by the Web adapter. The browser still
 * speaks the existing /ws protocol; this layer is the translation boundary
 * between that protocol and SessionManager.
 */
export type SessionCommand =
  | { type: 'session.create'; title?: string; tags?: string[]; channel?: 'web' | 'feishu' | 'peer' | 'api'; externalRef?: string; profileId?: string }
  | { type: 'session.send'; sessionId?: string; text: string; target?: string; tags?: string[]; createTitle?: string; turnId?: string; promptId?: string; mode?: 'queue' | 'append' }
  | { type: 'session.reply'; sessionId: string; text: string }
  | { type: 'session.abort'; sessionId: string }
  | { type: 'session.cancel'; sessionId: string }
  | { type: 'session.delete'; sessionId: string }
  | { type: 'interaction.approve'; sessionId: string; permissionId: string; response: 'once' | 'always' | 'reject' }
  | { type: 'interaction.answer'; sessionId: string; questionId: string; text: string; answers?: Record<string, unknown> }
  | { type: 'interaction.respond'; sessionId: string; interactionId: string; input: Record<string, unknown> }
  | { type: 'ping' };

export interface WebAdapterResult {
  replies: Record<string, unknown>[];
  data?: unknown;
}

export function commandFromWebMessage(message: Record<string, unknown>): SessionCommand {
  switch (message.type) {
    case 'ping':
      return { type: 'ping' };
    case 'create_session':
      return {
        type: 'session.create',
        title: typeof message.title === 'string' ? message.title : undefined,
        tags: Array.isArray(message.tags) ? (message.tags as string[]) : undefined,
      };
    case 'message': {
      const text = String(message.text ?? '');
      if (!text) throw new Error('text is required');
      return {
        type: 'session.send',
        sessionId: typeof message.sessionId === 'string' ? message.sessionId : undefined,
        text,
        target: typeof message.target === 'string' ? message.target : undefined,
        tags: Array.isArray(message.tags) ? (message.tags as string[]) : undefined,
        createTitle: text.slice(0, 40),
        mode: message.mode === 'append' ? 'append' : 'queue',
      };
    }
    case 'manual_reply': {
      const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
      const text = String(message.text ?? '');
      if (!sessionId || !text) throw new Error('sessionId and text are required');
      return { type: 'session.reply', sessionId, text };
    }
    case 'command': {
      const command = String(message.command ?? '');
      const sessionId = String(message.sessionId ?? '');
      if (!sessionId) throw new Error('sessionId is required');
      if (command === 'abort') return { type: 'session.abort', sessionId };
      throw new Error(`unknown command ${command}`);
    }
    case 'cancel': {
      const sessionId = String(message.sessionId ?? '');
      if (!sessionId) throw new Error('sessionId is required');
      return { type: 'session.cancel', sessionId };
    }
    case 'approve': {
      const sessionId = String(message.sessionId ?? '');
      if (!sessionId) throw new Error('sessionId is required');
      return {
        type: 'interaction.approve',
        sessionId,
        permissionId: String(message.permissionId ?? ''),
        response: (message.response as 'once' | 'always' | 'reject') ?? 'reject',
      };
    }
    case 'answer': {
      const sessionId = String(message.sessionId ?? '');
      if (!sessionId) throw new Error('sessionId is required');
      return {
        type: 'interaction.answer',
        sessionId,
        questionId: String(message.questionId ?? ''),
        text: String(message.text ?? ''),
        answers: message.answers && typeof message.answers === 'object'
          ? (message.answers as Record<string, unknown>)
          : undefined,
      };
    }
    case 'interaction.respond': {
      const sessionId = String(message.sessionId ?? '');
      const interactionId = String(message.interactionId ?? '');
      if (!sessionId || !interactionId) throw new Error('sessionId and interactionId are required');
      return {
        type: 'interaction.respond',
        sessionId,
        interactionId,
        input: message.input && typeof message.input === 'object'
          ? (message.input as Record<string, unknown>)
          : message,
      };
    }
    default:
      throw new Error(`unknown client message type ${String(message.type)}`);
  }
}

export class WebSessionAdapter {
  constructor(private readonly sessions: SessionManager) {}

  async handle(message: Record<string, unknown>): Promise<WebAdapterResult> {
    return this.execute(commandFromWebMessage(message));
  }

  async execute(command: SessionCommand): Promise<WebAdapterResult> {
    switch (command.type) {
      case 'ping':
        return { replies: [{ type: 'pong' }] };
      case 'session.create': {
        const session = this.sessions.createSession({
          title: command.title,
          tags: command.tags,
          channel: command.channel,
          externalRef: command.externalRef,
          profileId: command.profileId,
        });
        return { replies: [{ type: 'session_created', session }], data: session };
      }
      case 'session.send': {
        const replies: Record<string, unknown>[] = [];
        let sessionId = command.sessionId;
        if (!sessionId) {
          sessionId = this.sessions.createSession({ title: command.createTitle }).id;
          replies.push({ type: 'session_created', session: this.sessions.getSession(sessionId) });
        }
        // The browser's status can lag behind the server. If the session is
        // actually running, a normal follow-up is an append, not a queued turn;
        // otherwise the prompt would only reach the peer after the old turn.
        const active = this.sessions.getSession(sessionId)?.status === 'running';
        const mode = active || command.mode === 'append' ? 'append' : command.mode;
        const decision = await this.sessions.sendMessage(sessionId, command.text, {
          target: command.target,
          tags: command.tags,
          turnId: command.turnId,
          promptId: command.promptId,
          mode,
        });
        return { replies, data: decision };
      }
      case 'session.reply': {
        const data = await this.sessions.replyRemoteSession(command.sessionId, command.text);
        return { replies: [], data };
      }
      case 'session.abort':
        await this.sessions.abortTurn(command.sessionId);
        return { replies: [], data: true };
      case 'session.cancel':
        await this.sessions.cancel(command.sessionId);
        return { replies: [], data: true };
      case 'session.delete': {
        const deleted = await this.sessions.deleteSession(command.sessionId);
        return { replies: [], data: deleted };
      }
      case 'interaction.approve':
        await this.sessions.approve(command.sessionId, command.permissionId, command.response);
        return { replies: [] };
      case 'interaction.answer':
        await this.sessions.answerQuestion(command.sessionId, command.questionId, command.text, command.answers);
        return { replies: [] };
      case 'interaction.respond': {
        const kind = command.input.kind === 'question' ? 'question' : 'permission';
        const interaction = await this.sessions.respondInteraction(
          command.sessionId,
          command.interactionId,
          kind === 'question'
            ? {
                kind: 'question',
                text: typeof command.input.text === 'string' ? command.input.text : '',
                answers: command.input.answers && typeof command.input.answers === 'object'
                  ? (command.input.answers as Record<string, unknown>)
                  : undefined,
              }
            : {
                kind: 'permission',
                response: (command.input.response as 'once' | 'always' | 'reject') ?? 'reject',
              },
        );
        return { replies: [{ type: 'interaction.updated', interaction }], data: interaction };
      }
    }
  }
}
