import { errorFields, silentLogger, type Logger } from '../logger';
import type { AgentPool, Lease } from '../pool/pool';

/**
 * 一次性 agent 调用（无工具期望、只取最终文本）。
 *
 * 评审（GoalJudge）与评审模板生成都只需要「发一段提示词，等一段文本」，
 * 因此抽出同一份会话生命周期管理：申请 lease → 建临时会话 → 收集 text 增量 →
 * 等 idle → 释放。异常统一映射成 `<prefix>_*` 错误码，便于上层区分。
 */
export interface AgentOneShotOptions {
  pool: AgentPool;
  profileId: string;
  model?: string;
  timeoutMs: number;
  /** 追加在提示词前的系统约束，例如「只输出 JSON」。 */
  systemHint?: string;
  prompt: string;
  /** 临时会话标题，便于在 opencode 侧排查。 */
  sessionTitle: string;
  /** 错误码前缀，例如 JUDGE → JUDGE_TIMEOUT。 */
  errorPrefix: string;
  /** 外部取消信号：取消时立即结束等待并释放会话。 */
  signal?: AbortSignal;
  logger?: Logger;
}

export async function runAgentOneShot(options: AgentOneShotOptions): Promise<string> {
  const log = options.logger ?? silentLogger;
  const prefix = options.errorPrefix;
  let lease: Lease | undefined;
  let sessionId: string | undefined;
  let unsubscribe: (() => void) | undefined;
  try {
    lease = await options.pool.acquire({
      profileId: options.profileId,
      includeInternal: true,
      timeoutMs: Math.min(30_000, options.timeoutMs),
    });
    const created = await lease.client.createSession({
      title: options.sessionTitle,
      model: options.model || lease.model,
      agent: lease.agent,
      directory: lease.workdir,
    });
    sessionId = created.id;

    const texts = new Map<string, string>();
    let finalText = '';
    let idle = false;
    let failure = '';
    let interactionError = '';
    let rejectAction: Promise<void> | undefined;
    const done = new Promise<void>((resolve) => {
      unsubscribe = options.pool.onEvent((event) => {
        if (eventSessionId(event) !== sessionId) return;
        if (event.type === 'message.part.updated') {
          const part = (event.properties?.part ?? {}) as { id?: string; type?: string; text?: string };
          if ((part.type === 'text' || part.type === 'reasoning') && typeof part.text === 'string') {
            const partId = part.id ?? 'default';
            const previous = texts.get(partId) ?? '';
            const delta = part.text.startsWith(previous) ? part.text.slice(previous.length) : part.text;
            texts.set(partId, part.text);
            if (part.type === 'text' && delta) finalText += delta;
          }
        } else if (event.type === 'session.idle') {
          idle = true;
          resolve();
        } else if (event.type === 'permission.asked') {
          const properties = event.properties ?? {};
          const permissionId = String(properties.id ?? properties.permissionID ?? '');
          interactionError = `${prefix}_PERMISSION_REQUESTED`;
          if (permissionId && sessionId && lease) {
            rejectAction = lease.client.replyPermission(sessionId, permissionId, 'reject').catch((error) => {
              log.warn('one-shot permission auto-reject failed', errorFields(error));
            });
          }
          resolve();
        } else if (event.type === 'question.asked') {
          interactionError = `${prefix}_QUESTION_ASKED`;
          resolve();
        } else if (event.type === 'session.error') {
          const properties = event.properties ?? {};
          const message = typeof properties.message === 'string'
            ? properties.message
            : (properties.error as { message?: string } | undefined)?.message;
          failure = message || 'one-shot session error';
          resolve();
        }
      });
    });

    const prompt = options.systemHint ? `${options.systemHint}\n\n${options.prompt}` : options.prompt;
    await lease.client.prompt(sessionId, prompt);
    await Promise.race([done, delay(options.timeoutMs), abortPromise(options.signal, `${prefix}_ABORTED`)]);

    if (interactionError) {
      await rejectAction;
      throw new Error(`${prefix}_INTERACTION_UNEXPECTED:${interactionError}`);
    }
    if (!idle && !finalText && !failure) {
      throw new Error(`${prefix}_TIMEOUT`);
    }
    if (failure) {
      throw new Error(failure);
    }
    if (!finalText.trim()) {
      throw new Error(`${prefix}_EMPTY`);
    }
    return finalText.trim();
  } finally {
    unsubscribe?.();
    if (sessionId && lease) {
      await lease.client.abort(sessionId).catch(() => undefined);
    }
    lease?.release();
  }
}

function eventSessionId(event: { sessionId?: string; properties?: Record<string, unknown> }): string | undefined {
  const properties = event.properties ?? {};
  const direct = properties.sessionID ?? properties.sessionId;
  if (typeof direct === 'string') return direct;
  const part = properties.part as { sessionID?: string; sessionId?: string } | undefined;
  if (part && typeof part.sessionID === 'string') return part.sessionID;
  if (part && typeof part.sessionId === 'string') return part.sessionId;
  return undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** 外部取消：abort 时以错误结束等待，由调用方的 finally 负责释放会话。 */
function abortPromise(signal: AbortSignal | undefined, message: string): Promise<never> {
  if (!signal) return new Promise<never>(() => undefined);
  if (signal.aborted) return Promise.reject(new Error(message));
  return new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error(message)), { once: true });
  });
}
