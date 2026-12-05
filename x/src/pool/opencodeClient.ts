import { EventEmitter } from 'node:events';
import { createLogger, errorFields, silentLogger, type Logger } from '../logger';
import type { OpencodeVersion } from '../config/config';
import type {
  AgentCapabilities,
  AgentCatalog,
  AgentCatalogOption,
  AgentCreateSessionInput,
  AgentEvent,
  AgentPathOption,
  AgentPromptInput,
  AgentSessionId,
  AgentSessionState,
  AgentSnapshot,
  AgentSnapshotAnchor,
  PromptReceipt,
} from '../agent/types';
import type { OpenCodeProtocol } from '../providers/opencode/protocol';
import { OpenCodeProtocolRegistry } from '../providers/opencode/registry';
import { OpencodeHttpError } from '../providers/opencode/errors';
import { translateV2Event } from '../providers/opencode/v2/events';

export type {
  AgentCapabilities,
  AgentCatalog,
  AgentCatalogOption,
  AgentCreateSessionInput,
  AgentEvent,
  AgentPathOption,
  AgentPromptInput,
  AgentSessionId,
  AgentSessionState,
  AgentSnapshot,
  AgentSnapshotAnchor,
  PromptReceipt,
} from '../agent/types';

export { OpencodeHttpError } from '../providers/opencode/errors';
export { translateV2Event } from '../providers/opencode/v2/events';

export type OpencodeEvent = AgentEvent;
export type OpencodeSessionState = AgentSessionState;
export type OpencodeCatalogOption = AgentCatalogOption;
export type OpencodePathOption = AgentPathOption;
export type OpencodeCatalog = AgentCatalog;
export type OpencodeSnapshotAnchor = AgentSnapshotAnchor;
export type OpencodeSessionSnapshot = AgentSnapshot;

export interface OpencodeClientOptions {
  baseUrl: string;
  token?: string;
  /** OpenCode v2 uses HTTP Basic auth with fixed username `opencode`. */
  password?: string;
  /** `auto` probes `/api/info`; explicit v1/v2 skips probing. */
  version?: OpencodeVersion;
  logger?: Logger;
  fetchImpl?: typeof fetch;
  /** @deprecated use eventReconnectBaseMs */
  eventReconnectMs?: number;
  eventReconnectBaseMs?: number;
  eventReconnectMaxMs?: number;
  eventIdleTimeoutMs?: number;
  requestTimeoutMs?: number;
  onStreamOpen?: () => void;
  onStreamFailure?: (error: Error) => void;
  onReconnect?: () => void;
  protocolRegistry?: OpenCodeProtocolRegistry;
}

type Listener = (event: AgentEvent) => void;

export const OPENCODE_CAPABILITIES: AgentCapabilities = {
  streaming: true,
  sessions: true,
  sessionReuse: true,
  snapshot: true,
  abort: true,
  permission: true,
  question: true,
  modelSelection: true,
  agentSelection: true,
  workdirSelection: true,
  catalog: true,
  reconnectRecovery: 'snapshot',
};

export class OpencodeClient {
  readonly provider = 'opencode';
  readonly capabilities = OPENCODE_CAPABILITIES;
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly password?: string;
  private readonly versionHint: OpencodeVersion;
  private readonly log: Logger;
  private readonly fetchImpl: typeof fetch;
  private readonly eventReconnectBaseMs: number;
  private readonly eventReconnectMaxMs: number;
  private readonly eventIdleTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly onStreamOpen?: () => void;
  private readonly onStreamFailure?: (error: Error) => void;
  private readonly onReconnect?: () => void;
  private readonly emitter = new EventEmitter();
  private readonly registry: OpenCodeProtocolRegistry;
  private controller?: AbortController;
  private reconnectTimer?: NodeJS.Timeout;
  private running = false;
  private protocol?: OpenCodeProtocol;

