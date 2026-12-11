import type { SessionManager } from '../session/sessionManager';
import type { GoalManager } from '../goal/goalManager';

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
  | { type: 'goal.start'; sessionId: string; goal: string; strictness?: number; maxRounds?: number; decompose?: boolean; memberIds?: string[] }
  | { type: 'goal.cancel'; goalId: string }
  | { type: 'goal.skip'; goalId: string }
  | { type: 'goal.supplement'; goalId: string; text: string }
  | { type: 'goal.resume'; goalId: string }
  | { type: 'goal.replan'; goalId: string }
  | {
      type: 'goal.subgoal.confirm';
      goalId: string;
      subgoalId: string;
      answers?: Record<string, string>;
      notes?: string;
      title?: string;
      description?: string;
      acceptance?: string[];
    }
  | { type: 'goal.subgoal.skip'; goalId: string; subgoalId: string }
  | { type: 'goal.subgoal.extend'; goalId: string; subgoalId: string; extraRounds?: number }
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
        // 必须透传客户端 turnId：前端乐观消息用它关联，若服务端重新生成会破坏去重与流式落位。
        turnId: typeof message.turnId === 'string' ? message.turnId : undefined,
        promptId: typeof message.promptId === 'string' ? message.promptId : undefined,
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
    case 'goal_start': {
      const sessionId = String(message.sessionId ?? '');
      const goal = String(message.goal ?? message.text ?? '');
      if (!sessionId || !goal.trim()) throw new Error('sessionId and goal are required');
      return {
        type: 'goal.start',
        sessionId,
        goal,
        strictness: typeof message.strictness === 'number' ? message.strictness : undefined,
        maxRounds: typeof message.maxRounds === 'number' ? message.maxRounds : undefined,
        decompose: message.decompose === true,
        memberIds: Array.isArray(message.memberIds) ? message.memberIds.map(String) : undefined,
      };
    }
    case 'goal_cancel': {
      const goalId = String(message.goalId ?? '');
      if (!goalId) throw new Error('goalId is required');
      return { type: 'goal.cancel', goalId };
    }
    case 'goal_skip': {
      const goalId = String(message.goalId ?? '');
      if (!goalId) throw new Error('goalId is required');
      return { type: 'goal.skip', goalId };
    }
    case 'goal_supplement': {
      const goalId = String(message.goalId ?? '');
      const text = String(message.text ?? '');
      if (!goalId || !text.trim()) throw new Error('goalId and text are required');
      return { type: 'goal.supplement', goalId, text };
    }
    case 'goal_resume': {
      const goalId = String(message.goalId ?? '');
      if (!goalId) throw new Error('goalId is required');
      return { type: 'goal.resume', goalId };
    }
    case 'goal_replan': {
      const goalId = String(message.goalId ?? '');
      if (!goalId) throw new Error('goalId is required');
      return { type: 'goal.replan', goalId };
    }
    case 'goal_subgoal_confirm': {
      const goalId = String(message.goalId ?? '');
      const subgoalId = String(message.subgoalId ?? '');
      if (!goalId || !subgoalId) throw new Error('goalId and subgoalId are required');
      return {
        type: 'goal.subgoal.confirm',
        goalId,
        subgoalId,
        answers: message.answers && typeof message.answers === 'object' ? message.answers as Record<string, string> : undefined,
        notes: typeof message.notes === 'string' ? message.notes : undefined,
        title: typeof message.title === 'string' ? message.title : undefined,
        description: typeof message.description === 'string' ? message.description : undefined,
        acceptance: Array.isArray(message.acceptance) ? message.acceptance.map(String) : undefined,
      };
    }
    case 'goal_subgoal_skip': {
      const goalId = String(message.goalId ?? '');
      const subgoalId = String(message.subgoalId ?? '');
      if (!goalId || !subgoalId) throw new Error('goalId and subgoalId are required');
      return { type: 'goal.subgoal.skip', goalId, subgoalId };
    }
    case 'goal_subgoal_extend': {
      const goalId = String(message.goalId ?? '');
      const subgoalId = String(message.subgoalId ?? '');
      if (!goalId || !subgoalId) throw new Error('goalId and subgoalId are required');
      return {
        type: 'goal.subgoal.extend',
        goalId,
        subgoalId,
        extraRounds: typeof message.extraRounds === 'number' ? message.extraRounds : undefined,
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
  constructor(
    private readonly sessions: SessionManager,
    private readonly goals?: GoalManager,
  ) {}

  async handle(message: Record<string, unknown>): Promise<WebAdapterResult> {
    return this.execute(commandFromWebMessage(message));
  }

  private requireGoals(): GoalManager {
    if (!this.goals) throw new Error('GOAL_UNAVAILABLE');
    return this.goals;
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
        // 目标运行期间，普通输入统一转为「补充内容」，避免和自动轮次抢执行。
        const activeGoal = this.goals?.getActiveBySession(sessionId);
        if (activeGoal) {
          const goal = this.goals!.supplement(activeGoal.id, command.text);
          return { replies: [], data: { goal, supplemented: true } };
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
      case 'goal.start': {
        const goal = await this.requireGoals().start({
          sessionId: command.sessionId,
          goal: command.goal,
          strictness: command.strictness,
          maxRounds: command.maxRounds,
          decompose: command.decompose,
          memberIds: command.memberIds,
        });
        return { replies: [], data: goal };
      }
      case 'goal.cancel': {
        const goal = await this.requireGoals().cancel(command.goalId);
        return { replies: [], data: goal };
      }
      case 'goal.skip': {
        const goal = await this.requireGoals().skip(command.goalId);
        return { replies: [], data: goal };
      }
      case 'goal.supplement': {
        const goal = this.requireGoals().supplement(command.goalId, command.text);
        return { replies: [], data: goal };
      }
      case 'goal.resume': {
        const goal = await this.requireGoals().resume(command.goalId);
        return { replies: [], data: goal };
      }
      case 'goal.replan': {
        const goal = await this.requireGoals().replan(command.goalId);
        return { replies: [], data: goal };
      }
      case 'goal.subgoal.confirm': {
        const goal = await this.requireGoals().confirmSubgoal({
          goalId: command.goalId,
          subgoalId: command.subgoalId,
          answers: command.answers,
          notes: command.notes,
          title: command.title,
          description: command.description,
          acceptance: command.acceptance,
        });
        return { replies: [], data: goal };
      }
      case 'goal.subgoal.skip': {
        const goal = this.requireGoals().skipSubgoal(command.goalId, command.subgoalId);
        return { replies: [], data: goal };
      }
      case 'goal.subgoal.extend': {
        const goal = this.requireGoals().extendSubgoal(command.goalId, command.subgoalId, command.extraRounds);
        return { replies: [], data: goal };
      }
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
