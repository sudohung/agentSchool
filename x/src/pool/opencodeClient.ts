import { EventEmitter } from 'node:events';
import { createLogger, silentLogger, type Logger } from '../logger';
import type { OpencodeVersion } from '../config/config';

export interface OpencodeEvent {
  type: string;
  properties?: Record<string, unknown>;
}

export class OpencodeHttpError extends Error {
  constructor(message: string, readonly status: number, readonly body?: string) {
    super(message);
    this.name = 'OpencodeHttpError';
  }
}

export interface OpencodeClientOptions {
  baseUrl: string;
  token?: string;
  /** OpenCode v2 uses HTTP Basic auth with fixed username `opencode`. */
  password?: string;
  /** `auto` probes `/api/info`; explicit v1/v2 skips probing. */
  version?: OpencodeVersion;
  logger?: Logger;
  fetchImpl?: typeof fetch;
  eventReconnectMs?: number;
  requestTimeoutMs?: number;
}

type Listener = (event: OpencodeEvent) => void;
type ProtocolVersion = 'v1' | 'v2';

export class OpencodeClient {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly password?: string;
  private readonly versionHint: OpencodeVersion;
  private readonly log: Logger;
  private readonly fetchImpl: typeof fetch;
  private readonly eventReconnectMs: number;
  private readonly requestTimeoutMs: number;
  private readonly emitter = new EventEmitter();
  private controller?: AbortController;
  private reconnectTimer?: NodeJS.Timeout;
  private running = false;
  private version?: ProtocolVersion;

  constructor(options: OpencodeClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.token = options.token;
    this.password = options.password;
    this.versionHint = options.version ?? 'auto';
    this.log = options.logger ?? silentLogger;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.eventReconnectMs = options.eventReconnectMs ?? 2000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30000;
  }

  async health(): Promise<boolean> {
    try {
      const version = await this.ensureVersion();
      const response = await this.request('GET', version === 'v2' ? '/api/info' : '/session?limit=1', undefined, version);
      return response.ok;
    } catch {
      return false;
    }
  }

  async createSession(input: { title?: string; directory?: string; model?: string; agent?: string } = {}): Promise<{ id: string }> {
    const version = await this.ensureVersion();
    if (version === 'v2') {
      const body: Record<string, unknown> = { title: input.title };
      if (input.model) body.model = parseModel(input.model);
      if (input.directory) body.location = { directory: input.directory };
      const data = unwrapData(await this.requestJson('POST', '/api/session', body, version));
      const id = typeof data.id === 'string' ? data.id : undefined;
      if (!id) {
        throw new Error('opencode v2 did not return a session id');
      }
      return { id };
    }
    const response = await this.request('POST', '/session', { title: input.title, directory: input.directory }, version);
    if (!response.ok) {
      throw await this.toError(response, 'create session failed');
    }
    const data = (await response.json()) as { id?: string };
    if (!data.id) {
      throw new Error('opencode did not return a session id');
    }
    return { id: data.id };
  }

  async prompt(sessionId: string, text: string, input: { agent?: string; model?: string } = {}): Promise<unknown> {
    const version = await this.ensureVersion();
    if (version === 'v2') {
      return this.requestJson('POST', `/api/session/${encodeURIComponent(sessionId)}/prompt`, { text }, version);
    }
    const body: Record<string, unknown> = { parts: [{ type: 'text', text }] };
    if (input.agent) {
      body.agent = input.agent;
    }
    if (input.model) {
      body.model = input.model;
    }
    const response = await this.request('POST', `/session/${encodeURIComponent(sessionId)}/message`, body, version);
    if (!response.ok) {
      throw await this.toError(response, 'prompt failed');
    }
    return response.json().catch(() => ({}));
  }

  async abort(sessionId: string): Promise<void> {
    const version = await this.ensureVersion();
    const response = await this.request(
      'POST',
      version === 'v2'
        ? `/api/session/${encodeURIComponent(sessionId)}/interrupt`
        : `/session/${encodeURIComponent(sessionId)}/abort`,
      {},
      version,
    );
    if (!response.ok && response.status !== 404) {
      throw await this.toError(response, 'abort failed');
    }
  }

