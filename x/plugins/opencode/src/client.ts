export interface XClientOptions {
  baseUrl: string;
  adminBaseUrl?: string;
  token?: string;
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface XHealth {
  ok: boolean;
  nodeId: string;
  fingerprint: string;
}

export interface XCapability {
  agentId: string;
  instanceId: string;
  tags: string[];
  model?: string;
  maxConcurrency: number;
  status: string;
  source: 'local' | 'peer';
  peerId?: string;
}

export interface XPoolStatus {
  id: string;
  tags: string[];
  healthy: boolean;
  active: number;
  queued: number;
  breaker: string;
  maxConcurrency: number;
}

export interface XCapabilitiesResponse {
  local: XPoolStatus[];
  registry: XCapability[];
  peers: string[];
}

export interface XPeerStatus {
  id: string;
  url: string;
  direction: string;
  active: boolean;
  state: string;
  attempts: number;
  manualDisconnected: boolean;
}

export interface XPeersResponse {
  nodeId: string;
  identity: { publicKey: string; fingerprint: string };
  peers: XPeerStatus[];
}

export interface XSession {
  id: string;
  status: string;
  title?: string;
  tags?: string[];
  peerId?: string;
  remoteSessionId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface XMessage {
  role: string;
  content: string;
  seq: number;
}

export interface XSessionDetail {
  session: XSession;
  messages: XMessage[];
}

export interface XSendResult {
  decision: {
    kind: 'local' | 'peer' | 'user';
    reason: string;
    agentId?: string;
    peerId?: string;
    instanceId?: string;
  };
}

export interface XRunInput {
  text: string;
  target?: string;
  tags?: string[];
  timeoutMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
}

export interface XRunResult {
  sessionId: string;
  status: string;
  text: string;
  decision?: XSendResult['decision'];
}

export class XClientError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = 'XClientError';
  }
}

const TERMINAL = new Set(['done', 'error', 'cancelled', 'waiting']);

export class XClient {
  private readonly baseUrl: string;
  private readonly adminBaseUrl: string;
  private readonly token?: string;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: XClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.adminBaseUrl = (options.adminBaseUrl ?? options.baseUrl).replace(/\/+$/, '');
    this.token = options.token;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  health(): Promise<XHealth> {
    return this.request<XHealth>('GET', '/api/health');
  }

  capabilities(): Promise<XCapabilitiesResponse> {
    return this.request<XCapabilitiesResponse>('GET', '/api/capabilities');
  }

  peers(): Promise<XPeersResponse> {
    return this.request<XPeersResponse>('GET', '/api/admin/peers', undefined, this.adminBaseUrl);
  }

  listSessions(): Promise<{ sessions: XSession[] }> {
    return this.request('GET', '/api/sessions');
  }

  createSession(input: { title?: string; tags?: string[] } = {}): Promise<{ session: XSession }> {
    return this.request('POST', '/api/sessions', input);
  }

  send(sessionId: string, input: { text: string; target?: string; tags?: string[] }): Promise<XSendResult> {
    return this.request('POST', `/api/sessions/${encodeURIComponent(sessionId)}/messages`, input);
  }

  getSession(sessionId: string): Promise<XSessionDetail> {
    return this.request('GET', `/api/sessions/${encodeURIComponent(sessionId)}`);
  }

  cancel(sessionId: string): Promise<unknown> {
    return this.request('POST', `/api/sessions/${encodeURIComponent(sessionId)}/cancel`, {});
  }

  approve(
    sessionId: string,
    permissionId: string,
    response: 'once' | 'always' | 'reject',
  ): Promise<unknown> {
    return this.request('POST', `/api/sessions/${encodeURIComponent(sessionId)}/approve`, {
      permissionId,
      response,
    });
  }

  answer(sessionId: string, questionId: string, text: string): Promise<unknown> {
    return this.request('POST', `/api/sessions/${encodeURIComponent(sessionId)}/answer`, {
      questionId,
      text,
    });
  }

  async runTask(input: XRunInput): Promise<XRunResult> {
    const created = await this.createSession({ title: input.text.slice(0, 80), tags: input.tags });
    const sessionId = created.session.id;
    const sent = await this.send(sessionId, input);
    const timeoutMs = input.timeoutMs ?? 10 * 60 * 1000;
    const pollMs = Math.max(200, input.pollMs ?? 1000);
    const deadline = Date.now() + timeoutMs;

    for (;;) {
      if (input.signal?.aborted) {
        throw new XClientError('X task aborted while waiting for the result');
      }
      const detail = await this.getSession(sessionId);
      const status = detail.session.status;
      if (TERMINAL.has(status)) {
        return {
          sessionId,
          status,
          text: lastAssistantText(detail.messages),
          decision: sent.decision,
        };
      }
      if (Date.now() > deadline) {
        throw new XClientError(
          `X task ${sessionId} timed out after ${timeoutMs}ms (status=${status}); use x_result to poll or x_cancel to stop`,
        );
      }
      await sleep(pollMs, input.signal);
    }
  }

  private async request<T>(method: string, path: string, body?: unknown, baseUrl = this.baseUrl): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    try {
      const response = await this.fetchImpl(`${baseUrl}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await response.text();
      const parsed = text ? safeJson(text) : undefined;
      if (!response.ok) {
        const message =
          parsed && typeof parsed === 'object' && 'error' in parsed
            ? String((parsed as { error: unknown }).error)
            : `HTTP ${response.status}`;
        throw new XClientError(`X request ${method} ${path} failed: ${message}`, response.status, parsed);
      }
      return (parsed ?? {}) as T;
    } catch (error) {
      if (error instanceof XClientError) {
        throw error;
      }
      throw new XClientError(`X request ${method} ${path} failed: ${(error as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }
}

export function lastAssistantText(messages: XMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'assistant') {
      return messages[i].content;
    }
  }
  return '';
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new XClientError('X task aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new XClientError('X task aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
