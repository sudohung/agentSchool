import { EventEmitter } from 'node:events';
import { createLogger, errorFields, silentLogger, type Logger } from '../logger';
import type { OpencodeVersion } from '../config/config';
import type { QuestionField } from '../protocol/types';

export interface OpencodeEvent {
  type: string;
  properties?: Record<string, unknown>;
}

export type OpencodeSessionState = 'running' | 'idle' | 'error' | 'missing' | 'unknown';

export interface PromptReceipt {
  messageId?: string;
  turnId?: string;
  raw?: unknown;
}

export interface OpencodeCatalogOption {
  value: string;
  label: string;
  provider?: string;
}

export interface OpencodePathOption {
  value: string;
  label: string;
  projectID?: string;
}

export interface OpencodeCatalog {
  models: OpencodeCatalogOption[];
  agents: OpencodeCatalogOption[];
  paths: OpencodePathOption[];
}

export interface OpencodeSnapshotAnchor {
  baselineMessageIds: string[];
  userMessageId?: string;
  userMessageOrder?: number;
}

export interface OpencodeSessionSnapshot {
  state: OpencodeSessionState;
  text?: string;
  reasoning?: string;
  error?: string;
  reason?:
    | 'idle-stop'
    | 'idle'
    | 'current-turn-error'
    | 'historical-error'
    | 'tool-step'
    | 'legacy-completed'
    | 'missing-anchor'
    | 'missing'
    | 'unknown';
  finalMessageId?: string;
  messageIds?: string[];
  anchor?: OpencodeSnapshotAnchor;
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
  /** @deprecated use eventReconnectBaseMs */
  eventReconnectMs?: number;
  eventReconnectBaseMs?: number;
  eventReconnectMaxMs?: number;
  eventIdleTimeoutMs?: number;
  requestTimeoutMs?: number;
  onStreamOpen?: () => void;
  onStreamFailure?: (error: Error) => void;
  onReconnect?: () => void;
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
  private readonly eventReconnectBaseMs: number;
  private readonly eventReconnectMaxMs: number;
  private readonly eventIdleTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly onStreamOpen?: () => void;
  private readonly onStreamFailure?: (error: Error) => void;
  private readonly onReconnect?: () => void;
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
    this.eventReconnectBaseMs = options.eventReconnectBaseMs ?? options.eventReconnectMs ?? 2000;
    this.eventReconnectMaxMs = options.eventReconnectMaxMs ?? 30000;
    this.eventIdleTimeoutMs = options.eventIdleTimeoutMs ?? 60000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30000;
    this.onStreamOpen = options.onStreamOpen;
    this.onStreamFailure = options.onStreamFailure;
    this.onReconnect = options.onReconnect;
  }

  async health(): Promise<boolean> {
    try {
      const version = await this.ensureVersion();
      const response = await this.request('GET', version === 'v2' ? '/api/info' : '/session?limit=1', undefined, version);
      return response.ok;
    } catch (error) {
      this.log.debug('opencode health check failed', { ...errorFields(error), baseUrl: this.baseUrl });
      return false;
    }
  }

  /**
   * Probe the opencode provider/agent catalog for the admin form. Different
   * opencode versions expose slightly different paths, so try the documented
   * variants and degrade to an empty list rather than failing the whole form.
   */
  async catalog(): Promise<OpencodeCatalog> {
    const version = await this.ensureVersion();
    const base = version === 'v2' ? '/api' : '';
    const providerPaths = [`${base}/model`, `${base}/config/providers`, `${base}/config`];
    const agentPaths = [`${base}/agent`, `${base}/agents`, `${base}/config/agents`];
    let providersPayload: unknown;
    for (const path of providerPaths) {
      const payload = await this.getOptionalJson(path, version);
      if (payload !== undefined && catalogModels(payload).length > 0) {
        providersPayload = payload;
        break;
      }
    }
    let agentsPayload: unknown;
    for (const path of agentPaths) {
      const payload = await this.getOptionalJson(path, version);
      if (payload !== undefined && catalogAgents(payload).length > 0) {
        agentsPayload = payload;
        break;
      }
    }
    const projectPayload = await this.getOptionalJson(`${base}/project`, version);
    const paths = catalogProjectPaths(projectPayload);
    if (version === 'v2') {
      for (const project of catalogProjects(projectPayload)) {
        if (!project.id) continue;
        const worktreePayload = await this.getOptionalJson(
          `${base}/worktree?projectID=${encodeURIComponent(project.id)}`,
          version,
        );
        if (worktreePayload === undefined) continue;
        const worktreeData = unwrapData(worktreePayload);
        const worktrees = Array.isArray(worktreeData)
          ? worktreeData
          : Array.isArray(worktreeData.worktrees)
            ? worktreeData.worktrees
            : [];
        for (const worktree of worktrees as Record<string, any>[]) {
          const directory = stringOf(worktree?.directory ?? worktree?.path);
          if (directory) paths.push({ value: directory, label: directory, projectID: project.id });
        }
      }
    }
    return {
      models: catalogModels(providersPayload),
      agents: catalogAgents(agentsPayload),
      paths: dedupePaths(paths),
    };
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

  async prompt(sessionId: string, text: string, input: { agent?: string; model?: string } = {}): Promise<PromptReceipt> {
    const version = await this.ensureVersion();
    if (version === 'v2') {
      const raw = await this.requestJson('POST', `/api/session/${encodeURIComponent(sessionId)}/prompt`, { text }, version);
      return promptReceipt(raw);
    }
    const body: Record<string, unknown> = { parts: [{ type: 'text', text }] };
    if (input.agent) {
      body.agent = input.agent;
    }
    if (input.model) {
      body.model = parseV1Model(input.model);
    }
    const response = await this.request('POST', `/session/${encodeURIComponent(sessionId)}/message`, body, version);
    if (!response.ok) {
      throw await this.toError(response, 'prompt failed');
    }
    return promptReceipt(await response.json().catch(() => ({})));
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

  async answerQuestion(
    sessionId: string,
    questionId: string,
    input: string | { text?: string; answers?: Record<string, unknown> },
  ): Promise<void> {
    const payload = typeof input === 'string' ? { text: input } : input;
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
        const fields = (Array.isArray(detail.fields) ? detail.fields : [])
          .filter((field) => !field?.hidden)
          .map((field) => normalizeField(field)) as QuestionField[];
        if (fields.length > 0) {
          const answer = buildFormAnswer(fields, payload);
          if (Object.keys(answer).length > 0) {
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
    }
    // v1 question answers arrive as a new user message; v2 without a form uses the same fallback.
    await this.prompt(sessionId, payload.text ?? '');
  }

  /**
   * Read the current OpenCode session state. Used after an SSE reconnect to
   * recover a completion event that was emitted while the stream was down.
   */
  async getSessionSnapshot(
    sessionId: string,
    startedAt = 0,
    anchor?: OpencodeSnapshotAnchor,
  ): Promise<OpencodeSessionSnapshot> {
    const version = await this.ensureVersion();
    if (version === 'v2') {
      const response = await this.request(
        'GET',
        `/api/session/${encodeURIComponent(sessionId)}/message?order=desc&limit=30`,
        undefined,
        version,
      );
      if (response.status === 404) return { state: 'missing' };
      if (!response.ok) return { state: 'unknown' };
      return parseV2Snapshot(unwrapData(await response.json().catch(() => ({}))), startedAt, anchor);
    }
    const response = await this.request(
      'GET',
      `/session/${encodeURIComponent(sessionId)}/message`,
      undefined,
      version,
    );
    // A 404 on the v1 message endpoint may mean the endpoint is unsupported;
    // do not turn it into a false "session missing" completion.
    if (!response.ok) return { state: 'unknown' };
    return parseV1Snapshot(await response.json().catch(() => []), startedAt, anchor);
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
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    timer.unref?.();
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/api/info`, {
        headers: this.authHeaders('v2'),
        signal: controller.signal,
      });
      if (response.ok) {
        const info = (await response.json().catch(() => ({}))) as { version?: unknown };
        this.version = String(info.version ?? '').startsWith('2') ? 'v2' : 'v1';
        return this.version;
      }
      if (response.status === 404) {
        this.version = 'v1';
        return this.version;
      }
      // 400/401/403 describe an unusable or unauthenticated endpoint, not v1.
      return 'v1';
    } catch (error) {
      // Probe timeout/network errors are not cached; retry on the next use.
      this.log.debug('opencode version probe failed', { ...errorFields(error), baseUrl: this.baseUrl });
      return 'v1';
    } finally {
      clearTimeout(timer);
    }
  }

  private async eventLoop(): Promise<void> {
    let attempt = 0;
    while (this.running) {
      let reconnected = false;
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
        reconnected = attempt > 0;
        attempt = 0;
        this.onStreamOpen?.();
        if (reconnected) this.onReconnect?.();
        await this.consumeSse(response.body as ReadableStream<Uint8Array>, version);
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

  private async consumeSse(body: ReadableStream<Uint8Array>, version: ProtocolVersion): Promise<void> {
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
          this.handleSseFrame(frame, version);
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
    } catch (error) {
      this.log.debug('opencode malformed event frame ignored', {
        ...errorFields(error),
        baseUrl: this.baseUrl,
        bytes: Buffer.byteLength(raw),
      });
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
    // opencode 1.x can be deployed with Basic auth (`opencode:<password>`).
    // Prefer password when present, then keep Bearer token compatibility.
    if (this.password) {
      headers.authorization = `Basic ${Buffer.from(`opencode:${this.password}`).toString('base64')}`;
    } else if (this.token) {
      headers.authorization = `Bearer ${this.token}`;
    }
    return headers;
  }

  private async getOptionalJson(path: string, version: ProtocolVersion): Promise<unknown> {
    try {
      const response = await this.request('GET', path, undefined, version);
      if (!response.ok) return undefined;
      return await response.json().catch(() => undefined);
    } catch (error) {
      this.log.debug('opencode optional request failed', {
        ...errorFields(error),
        baseUrl: this.baseUrl,
        path,
        version,
      });
      return undefined;
    }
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

function parseV1Model(model: string): Record<string, string> {
  const slash = model.indexOf('/');
  if (slash > 0) {
    return { providerID: model.slice(0, slash), modelID: model.slice(slash + 1) };
  }
  return { modelID: model };
}

function catalogProjects(payload: unknown): { id?: string; value?: string; label?: string }[] {
  if (payload === undefined) return [];
  const data = unwrapData(payload);
  const projects = Array.isArray(data)
    ? data
    : Array.isArray(data.projects)
      ? data.projects
      : Array.isArray(payload)
        ? payload
        : [];
  return (projects as Record<string, any>[])
    .filter((project) => project && typeof project === 'object')
    .map((project) => {
      const value = stringOf(project.canonical ?? project.directory ?? project.path);
      return {
        id: stringOf(project.id),
        value,
        label: value
          ? (stringOf(project.name) ? `${String(project.name)} · ${value}` : value)
          : undefined,
      };
    });
}

function catalogProjectPaths(payload: unknown): OpencodePathOption[] {
  return catalogProjects(payload)
    .filter((project) => project.value)
    .map((project) => ({
      value: project.value!,
      label: project.label ?? project.value!,
      projectID: project.id,
    }));
}

function dedupePaths(paths: OpencodePathOption[]): OpencodePathOption[] {
  const seen = new Set<string>();
  return paths.filter((item) => {
    if (seen.has(item.value)) return false;
    seen.add(item.value);
    return true;
  });
}

function catalogModels(payload: unknown): OpencodeCatalogOption[] {
  if (payload === undefined) return [];
  const data = unwrapData(payload);
  const rawList = Array.isArray(data)
    ? data
    : Array.isArray(payload)
      ? payload
      : Array.isArray(data.providers)
        ? data.providers
        : Array.isArray(data.provider)
          ? data.provider
          : [];
  // Some opencode builds expose GET /api/model as a flat provider/model list:
  // [{ providerID, modelID, name, type }] instead of providers[].models{}.
  const flatModels = (rawList as Record<string, any>[]).filter(
    (item) =>
      item &&
      typeof item === 'object' &&
      (item.providerID ?? item.providerId) &&
      (item.modelID ?? item.modelId ?? item.id) &&
      !item.models,
  );
  if (flatModels.length > 0) {
    return dedupeCatalog(
      flatModels.map((model) => {
        const providerId = stringOf(model.providerID ?? model.providerId);
        const modelId = stringOf(model.modelID ?? model.modelId ?? model.id)!;
        const modelName = stringOf(model.name ?? model.label) ?? modelId;
        return {
          value: providerId ? `${providerId}/${modelId}` : modelId,
          label: providerId ? `${providerId} / ${modelName}` : modelName,
          provider: providerId,
        };
      }),
    );
  }
  const providers = rawList;
  const out: OpencodeCatalogOption[] = [];
  for (const provider of providers as Record<string, any>[]) {
    if (!provider || typeof provider !== 'object') continue;
    const providerId = stringOf(provider.id ?? provider.providerID ?? provider.providerId);
    const providerName = stringOf(provider.name ?? provider.label) ?? providerId;
    const models = provider.models;
    const entries: [string | undefined, unknown][] = Array.isArray(models)
      ? models.map((model) => [undefined, model])
      : models && typeof models === 'object'
        ? Object.entries(models as Record<string, unknown>)
        : [];
    for (const [key, raw] of entries) {
      const model = (raw ?? {}) as Record<string, any>;
      const modelId = stringOf(model.id ?? model.modelID ?? model.modelId) ?? key;
      if (!modelId) continue;
      const value = providerId ? `${providerId}/${modelId}` : modelId;
      const modelName = stringOf(model.name ?? model.label) ?? modelId;
      out.push({
        value,
        label: providerName ? `${providerName} / ${modelName}` : modelName,
        provider: providerId,
      });
    }
  }
  return dedupeCatalog(out);
}

function catalogAgents(payload: unknown): OpencodeCatalogOption[] {
  if (payload === undefined) return [];
  const data = unwrapData(payload);
  const list = Array.isArray(data)
    ? data
    : Array.isArray(data.agents)
      ? data.agents
      : Array.isArray(data.agent)
        ? data.agent
        : [];
  const out: OpencodeCatalogOption[] = [];
  for (const agent of list as Record<string, any>[]) {
    if (!agent || typeof agent !== 'object') continue;
    const value = stringOf(agent.id ?? agent.name ?? agent.label);
    if (!value) continue;
    const name = stringOf(agent.name ?? agent.label) ?? value;
    const mode = stringOf(agent.mode);
    out.push({ value, label: mode ? `${name} (${mode})` : name });
  }
  return dedupeCatalog(out);
}

function dedupeCatalog(options: OpencodeCatalogOption[]): OpencodeCatalogOption[] {
  const seen = new Set<string>();
  return options.filter((option) => {
    if (seen.has(option.value)) return false;
    seen.add(option.value);
    return true;
  });
}

function promptReceipt(raw: unknown): PromptReceipt {
  const data = unwrapData(raw);
  const info = data.info && typeof data.info === 'object' ? (data.info as Record<string, unknown>) : undefined;
  return {
    messageId: stringOf(data.messageID ?? data.messageId ?? data.id ?? info?.id),
    turnId: stringOf(data.turnID ?? data.turnId),
    raw,
  };
}

interface SnapshotMessage {
  raw: Record<string, any>;
  id: string;
  role: 'user' | 'assistant' | 'idle' | 'other';
  created: number;
  order: number;
  finish?: string;
}

function snapshotMessages(
  payload: unknown,
  roleOf: (message: Record<string, any>) => SnapshotMessage['role'],
  idOf: (message: Record<string, any>) => string | undefined,
  createdOf: (message: Record<string, any>) => number,
): SnapshotMessage[] | undefined {
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as { data?: unknown })?.data)
      ? ((payload as { data: unknown[] }).data)
      : Array.isArray((payload as { messages?: unknown })?.messages)
        ? ((payload as { messages: unknown[] }).messages)
        : undefined;
  if (!list) return undefined;
  return (list as Record<string, any>[])
    .map((raw, index) => ({
      raw,
      id: idOf(raw) ?? `legacy-message-${index}`,
      role: roleOf(raw),
      created: createdOf(raw),
      order: index,
    }))
    .sort((a, b) => a.created - b.created || a.order - b.order)
    .map((message, index) => ({ ...message, order: index }));
}

function currentSnapshotMessages(
  messages: SnapshotMessage[],
  startedAt: number,
  anchor?: OpencodeSnapshotAnchor,
): SnapshotMessage[] {
  if (!anchor) {
    const recent = messages.filter((message) => message.created >= startedAt - 2000);
    const lastUser = [...recent].reverse().find((message) => message.role === 'user');
    return lastUser ? recent.filter((message) => message.order > lastUser.order) : recent;
  }
  const baseline = new Set(anchor.baselineMessageIds);
  const userIndex = anchor.userMessageId
    ? messages.findIndex((message) => message.id === anchor.userMessageId)
    : anchor.userMessageOrder;
  if (userIndex !== undefined && userIndex >= 0) {
    return messages.filter((message) => message.order > userIndex);
  }
  return messages.filter((message) => !baseline.has(message.id));
}

function v2Finish(message: Record<string, any>): string | undefined {
  return stringOf(message.finish ?? message.info?.finish ?? message.state);
}

function textFromParts(message: Record<string, any>, kind: 'text' | 'reasoning'): string {
  const parts = Array.isArray(message.content) ? message.content : Array.isArray(message.parts) ? message.parts : [];
  return parts
    .filter((part: any) => part?.type === kind)
    .map((part: any) => String(part.text ?? ''))
    .join('');
}

function parseV2Snapshot(
  payload: unknown,
  startedAt: number,
  anchor?: OpencodeSnapshotAnchor,
): OpencodeSessionSnapshot {
  const messages = snapshotMessages(
    payload,
    (message) => {
      const role = message.type ?? message.info?.role;
      if (role === 'user' || role === 'assistant' || role === 'idle') {
        return role;
      }
      return 'other';
    },
    (message) => stringOf(message.id ?? message.messageID ?? message.info?.id),
    (message) => Number(message?.time?.created ?? message?.createdAt ?? message?.info?.time?.created ?? 0),
  );
  if (!messages) return { state: 'unknown' };
  if (anchor && !anchor.userMessageId && anchor.baselineMessageIds.length === 0) {
    return {
      state: 'running',
      reason: 'missing-anchor',
      messageIds: messages.map((message) => message.id),
      anchor,
    };
  }
  const current = currentSnapshotMessages(messages, startedAt, anchor);
  const error = current.find(
    (message) =>
      (message.role === 'assistant' && v2Finish(message.raw) === 'error') ||
      (message.role === 'idle' && (message.raw.outcome === 'failed' || message.raw.finish === 'error')),
  );
  if (error) {
    return {
      state: 'error',
      error: stringOf(error.raw?.error?.message ?? error.raw?.error ?? error.raw?.message) ?? 'opencode execution failed',
      reason: 'current-turn-error',
    };
  }
  const idle = current.find((message) => message.role === 'idle');
  if (!idle) {
    return anchor
      ? { state: 'running', messageIds: messages.map((message) => message.id), anchor }
      : { state: 'running' };
  }
  const assistants = current.filter((message) => message.role === 'assistant');
  const stopped = [...assistants].reverse().find((message) => v2Finish(message.raw) === 'stop');
  const final = stopped ?? assistants[assistants.length - 1];
  if (anchor && !stopped) {
    if (assistants.length === 0) {
      return {
        state: 'idle',
        text: '',
        reason: 'idle',
        messageIds: messages.map((message) => message.id),
        anchor,
      };
    }
    // A tool-step completion is not a whole-turn completion. Wait for an
    // explicit stop message or a later snapshot. Legacy callers without an
    // anchor keep the historical fallback for compatibility.
    return {
      state: 'running',
      reason: 'tool-step',
      messageIds: messages.map((message) => message.id),
      anchor,
    };
  }
  const text = final ? textFromParts(final.raw, 'text') : '';
  const reasoning = assistants.map((message) => textFromParts(message.raw, 'reasoning')).filter(Boolean).join('');
  const result: OpencodeSessionSnapshot = {
    state: 'idle',
    text: text.trim(),
    reasoning: reasoning || undefined,
    reason: anchor && stopped ? 'idle-stop' : 'idle',
  };
  if (anchor) {
    result.finalMessageId = final?.id;
    result.messageIds = messages.map((message) => message.id);
    result.anchor = anchor;
  }
  return result;
}

function parseV1Snapshot(
  payload: unknown,
  startedAt: number,
  anchor?: OpencodeSnapshotAnchor,
): OpencodeSessionSnapshot {
  const messages = snapshotMessages(
    payload,
    (message) => {
      const role = message?.info?.role ?? message?.role;
      if (role === 'user' || role === 'assistant') return role;
      return 'other';
    },
    (message) => stringOf(message?.info?.id ?? message?.id ?? message?.messageID),
    (message) => Number(message?.info?.time?.created ?? message?.time?.created ?? message?.createdAt ?? 0),
  );
  if (!messages) return { state: 'unknown' };
  if (anchor && !anchor.userMessageId && anchor.baselineMessageIds.length === 0) {
    return {
      state: 'running',
      reason: 'missing-anchor',
      messageIds: messages.map((message) => message.id),
      anchor,
    };
  }
  const current = currentSnapshotMessages(messages, startedAt, anchor);
  const error = current.find((message) => message.raw?.error);
  if (error) {
    return {
      state: 'error',
      error: stringOf(error.raw.error?.message ?? error.raw.error) ?? 'opencode execution failed',
      reason: 'current-turn-error',
    };
  }
  const assistants = current.filter((message) => message.role === 'assistant');
  const completed = [...assistants].reverse().find((message) => {
    const finish = message.raw?.info?.finish ?? message.raw?.finish;
    return finish === 'stop' || Boolean(message.raw?.info?.time?.completed || message.raw?.time?.completed);
  });
  if (!completed) {
    return {
      state: assistants.length > 0 ? 'running' : 'unknown',
      ...(anchor
        ? { reason: 'missing-anchor' as const, messageIds: messages.map((message) => message.id), anchor }
        : {}),
    };
  }
  const result: OpencodeSessionSnapshot = {
    state: 'idle',
    text: textFromV1Message(completed.raw).trim(),
    reason: anchor ? 'idle-stop' : 'legacy-completed',
  };
  if (anchor) {
    result.finalMessageId = completed.id;
    result.messageIds = messages.map((message) => message.id);
    result.anchor = anchor;
  }
  return result;
}

function normalizeField(field: Record<string, any>): QuestionField {
  const options = Array.isArray(field.options)
    ? field.options.map((option: any) => {
        if (option && typeof option === 'object') {
          const label = String(option.label ?? option.value ?? '');
          return { label, value: String(option.value ?? label) };
        }
        return { label: String(option ?? ''), value: String(option ?? '') };
      })
    : undefined;
  return {
    key: String(field.key ?? ''),
    type: String(field.type ?? 'text'),
    title: String(field.title ?? field.label ?? field.description ?? field.key ?? '回答'),
    description: typeof field.description === 'string' ? field.description : undefined,
    required: Boolean(field.required),
    options,
  };
}

function buildFormAnswer(
  fields: QuestionField[],
  input: { text?: string; answers?: Record<string, unknown> },
): Record<string, unknown> {
  const answer: Record<string, unknown> = {};
  for (const field of fields) {
    if (!field.key) continue;
    const raw = input.answers?.[field.key] ?? (fields.length === 1 ? input.text : undefined);
    if (raw === undefined || raw === null || raw === '') {
      if (field.required) throw new Error(`form field ${field.key} is required`);
      continue;
    }
    if (field.type === 'multiselect') {
      const values = Array.isArray(raw) ? raw : [raw];
      answer[field.key] = values.map((value) => mapOptionValue(field, value));
    } else if (field.type === 'select') {
      answer[field.key] = mapOptionValue(field, raw);
    } else if (field.type === 'number') {
      const value = Number(raw);
      if (!Number.isFinite(value)) throw new Error(`form field ${field.key} must be a number`);
      answer[field.key] = value;
    } else if (field.type === 'boolean') {
      answer[field.key] = raw === true || raw === 'true' || raw === '1' || raw === 1 || raw === 'yes';
    } else {
      answer[field.key] = raw;
    }
  }
  return answer;
}

function mapOptionValue(field: QuestionField, raw: unknown): unknown {
  const value = String(raw);
  return field.options?.find((option) => option.label === value || option.value === value)?.value ?? value;
}

function textFromV2Message(message: Record<string, any>): string {
  if (Array.isArray(message.content)) {
    return message.content
      .filter((part: any) => part?.type === 'text')
      .map((part: any) => String(part.text ?? ''))
      .join('');
  }
  if (Array.isArray(message.parts)) {
    return message.parts
      .filter((part: any) => part?.type === 'text')
      .map((part: any) => String(part.text ?? ''))
      .join('');
  }
  return stringOf(message.text) ?? '';
}

function textFromV1Message(message: Record<string, any>): string {
  if (Array.isArray(message.parts)) {
    return message.parts
      .filter((part: any) => part?.type === 'text')
      .map((part: any) => String(part.text ?? ''))
      .join('');
  }
  if (Array.isArray(message.content)) {
    return message.content
      .filter((part: any) => part?.type === 'text')
      .map((part: any) => String(part.text ?? ''))
      .join('');
  }
  return stringOf(message.content ?? message.text) ?? '';
}

export function translateV2Event(raw: unknown): OpencodeEvent | undefined {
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

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}