  async replyPermission(sessionId: string, permissionId: string, response: 'once' | 'always' | 'reject'): Promise<void> {
    const version = await this.ensureVersion();
    const res = await this.request(
      'POST',
      version === 'v2'
        ? `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(permissionId)}/reply`
        : `/session/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(permissionId)}`,
      version === 'v2' ? { decision: response } : { response },
      version,
    );
    if (!res.ok) {
      throw await this.toError(res, 'permission reply failed');
    }
  }

  async answerQuestion(sessionId: string, questionId: string, text: string): Promise<void> {
    const version = await this.ensureVersion();
    if (version === 'v2') {
      const detailResponse = await this.request(
        'GET',
        `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(questionId)}`,
        undefined,
        version,
      );
      if (detailResponse.ok) {
        const detail = unwrapData(await detailResponse.json().catch(() => ({})));
        const fields = Array.isArray(detail.fields) ? detail.fields.filter((field) => !field?.hidden) : [];
        const field = fields[0] as { key?: string; type?: string; options?: { label?: string; value?: string }[] } | undefined;
        if (field?.key) {
          const value = field.options?.find((option) => option.label === text || option.value === text)?.value ?? text;
          const answer: Record<string, unknown> = {
            [field.key]: field.type === 'multiselect' ? [value] : value,
          };
          await this.requestJson(
            'POST',
            `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(questionId)}/reply`,
            { answer },
            version,
          );
          return;
        }
      }
    }
    // v1 question answers arrive as a new user message; v2 without a form uses the same fallback.
    await this.prompt(sessionId, text);
  }

  onEvent(listener: Listener): () => void {
    this.emitter.on('event', listener);
    return () => this.emitter.off('event', listener);
  }

  startEvents(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    void this.eventLoop();
  }

