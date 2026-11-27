import { EventEmitter } from 'node:events';
import { createLogger, silentLogger, type Logger } from '../logger';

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
  logger?: Logger;
  fetchImpl?: typeof fetch;
  eventReconnectMs?: number;
  requestTimeoutMs?: number;
}

type Listener = (event: OpencodeEvent) => void;

export class OpencodeClient {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly log: Logger;
  private readonly fetchImpl: typeof fetch;
  private readonly eventReconnectMs: number;
  private readonly requestTimeoutMs: number;
  private readonly emitter = new EventEmitter();
  private controller?: AbortController;
  private reconnectTimer?: NodeJS.Timeout;
  private running = false;

  constructor(options: OpencodeClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.token = options.token;
    this.log = options.logger ?? silentLogger;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.eventReconnectMs = options.eventReconnectMs ?? 2000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30000;
  }

  async health(): Promise<boolean> {
    try {
      const response = await this.request('GET', '/session?limit=1');
      return response.ok;
    } catch {
      return false;
    }
  }

  async createSession(input: { title?: string; directory?: string } = {}): Promise<{ id: string }> {
    const response = await this.request('POST', '/session', { title: input.title, directory: input.directory });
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
    const body: Record<string, unknown> = { parts: [{ type: 'text', text }] };
    if (input.agent) {
      body.agent = input.agent;
    }
    if (input.model) {
      body.model = input.model;
    }
    const response = await this.request('POST', `/session/${encodeURIComponent(sessionId)}/message`, body);
    if (!response.ok) {
      throw await this.toError(response, 'prompt failed');
    }
    return response.json().catch(() => ({}));
  }

  async abort(sessionId: string): Promise<void> {
    const response = await this.request('POST', `/session/${encodeURIComponent(sessionId)}/abort`, {});
    if (!response.ok && response.status !== 404) {
      throw await this.toError(response, 'abort failed');
    }
  }

  async replyPermission(sessionId: string, permissionId: string, response: 'once' | 'always' | 'reject'): Promise<void> {
    const res = await this.request(
      'POST',
      `/session/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(permissionId)}`,
      { response },
    );
    if (!res.ok) {
      throw await this.toError(res, 'permission reply failed');
    }
  }

  async answerQuestion(sessionId: string, _questionId: string, text: string): Promise<void> {
    // opencode question answers arrive as a new user message.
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

  private async eventLoop(): Promise<void> {
    while (this.running) {
      try {
        this.controller = new AbortController();
        const response = await this.fetchImpl(`${this.baseUrl}/event`, {
          headers: this.headers(),
          signal: this.controller.signal,
        });
        if (!response.ok || !response.body) {
          throw new Error(`event stream failed: ${response.status}`);
        }
        await this.consumeSse(response.body as ReadableStream<Uint8Array>);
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

  private async consumeSse(body: ReadableStream<Uint8Array>): Promise<void> {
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
          this.handleSseFrame(frame);
          index = buffer.indexOf('\n\n');
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  private handleSseFrame(frame: string): void {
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
      const parsed = JSON.parse(raw) as OpencodeEvent;
      if (parsed && typeof parsed.type === 'string') {
        this.emitter.emit('event', parsed);
      }
    } catch {
      // ignore malformed frames
    }
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.token) {
      headers.authorization = `Bearer ${this.token}`;
    }
    return headers;
  }

  private async request(method: string, path: string, body?: unknown): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    timer.unref?.();
    try {
      return await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: this.headers(),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private async toError(response: Response, prefix: string): Promise<OpencodeHttpError> {
    const body = await response.text().catch(() => '');
    return new OpencodeHttpError(`${prefix}: ${response.status}`, response.status, body);
  }
}

export function createLoggerForClient(baseUrl: string, logger?: Logger): Logger {
  return (logger ?? createLogger()).child({ opencode: baseUrl });
}