  constructor(options: OpencodeClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.token = options.token;
    this.password = options.password;
    this.versionHint = options.version ?? 'auto';
    this.log = options.logger ?? silentLogger;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.eventReconnectBaseMs = options.eventReconnectBaseMs ?? options.eventReconnectMs ?? 2000;
    this.eventReconnectMaxMs = options.eventReconnectMaxMs ?? 30000;
    this.eventIdleTimeoutMs = options.eventIdleTimeoutMs ?? 60000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30000;
    this.onStreamOpen = options.onStreamOpen;
    this.onStreamFailure = options.onStreamFailure;
    this.onReconnect = options.onReconnect;
    this.registry = options.protocolRegistry ?? new OpenCodeProtocolRegistry();
  }

  async health(): Promise<boolean> {
    try {
      const protocol = await this.resolveProtocol();
      return await protocol.health(this.context(protocol));
    } catch (error) {
      this.log.debug('opencode health check failed', { ...errorFields(error), baseUrl: this.baseUrl });
      return false;
    }
  }

  async catalog(): Promise<AgentCatalog> {
    const protocol = await this.resolveProtocol();
    return protocol.catalog(this.context(protocol));
  }

  async createSession(input: AgentCreateSessionInput = {}): Promise<{ id: AgentSessionId }> {
    const protocol = await this.resolveProtocol();
    return protocol.createSession(this.context(protocol), input);
  }

  async prompt(
    sessionId: AgentSessionId,
    text: string,
    input: AgentPromptInput = {},
  ): Promise<PromptReceipt> {
    const protocol = await this.resolveProtocol();
    return protocol.prompt(this.context(protocol), sessionId, text, input);
  }

  async abort(sessionId: AgentSessionId): Promise<void> {
    const protocol = await this.resolveProtocol();
    return protocol.abort(this.context(protocol), sessionId);
  }

  async replyPermission(
    sessionId: AgentSessionId,
    permissionId: string,
    response: 'once' | 'always' | 'reject',
  ): Promise<void> {
    const protocol = await this.resolveProtocol();
    return protocol.replyPermission(this.context(protocol), sessionId, permissionId, response);
  }

  async answerQuestion(
    sessionId: AgentSessionId,
    questionId: string,
    input: string | { text?: string; answers?: Record<string, unknown> },
  ): Promise<void> {
    const protocol = await this.resolveProtocol();
    return protocol.answerQuestion(this.context(protocol), sessionId, questionId, input);
  }