  stopEvents(): void {
    this.running = false;
    this.controller?.abort();
    this.controller = undefined;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private async ensureVersion(): Promise<ProtocolVersion> {
    if (this.version) return this.version;
    if (this.versionHint === 'v1' || this.versionHint === 'v2') {
      this.version = this.versionHint;
      return this.version;
    }
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/api/info`, {
        headers: this.authHeaders('v2'),
      });
      if (response.ok) {
        const info = (await response.json().catch(() => ({}))) as { version?: unknown };
        this.version = String(info.version ?? '').startsWith('2') ? 'v2' : 'v1';
        return this.version;
      }
      if (response.status === 404 || response.status === 400) {
        this.version = 'v1';
        return this.version;
      }
    } catch {
      // Detection failure is not cached; the next health/event attempt can retry.
      return 'v1';
    }
    return 'v1';
  }

  private async eventLoop(): Promise<void> {
    while (this.running) {
      try {
        const version = await this.ensureVersion();
        this.controller = new AbortController();
        const response = await this.fetchImpl(`${this.baseUrl}${version === 'v2' ? '/api/event' : '/event'}`, {
          headers: { ...this.authHeaders(version), accept: 'text/event-stream' },
          signal: this.controller.signal,
        });
        if (!response.ok || !response.body) {
          throw new Error(`event stream failed: ${response.status}`);
        }
        await this.consumeSse(response.body as ReadableStream<Uint8Array>, version);
      } catch (error) {
        if (!this.running) {
          break;
        }
        this.log.warn('opencode event stream dropped', { error: (error as Error).message });
      }
      if (!this.running) {
        break;
      }
      await new Promise<void>((resolve) => {
        this.reconnectTimer = setTimeout(resolve, this.eventReconnectMs);
        this.reconnectTimer.unref?.();
      });
    }
  }

  private async consumeSse(body: ReadableStream<Uint8Array>, version: ProtocolVersion): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (this.running) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        let index = buffer.indexOf('\n\n');
        while (index >= 0) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          this.handleSseFrame(frame, version);
          index = buffer.indexOf('\n\n');
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  private handleSseFrame(frame: string, version: ProtocolVersion): void {
    const dataLines: string[] = [];
    for (const line of frame.split('\n')) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (dataLines.length === 0) {
      return;
    }
    const raw = dataLines.join('\n');
    if (!raw) {
      return;
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      const event = version === 'v2' ? translateV2Event(parsed) : (parsed as OpencodeEvent);
      if (event && typeof event.type === 'string') {
        this.emitter.emit('event', event);
      }
    } catch {
      // ignore malformed frames
    }
  }

  private authHeaders(version: ProtocolVersion): Record<string, string> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (version === 'v2') {
      const secret = this.password ?? this.token;
      if (secret) {
        headers.authorization = `Basic ${Buffer.from(`opencode:${secret}`).toString('base64')}`;
      }
      return headers;
    }
    if (this.token) {
      headers.authorization = `Bearer ${this.token}`;
    }
    return headers;
  }

  private async request(method: string, path: string, body: unknown, version: ProtocolVersion): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    timer.unref?.();
    try {
      return await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: this.authHeaders(version),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private async requestJson(method: string, path: string, body: unknown, version: ProtocolVersion): Promise<unknown> {
    const response = await this.request(method, path, body, version);
    if (!response.ok) {
      throw await this.toError(response, `${method} ${path} failed`);
    }
    return response.json().catch(() => ({}));
  }

  private async toError(response: Response, prefix: string): Promise<OpencodeHttpError> {
    const body = await response.text().catch(() => '');
    return new OpencodeHttpError(`${prefix}: ${response.status}`, response.status, body);
  }
}

export function createLoggerForClient(baseUrl: string, logger?: Logger): Logger {
  return (logger ?? createLogger()).child({ opencode: baseUrl });
}

function unwrapData(value: unknown): Record<string, any> {
  if (!value || typeof value !== 'object') return {};
  const record = value as Record<string, any>;
  if (record.data && typeof record.data === 'object') return record.data;
  return record;
}

function parseModel(model: string): Record<string, string> {
  const slash = model.indexOf('/');
  if (slash > 0) {
    return { providerID: model.slice(0, slash), id: model.slice(slash + 1) };
  }
  return { id: model };
}

function translateV2Event(raw: unknown): OpencodeEvent | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const event = raw as { type?: unknown; data?: Record<string, any> };
  const data = event.data ?? {};
  const sessionID = stringOf(data.sessionID ?? data.sessionId);
  switch (event.type) {
    case 'session.text.delta':
      return {
        type: 'message.part.updated',
        properties: {
          sessionID,
          part: {
            id: `text:${stringOf(data.messageID ?? data.partID) ?? 'default'}`,
            sessionID,
            type: 'text',
            text: stringOf(data.delta) ?? '',
          },
        },
      };
    case 'session.reasoning.delta':
      return {
        type: 'message.part.updated',
        properties: {
          sessionID,
          part: {
            id: `reasoning:${stringOf(data.messageID ?? data.partID) ?? 'default'}`,
            sessionID,
            type: 'reasoning',
            text: stringOf(data.delta) ?? '',
          },
        },
      };
    case 'session.idle':
    case 'session.execution.succeeded':
    case 'session.execution.interrupted':
      return { type: 'session.idle', properties: { sessionID } };
    case 'session.execution.failed':
      return { type: 'session.error', properties: { sessionID, error: data.error } };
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
      const fields = Array.isArray(form?.fields) ? form!.fields.filter((field) => !field?.hidden) : [];
      const first = fields[0];
      const options = Array.isArray(first?.options)
        ? first!.options.map((option) => stringOf(option?.label ?? option?.value)).filter((value): value is string => Boolean(value))
        : undefined;
      return {
        type: 'question.asked',
        properties: {
          id: stringOf(form?.id),
          sessionID: stringOf(form?.sessionID) ?? sessionID,
          text: stringOf(first?.title ?? first?.description ?? first?.key) ?? 'form input',
          options,
        },
      };
    }
    default:
      return undefined;
  }
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}