  async getSessionSnapshot(
    sessionId: AgentSessionId,
    startedAt = 0,
    anchor?: AgentSnapshotAnchor,
  ): Promise<AgentSnapshot> {
    const protocol = await this.resolveProtocol();
    return protocol.snapshot(this.context(protocol), sessionId, startedAt, anchor);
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

  private context(protocol: OpenCodeProtocol) {
    return {
      request: (method: string, path: string, body?: unknown) => this.request(method, path, body, protocol),
      requestJson: (method: string, path: string, body?: unknown) => this.requestJson(method, path, body, protocol),
      getOptionalJson: (path: string) => this.getOptionalJson(path, protocol),
      logger: this.log,
    };
  }

  private async resolveProtocol(): Promise<OpenCodeProtocol> {
    if (this.protocol) return this.protocol;
    const resolved = await this.registry.resolve(
      this.versionHint,
      { token: this.token, password: this.password },
      async (path, headers) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        timer.unref?.();
        try {
          const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
            headers,
            signal: controller.signal,
          });
          if (!response.ok) return { status: response.status };
          const body = (await response.json().catch(() => ({}))) as { version?: unknown };
          return { status: response.status, body };
        } finally {
          clearTimeout(timer);
        }
      },
    );
    if (resolved.cache) this.protocol = resolved.protocol;
    return resolved.protocol;
  }

  private async eventLoop(): Promise<void> {
    let attempt = 0;
    while (this.running) {
      let reconnected = false;
      try {
        const protocol = await this.resolveProtocol();
        this.controller = new AbortController();
        const response = await this.fetchImpl(`${this.baseUrl}${protocol.eventPath}`, {
          headers: { ...protocol.authHeaders({ token: this.token, password: this.password }), accept: 'text/event-stream' },
          signal: this.controller.signal,
        });
        if (!response.ok || !response.body) {
          throw new Error(`event stream failed: ${response.status}`);
        }
        reconnected = attempt > 0;
        attempt = 0;
        this.onStreamOpen?.();
        if (reconnected) this.onReconnect?.();
        await this.consumeSse(response.body as ReadableStream<Uint8Array>, protocol);
        throw new Error('event stream ended');
      } catch (error) {
        this.controller?.abort();
        this.controller = undefined;
        if (!this.running) break;
        attempt += 1;
        const message = error instanceof Error ? error : new Error(String(error));
        this.onStreamFailure?.(message);
        this.log.warn('opencode event stream dropped', {
          error: message.message,
          attempt,
          delayMs: this.reconnectDelay(attempt),
        });
      }
      if (!this.running) break;
      await new Promise<void>((resolve) => {
        this.reconnectTimer = setTimeout(resolve, this.reconnectDelay(attempt));
        this.reconnectTimer.unref?.();
      });
    }
  }

  private reconnectDelay(attempt: number): number {
    const base = Math.max(1, this.eventReconnectBaseMs);
    const max = Math.max(base, this.eventReconnectMaxMs);
    const raw = Math.min(max, base * 2 ** Math.max(0, attempt - 1));
    return Math.round(raw * (0.5 + Math.random() * 0.5));
  }

  private async consumeSse(body: ReadableStream<Uint8Array>, protocol: OpenCodeProtocol): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (this.running) {
        const result = await this.readWithTimeout(reader);
        if (result === 'timeout') {
          await reader.cancel().catch(() => undefined);
          throw new Error(`event stream idle timeout after ${this.eventIdleTimeoutMs}ms`);
        }
        if (result.done) break;
        buffer += decoder.decode(result.value, { stream: true });
        let index = buffer.indexOf('\n\n');
        while (index >= 0) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          this.handleSseFrame(frame, protocol);
          index = buffer.indexOf('\n\n');
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  private async readWithTimeout(
    reader: ReadableStreamDefaultReader<Uint8Array>,
  ): Promise<ReadableStreamReadResult<Uint8Array> | 'timeout'> {
    let timer: NodeJS.Timeout | undefined;
    const read = reader.read();
    read.catch(() => undefined);
    try {
      return await Promise.race([
        read,
        new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), this.eventIdleTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private handleSseFrame(frame: string, protocol: OpenCodeProtocol): void {
    const dataLines: string[] = [];
    let eventId: string | undefined;
    for (const rawLine of frame.split('\n')) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line.startsWith('id:')) {
        const id = line.slice(3).trim();
        eventId = id || undefined;
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (dataLines.length === 0) return;
    const raw = dataLines.join('\n');
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as unknown;
      const event = protocol.decodeEvent(parsed);
      if (event && typeof event.type === 'string') {
        if (eventId) event.id = eventId;
        this.emitter.emit('event', event);
      }
    } catch (error) {
      this.log.debug('opencode malformed event frame ignored', {
        ...errorFields(error),
        baseUrl: this.baseUrl,
        protocol: protocol.id,
        bytes: Buffer.byteLength(raw),
      });
    }
  }

  private async getOptionalJson(path: string, protocol: OpenCodeProtocol): Promise<unknown> {
    try {
      const response = await this.request('GET', path, undefined, protocol);
      if (!response.ok) return undefined;
      return await response.json().catch(() => undefined);
    } catch (error) {
      this.log.debug('opencode optional request failed', {
        ...errorFields(error),
        baseUrl: this.baseUrl,
        path,
        protocol: protocol.id,
      });
      return undefined;
    }
  }

  private async request(
    method: string,
    path: string,
    body: unknown,
    protocol: OpenCodeProtocol,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    timer.unref?.();
    try {
      return await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: protocol.authHeaders({ token: this.token, password: this.password }),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private async requestJson(
    method: string,
    path: string,
    body: unknown,
    protocol: OpenCodeProtocol,
  ): Promise<unknown> {
    const response = await this.request(method, path, body, protocol);
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new OpencodeHttpError(`${method} ${path} failed: ${response.status}`, response.status, text);
    }
    return response.json().catch(() => ({}));
  }
}

export function createLoggerForClient(baseUrl: string, logger?: Logger): Logger {
  return (logger ?? createLogger()).child({ opencode: baseUrl });
}
