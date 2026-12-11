import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { extname, join, normalize } from 'node:path';
import WebSocket, { WebSocketServer } from 'ws';
import { resolveTransport, type PeerConfig, type PeerPolicy, type XConfig } from '../config/config';
import { createLogger, errorFields, type Logger } from '../logger';
import type { AgentPool } from '../pool/pool';
import { OpencodeClient } from '../pool/opencodeClient';
import type { CapabilityRegistry } from '../decision/registry';
import type { SessionManager, SessionEvent } from '../session/sessionManager';
import type { PeerManager } from '../connection/peerManager';
import type { PeerConfigStore } from '../config/peerConfigStore';
import type { ProfileConfigStore } from '../config/profileConfigStore';
import { BUILTIN_DECISION_INSTANCE_ID, isBuiltinDecisionProfile, saveAdminTotpEnabled, saveAdminTotpSecret, type AgentProfileConfig } from '../config/config';
import { fingerprintOfPublicKey } from '../connection/crypto';
import QRCode from 'qrcode';
import { generateTotpSecret, totpUri, verifyTotp } from './totp';
import type { Store } from '../store/dao';
import type { GoalManager } from '../goal/goalManager';
import type { GoalConfigStore } from '../goal/goalConfig';
import { parseGoalConfig, resolveThreshold, STRICTNESS_LEVELS, strictnessRubric } from '../goal/goalConfig';
import type { GoalEvent, GoalStatus } from '../goal/goalTypes';
import {
  DEFAULT_JUDGE_TEMPLATE,
  JUDGE_TEMPLATE_PLACEHOLDERS,
  REQUIRED_JUDGE_TEMPLATE_PLACEHOLDERS,
  validateJudgeTemplate,
} from '../goal/judgeTemplate';
import { generateJudgeTemplate } from '../goal/judgeTemplateAgent';
import { DEFAULT_INSPECTOR_TEMPLATE } from '../goal/inspectionPrompts';
import { generateInspectorFocus, generateInspectorTemplate } from '../goal/inspectorTemplateAgent';
import {
  BUILTIN_INSPECTOR_ID,
  InspectorConfigStore,
  parseInspector,
  validateInspectionConfig,
  validateInspectorTemplate,
} from '../goal/inspectorConfig';
import { WebSessionAdapter } from './webSessionAdapter';
import { TopologyFlowMonitor } from './topologyFlowMonitor';
import type { Binding } from '../executor/types';

export interface AccessServerOptions {
  config: XConfig;
  store: Store;
  pool: AgentPool;
  registry: CapabilityRegistry;
  sessions: SessionManager;
  goals?: GoalManager;
  goalConfigs?: GoalConfigStore;
  inspectors?: InspectorConfigStore;
  peers: PeerManager;
  peerConfigs: PeerConfigStore;
  profileConfigs: ProfileConfigStore;
  webDir: string;
  logger?: Logger;
}

interface WsClientMetrics {
  id: string;
  remoteAddress: string;
  connectedAt: number;
  messagesIn: number;
  messagesOut: number;
  bytesIn: number;
  bytesOut: number;
  lastSeenAt: number;
  lastMessageType?: string;
  awaitingPong?: boolean;
}

function publicBinding(binding: Binding): Record<string, unknown> {
  return {
    id: binding.id,
    sessionId: binding.sessionId,
    provider: binding.executor.provider,
    executor: binding.executor.uri,
    agentId: binding.executor.agentId,
    nodeId: binding.executor.nodeId,
    state: binding.state,
    generation: binding.generation,
    profileId: binding.profileId,
    replayCursor: binding.replayCursor,
    lastError: binding.lastError,
    lastUsedAt: binding.lastUsedAt,
  };
}

function rawSize(raw: unknown): number {
  if (Buffer.isBuffer(raw)) return raw.length;
  if (typeof raw === 'string') return Buffer.byteLength(raw);
  if (ArrayBuffer.isView(raw)) return raw.byteLength;
  return 0;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};


/** 目标接口的错误文案：内部错误码转成用户可读提示。 */
function goalErrorMessage(error: unknown): string {
  const message = (error as Error)?.message ?? 'goal request failed';
  if (message === 'GOAL_SESSION_BUSY') return '当前会话有进行中的轮次，请等待结束再发起目标';
  if (message.startsWith('GOAL_ACTIVE')) return '当前会话已有进行中的目标，请先取消或等待完成';
  if (message === 'GOAL_DISABLED') return '目标功能未启用，请先在管理端开启';
  if (message === 'GOAL_FINISHED') return '目标已结束，无法继续补充';
  if (message === 'GOAL_EMPTY') return '目标内容不能为空';
  if (message === 'GOAL_SESSION_REQUIRED') return '缺少会话 ID';
  if (message === 'GOAL_SESSION_NOT_FOUND') return '会话不存在';
  if (message === 'GOAL_CHANNEL_UNSUPPORTED') return '该会话类型不支持目标功能';
  if (message.startsWith('GOAL_JUDGE_UNAVAILABLE')) return `评审 Agent 不可用：${message.split(':')[1] ?? ''}`;
  if (message.startsWith('GOAL_CONCURRENCY_LIMIT')) return '已达到目标并发上限，请稍后再试';
  if (message.startsWith('GOAL_NOT_RESUMABLE')) return '当前目标状态不支持继续';
  if (message === 'GOAL_NOT_FOUND') return '目标不存在';
  if (message === 'GOAL_NOT_SUBGOALS') return '该目标未启用子目标模式';
  if (message.startsWith('GOAL_NOT_CLARIFYING')) return '当前目标不在子目标确认阶段';
  if (message === 'SUBGOAL_NOT_FOUND') return '子目标不存在';
  if (message.startsWith('SUBGOAL_NOT_DRAFT')) return '该子目标已确认或已执行，不能重复确认';
  if (message === 'GOAL_RUN_ACTIVE') return '目标正在执行，请等待当前轮结束';
  if (message === 'GOAL_SKIP_DISABLED') return '当前配置不允许跳过子目标';
  if (message.startsWith('SUBGOAL_NOT_SKIPPABLE')) return '当前子目标不可跳过';
  if (message.startsWith('SUBGOAL_NOT_EXHAUSTED')) return '当前子目标未耗尽，无需延长';
  if (message.startsWith('GOAL_PLANNER_UNAVAILABLE')) return `拆解 Agent 不可用：${message.split(':')[1] ?? ''}`;
  return message;
}

function goalErrorStatus(error: unknown): number {
  const message = (error as Error)?.message ?? '';
  if (message === 'GOAL_NOT_FOUND' || message === 'GOAL_SESSION_NOT_FOUND' || message === 'SUBGOAL_NOT_FOUND') return 404;
  if (
    message.startsWith('GOAL_ACTIVE')
    || message === 'GOAL_FINISHED'
    || message === 'GOAL_SESSION_BUSY'
    || message === 'GOAL_RUN_ACTIVE'
    || message.startsWith('GOAL_NOT_RESUMABLE')
    || message.startsWith('GOAL_NOT_CLARIFYING')
    || message.startsWith('GOAL_NOT_REPLANNABLE')
    || message.startsWith('SUBGOAL_NOT_DRAFT')
    || message.startsWith('SUBGOAL_NOT_SKIPPABLE')
    || message.startsWith('SUBGOAL_NOT_EXHAUSTED')
  ) return 409;
  if (message === 'GOAL_DISABLED' || message === 'GOAL_STOPPED' || message === 'GOAL_SKIP_DISABLED') return 403;
  return 400;
}

export class AccessServer {
  private readonly log: Logger;
  private server?: Server;
  private adminServer?: Server;
  private wsServer?: WebSocketServer;
  private peerWsServer?: WebSocketServer;
  private readonly clients = new Map<WebSocket, WsClientMetrics>();
  private readonly adminSessions = new Map<string, number>();
  private readonly webSessions = new Map<string, number>();
  private readonly webSessionAdapter: WebSessionAdapter;
  private readonly topologyFlow: TopologyFlowMonitor;
  private readonly eventLoopDelay = monitorEventLoopDelay({ resolution: 20 });
  private lastCpuUsage = process.cpuUsage();
  private lastCpuAt = Date.now();
  private wsTotalConnections = 0;
  private wsMessagesIn = 0;
  private wsMessagesOut = 0;
  private wsBytesIn = 0;
  private wsBytesOut = 0;
  private readonly totpSetups = new Map<string, { secret: string; expiresAt: number }>();
  private wsKeepaliveTimer?: NodeJS.Timeout;
  private unsubscribe?: () => void;
  private unsubscribeGoals?: () => void;

  constructor(private readonly options: AccessServerOptions) {
    this.log = (options.logger ?? createLogger()).child({ component: 'access' });
    this.webSessionAdapter = new WebSessionAdapter(options.sessions, options.goals);
    this.topologyFlow = new TopologyFlowMonitor({ sessions: options.sessions, store: options.store });
    this.eventLoopDelay.enable();
  }

  get port(): number | undefined {
    const address = this.server?.address();
    return typeof address === 'object' && address ? address.port : undefined;
  }

  get adminPort(): number | undefined {
    const address = this.adminServer?.address();
    return typeof address === 'object' && address ? address.port : undefined;
  }

  async start(): Promise<void> {
    const { config } = this.options;
    this.server = createServer((req, res) => {
      void this.handleHttp(req, res, 'web').catch((error) => this.failHttp(res, error));
    });
    this.adminServer = createServer((req, res) => {
      void this.handleHttp(req, res, 'admin').catch((error) => this.failHttp(res, error));
    });
    this.server.on('clientError', (error, socket) => {
      this.log.warn('http client error', { ...errorFields(error), scope: 'web' });
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      else socket.destroy();
    });
    this.adminServer.on('clientError', (error, socket) => {
      this.log.warn('http client error', { ...errorFields(error), scope: 'admin' });
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      else socket.destroy();
    });

    const transport = this.options.config.transport ?? resolveTransport();
    const perMessageDeflate = transport.compression.perMessageDeflate
      ? {
          threshold: transport.compression.threshold,
          zlibDeflateOptions: { level: transport.compression.level },
        }
      : false;
    this.wsServer = new WebSocketServer({ noServer: true, perMessageDeflate });
    this.peerWsServer = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024, perMessageDeflate });

    this.server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/peer') {
        this.peerWsServer?.handleUpgrade(req, socket, head, (ws) => {
          this.options.peers.accept(ws, req);
        });
        return;
      }
      if (url.pathname === '/ws') {
        if (!this.authorized(req, url)) {
          this.log.warn('websocket auth rejected', { path: url.pathname, remoteAddress: req.socket.remoteAddress });
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        this.wsServer?.handleUpgrade(req, socket, head, (ws) => this.onWebClient(ws, req));
        return;
      }
      this.log.debug('websocket upgrade rejected: unknown path', { path: url.pathname });
      socket.destroy();
    });

    this.unsubscribe = this.options.sessions.subscribe((event) => this.broadcast(event));
    this.unsubscribeGoals = this.options.goals?.subscribe((event) => this.broadcastGoal(event));
    this.wsKeepaliveTimer = setInterval(() => {
      for (const [ws, metrics] of [...this.clients.entries()]) {
        if (metrics.awaitingPong) {
          try { ws.terminate(); } catch { /* ignore */ }
          this.clients.delete(ws);
          continue;
        }
        metrics.awaitingPong = true;
        try { ws.ping(); } catch { /* closed */ }
      }
    }, 25000);
    this.wsKeepaliveTimer.unref?.();

    await Promise.all([
      listen(this.server, config.port, config.host),
      listen(this.adminServer, config.adminPort, config.host),
    ]);
    this.log.info('access server listening', { host: config.host, port: config.port });
    this.log.info('admin server listening', { host: config.host, port: config.adminPort });
  }

  async stop(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribeGoals?.();
    this.topologyFlow.dispose();
    if (this.wsKeepaliveTimer) {
      clearInterval(this.wsKeepaliveTimer);
      this.wsKeepaliveTimer = undefined;
    }
    this.eventLoopDelay.disable();
    for (const client of this.clients.keys()) {
      try {
        client.close();
      } catch {
        // ignore
      }
    }
    this.clients.clear();
    this.wsServer?.close();
    this.peerWsServer?.close();
    for (const server of [this.server, this.adminServer]) {
      if (server) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  }

  private failHttp(res: ServerResponse, error: unknown): void {
    this.log.error('http handler failed', errorFields(error));
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json' });
    }
    res.end(JSON.stringify({ error: 'internal error' }));
  }

  private onWebClient(ws: WebSocket, req: IncomingMessage): void {
    this.wsTotalConnections += 1;
    this.clients.set(ws, {
      id: randomBytes(6).toString('hex'),
      remoteAddress: req.socket.remoteAddress ?? '',
      connectedAt: Date.now(),
      messagesIn: 0,
      messagesOut: 0,
      bytesIn: 0,
      bytesOut: 0,
      lastSeenAt: Date.now(),
      awaitingPong: false,
    });
    ws.on('pong', () => {
      const metrics = this.clients.get(ws);
      if (metrics) metrics.awaitingPong = false;
    });
    ws.on('error', (error) => {
      const metrics = this.clients.get(ws);
      this.log.warn('websocket client error', {
        ...errorFields(error),
        clientId: metrics?.id,
        remoteAddress: metrics?.remoteAddress,
        readyState: ws.readyState,
      });
    });
    ws.on('close', (code, reason) => {
      const metrics = this.clients.get(ws);
      this.log.debug('websocket client closed', {
        clientId: metrics?.id,
        remoteAddress: metrics?.remoteAddress,
        code,
        reason: reason?.toString() || undefined,
      });
      this.clients.delete(ws);
    });
    let messageChain = Promise.resolve();
    ws.on('message', (raw) => {
      const metrics = this.clients.get(ws);
      if (metrics) {
        metrics.messagesIn += 1;
        metrics.bytesIn += rawSize(raw);
        metrics.lastSeenAt = Date.now();
        this.wsMessagesIn += 1;
        this.wsBytesIn += rawSize(raw);
      }
      messageChain = messageChain
        .then(() => this.handleWebMessage(ws, raw as Buffer))
        .catch((error) => {
          this.log.error('websocket message handler failed', errorFields(error));
          this.send(ws, { type: 'error', error: (error as Error).message });
        });
    });
    this.send(ws, {
      type: 'hello',
      nodeId: this.options.config.nodeId,
      capabilities: this.options.registry.snapshot(),
      peers: this.options.peers.getActivePeerIds(),
    });
    this.send(ws, {
      type: 'interaction.snapshot',
      interactions: this.options.sessions.getPendingInteractions(),
    });
  }

  private async handleWebMessage(ws: WebSocket, raw: Buffer): Promise<void> {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
    } catch {
      this.send(ws, { type: 'error', error: 'invalid json' });
      return;
    }
    const metrics = this.clients.get(ws);
    if (metrics) {
      metrics.lastMessageType = String(message.type ?? 'unknown');
      metrics.lastSeenAt = Date.now();
    }
    const result = await this.webSessionAdapter.handle(message);
    for (const reply of result.replies) this.send(ws, reply);
  }

  private broadcastGoal(event: GoalEvent): void {
    for (const client of this.clients.keys()) {
      this.send(client, event);
    }
  }

  private broadcast(event: SessionEvent): void {
    for (const client of this.clients.keys()) {
      this.send(client, event);
    }
  }

  private send(ws: WebSocket, data: unknown): void {
    if (ws.readyState !== 1) return;
    const payload = JSON.stringify(data);
    ws.send(payload);
    const metrics = this.clients.get(ws);
    if (metrics) {
      metrics.messagesOut += 1;
      metrics.bytesOut += Buffer.byteLength(payload);
      metrics.lastSeenAt = Date.now();
      this.wsMessagesOut += 1;
      this.wsBytesOut += Buffer.byteLength(payload);
    }
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse, scope: 'web' | 'admin'): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;

    if (scope === 'web' && path === '/index.html') {
      res.writeHead(302, { location: '/chat.html', 'cache-control': 'no-store' });
      res.end();
      return;
    }
    if (path === '/api/health') {
      return this.json(res, 200, {
        ok: true,
        nodeId: this.options.config.nodeId,
        fingerprint: this.options.config.identity.fingerprint,
        scope,
      });
    }

    if (scope === 'admin' && path === '/api/admin/auth/config' && req.method === 'GET') {
      return this.json(res, 200, {
        totpRequired: this.totpEnabled(),
        totpManagedByEnv: Boolean(process.env.X_ADMIN_TOTP_SECRET),
        totpConfigured: Boolean(this.options.config.adminTotpSecret),
      });
    }
    if (scope === 'admin' && path === '/api/admin/auth' && req.method === 'POST') {
      return this.handleAdminAuth(req, res);
    }
    if (scope === 'web' && path === '/api/auth/config' && req.method === 'GET') {
      return this.json(res, 200, {
        totpRequired: this.totpEnabled(),
        authTokenRequired: Boolean(this.options.config.authToken),
      });
    }
    if (scope === 'web' && path === '/api/auth/web' && req.method === 'POST') {
      return this.handleWebAuth(req, res);
    }

    if (scope === 'admin' && path === '/metrics' && req.method === 'GET') {
      if (!this.authorizedAdmin(req)) {
        return this.text(res, 401, 'unauthorized\n');
      }
      return this.text(res, 200, this.prometheusMetrics());
    }

    if (path.startsWith('/api/')) {
      const allowed = scope === 'admin' ? this.authorizedAdmin(req) : this.authorized(req, url);
      if (!allowed) {
        return this.json(res, 401, { error: 'unauthorized' });
      }
      return this.handleApi(req, res, url, scope);
    }

    return this.serveStatic(req, path, res, scope);
  }

  private async handleApi(req: IncomingMessage, res: ServerResponse, url: URL, scope: 'web' | 'admin'): Promise<void> {
    if (scope === 'web' && url.pathname === '/api/auth/session' && req.method === 'GET') {
      const header = req.headers.authorization;
      const token = header?.startsWith('Bearer ')
        ? header.slice(7)
        : typeof req.headers['x-x-token'] === 'string'
          ? req.headers['x-x-token']
          : url.searchParams.get('token') ?? '';
      this.cleanupWebSessions();
      return this.json(res, 200, { expiresAt: this.webSessions.get(token) ?? 0 });
    }
    const adminOnly = url.pathname.startsWith('/api/admin/') || url.pathname === '/api/metrics';
    if (scope === 'web' && adminOnly) {
      return this.json(res, 404, { error: 'not found' });
    }
    if (scope === 'admin' && !adminOnly) {
      return this.json(res, 404, { error: 'not found' });
    }
    const method = req.method ?? 'GET';
    const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]

    try {
      if (method === 'POST' && url.pathname === '/api/admin/auth/totp/begin') {
        if (this.totpEnabled()) {
          return this.json(res, 409, {
            error: process.env.X_ADMIN_TOTP_SECRET
              ? 'TOTP is managed by X_ADMIN_TOTP_SECRET; update the environment and restart'
              : 'TOTP is already enabled',
          });
        }
        this.cleanupTotpSetups();
        const setupId = randomBytes(18).toString('base64url');
        const secret = generateTotpSecret();
        const expiresAt = Date.now() + 5 * 60 * 1000;
        const uri = totpUri(secret, this.options.config.nodeId);
        const qrSvg = await QRCode.toString(uri, {
          type: 'svg',
          width: 240,
          margin: 1,
          errorCorrectionLevel: 'M',
        });
        this.totpSetups.set(setupId, { secret, expiresAt });
        return this.json(res, 200, {
          setupId,
          secret,
          uri,
          qrSvg,
          expiresAt,
        });
      }
      if (method === 'POST' && url.pathname === '/api/admin/auth/totp/confirm') {
        const body = await this.readJson(req);
        const setupId = typeof body.setupId === 'string' ? body.setupId : '';
        const code = typeof body.code === 'string' ? body.code : '';
        this.cleanupTotpSetups();
        const setup = this.totpSetups.get(setupId);
        if (!setup) return this.json(res, 404, { error: 'TOTP setup expired or not found' });
        if (setup.expiresAt <= Date.now()) {
          this.totpSetups.delete(setupId);
          return this.json(res, 410, { error: 'TOTP setup expired' });
        }
        if (!verifyTotp(setup.secret, code)) {
          return this.json(res, 401, { error: 'invalid TOTP code' });
        }
        try {
          saveAdminTotpSecret(this.options.config.configDir, setup.secret);
        } catch (error) {
          return this.json(res, 500, { error: (error as Error).message });
        }
        this.options.config.adminTotpSecret = setup.secret;
        this.options.config.adminTotpEnabled = true;
        this.totpSetups.delete(setupId);
        this.adminSessions.clear();
        this.webSessions.clear();
        for (const client of this.clients.keys()) {
          try {
            client.close(4001, '2FA required');
          } catch {
            // client may already be closed
          }
        }
        const adminToken = randomBytes(32).toString('base64url');
        const expiresAt = Date.now() + 8 * 60 * 60 * 1000;
        this.adminSessions.set(adminToken, expiresAt);
        return this.json(res, 200, { ok: true, adminToken, expiresAt });
      }
      if (method === 'POST' && url.pathname === '/api/admin/auth/totp/disable') {
        if (process.env.X_ADMIN_TOTP_SECRET) {
          return this.json(res, 409, { error: 'TOTP is managed by X_ADMIN_TOTP_SECRET; remove the environment variable and restart' });
        }
        if (!this.options.config.adminTotpSecret) {
          return this.json(res, 200, { ok: true, totpRequired: false });
        }
        try {
          saveAdminTotpEnabled(this.options.config.configDir, false);
        } catch (error) {
          return this.json(res, 500, { error: (error as Error).message });
        }
        this.options.config.adminTotpEnabled = false;
        this.totpSetups.clear();
        return this.json(res, 200, { ok: true, totpRequired: false });
      }
      if (method === 'GET' && url.pathname === '/api/interactions') {
        const status = url.searchParams.get('status');
        const active = this.options.sessions.getPendingInteractions();
        const interactions = status ? active.filter((item) => item.status === status) : active;
        return this.json(res, 200, { interactions });
      }
      if (method === 'GET' && url.pathname === '/api/sessions') {
        const channel = url.searchParams.get('channel') as 'web' | 'feishu' | 'peer' | 'api' | null;
        if (channel) {
          return this.json(res, 200, { sessions: this.options.sessions.listSessions(channel) });
        }
        const scope = url.searchParams.get('scope');
        if (scope === 'local' || scope === 'remote') {
          const sessions = this.options.sessions.listSessions(undefined, 500).filter((session) =>
            scope === 'remote' ? session.channel === 'peer' : session.channel !== 'peer',
          );
          return this.json(res, 200, { sessions });
        }
        return this.json(res, 200, { sessions: this.options.sessions.listSessions() });
      }

      // ==================== 目标功能（Goal Loop） ====================
      if (url.pathname === '/api/goal-config' && method === 'GET') {
        const configs = this.options.goalConfigs;
        if (!configs) return this.json(res, 404, { error: 'GOAL_UNAVAILABLE' });
        const config = configs.load();
        return this.json(res, 200, {
          enabled: config.enabled,
          subgoals: {
            enabled: config.subgoals.enabled,
            defaultEnabled: config.subgoals.defaultEnabled,
            maxSubgoals: config.subgoals.maxSubgoals,
          },
          inspection: {
            enabled: config.inspection.enabled,
            defaultMemberIds: config.inspection.defaultMemberIds,
            maxMembers: config.inspection.maxMembers,
          },
        });
      }
      if (url.pathname === '/api/inspectors' && method === 'GET') {
        const store = this.options.inspectors;
        const items = (store?.load() ?? [])
          .filter((item) => item.enabled)
          .map(({ id, name, domain, description }) => ({ id, name, domain, description }));
        return this.json(res, 200, { items });
      }
      if (url.pathname === '/api/goals' && method === 'POST') {
        if (!this.options.goals) return this.json(res, 404, { error: 'GOAL_UNAVAILABLE' });
        const body = await this.readJson(req);
        try {
          const goal = await this.options.goals.start({
            sessionId: String(body.sessionId ?? ''),
            goal: String(body.goal ?? ''),
            strictness: typeof body.strictness === 'number' ? body.strictness : undefined,
            maxRounds: typeof body.maxRounds === 'number' ? body.maxRounds : undefined,
            decompose: body.decompose === true,
            memberIds: Array.isArray(body.memberIds) ? body.memberIds.map((id: unknown) => String(id)) : undefined,
          });
          return this.json(res, 202, { goal });
        } catch (error) {
          return this.json(res, goalErrorStatus(error), { error: goalErrorMessage(error) });
        }
      }
      if (url.pathname === '/api/goals' && method === 'GET') {
        if (!this.options.goals) return this.json(res, 404, { error: 'GOAL_UNAVAILABLE' });
        const statusRaw = url.searchParams.get('status');
        const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') ?? 50) || 50));
        const goals = this.options.goals.list({
          sessionId: url.searchParams.get('sessionId') ?? undefined,
          status: statusRaw ? (statusRaw as GoalStatus) : undefined,
          activeOnly: url.searchParams.get('active') === '1',
          limit,
        });
        return this.json(res, 200, { goals });
      }
      if (parts[0] === 'api' && parts[1] === 'goals' && parts.length >= 3) {
        if (!this.options.goals) return this.json(res, 404, { error: 'GOAL_UNAVAILABLE' });
        const goalId = decodeURIComponent(parts[2]);
        if (method === 'GET' && parts.length === 3) {
          const goal = this.options.goals.getDetail(goalId);
          if (!goal) return this.json(res, 404, { error: 'GOAL_NOT_FOUND' });
          return this.json(res, 200, { goal });
        }
        if (method === 'POST' && parts.length === 4) {
          const action = parts[3];
          try {
            if (action === 'cancel') {
              return this.json(res, 202, { goal: await this.options.goals.cancel(goalId) });
            }
            if (action === 'skip') {
              return this.json(res, 202, { goal: await this.options.goals.skip(goalId) });
            }
            if (action === 'supplement') {
              const body = await this.readJson(req);
              return this.json(res, 202, { goal: this.options.goals.supplement(goalId, String(body.text ?? '')) });
            }
            if (action === 'resume') {
              return this.json(res, 202, { goal: await this.options.goals.resume(goalId) });
            }
            if (action === 'replan') {
              return this.json(res, 202, { goal: await this.options.goals.replan(goalId) });
            }
          } catch (error) {
            return this.json(res, goalErrorStatus(error), { error: goalErrorMessage(error) });
          }
        }
        if (parts.length === 6 && parts[3] === 'subgoals' && method === 'POST') {
          const subgoalId = decodeURIComponent(parts[4]);
          const action = parts[5];
          const body = await this.readJson(req);
          try {
            if (action === 'confirm') {
              return this.json(res, 202, {
                goal: await this.options.goals.confirmSubgoal({
                  goalId,
                  subgoalId,
                  answers: body.answers && typeof body.answers === 'object' ? body.answers as Record<string, string> : undefined,
                  notes: typeof body.notes === 'string' ? body.notes : undefined,
                  title: typeof body.title === 'string' ? body.title : undefined,
                  description: typeof body.description === 'string' ? body.description : undefined,
                  acceptance: Array.isArray(body.acceptance) ? body.acceptance.map(String) : undefined,
                }),
              });
            }
            if (action === 'skip') {
              return this.json(res, 202, { goal: this.options.goals.skipSubgoal(goalId, subgoalId) });
            }
            if (action === 'extend') {
              return this.json(res, 202, {
                goal: this.options.goals.extendSubgoal(goalId, subgoalId, Number(body.extraRounds ?? 1)),
              });
            }
          } catch (error) {
            return this.json(res, goalErrorStatus(error), { error: goalErrorMessage(error) });
          }
        }
        return this.json(res, 404, { error: 'not found' });
      }

      if (parts[0] === 'api' && parts[1] === 'sessions' && parts[3] === 'bindings') {
        const sessionId = decodeURIComponent(parts[2]);
        if (!this.options.store.sessions.get(sessionId)) {
          return this.json(res, 404, { error: 'session not found' });
        }
        if (method === 'GET' && parts.length === 4) {
          const bindings = this.options.sessions.listBindings(sessionId).map(publicBinding);
          const active = bindings.find((binding) => binding.state === 'active' || binding.state === 'idle');
          return this.json(res, 200, { bindings, activeBindingId: active?.id });
        }
        if (method === 'POST' && parts.length === 6) {
          const bindingId = decodeURIComponent(parts[4]);
          const action = parts[5];
          try {
            if (action === 'activate') {
              const binding = await this.options.sessions.activateBinding(bindingId);
              if (!binding) return this.json(res, 404, { error: 'BINDING_NOT_FOUND' });
              return this.json(res, 200, { binding: publicBinding(binding) });
            }
            if (action === 'release') {
              await this.options.sessions.releaseBinding(bindingId);
              return this.json(res, 200, { ok: true });
            }
          } catch (error) {
            return this.json(res, 400, { error: (error as Error).message });
          }
        }
        return this.json(res, 404, { error: 'not found' });
      }
      if (method === 'PATCH' && parts.length === 3 && parts[1] === 'sessions') {
        const sessionId = decodeURIComponent(parts[2]);
        const body = await this.readJson(req);
        try {
          if (typeof body.target === 'string') {
            const session = this.options.sessions.setSessionTarget(sessionId, body.target);
            return this.json(res, 200, { session });
          }
          const session = this.options.sessions.renameSession(sessionId, String(body.title ?? ''));
          return this.json(res, 200, { session });
        } catch (error) {
          const message = (error as Error).message;
          const status = message.startsWith('TARGET_LOCKED') ? 409 : message === 'TARGET_UNAVAILABLE' ? 400 : 400;
          return this.json(res, status, { error: message });
        }
      }
      if (method === 'POST' && url.pathname === '/api/sessions') {
        const body = await this.readJson(req);
        const result = await this.webSessionAdapter.execute({
          type: 'session.create',
          title: typeof body.title === 'string' ? body.title : undefined,
          tags: Array.isArray(body.tags) ? (body.tags as string[]) : undefined,
          channel:
            body.channel === 'web' || body.channel === 'feishu' || body.channel === 'peer' || body.channel === 'api'
              ? body.channel
              : 'web',
          externalRef: typeof body.externalRef === 'string' ? body.externalRef : undefined,
          profileId: typeof body.profileId === 'string' ? body.profileId : undefined,
        });
        return this.json(res, 201, { session: result.data });
      }
      if (method === 'GET' && url.pathname === '/api/capabilities') {
        return this.json(res, 200, {
          local: this.options.pool.status(),
          registry: this.options.registry.snapshot(),
          peers: this.options.peers.getActivePeerIds(),
        });
      }
      if (method === 'GET' && url.pathname === '/api/peers') {
        const descriptors = this.options.peers.getPeerIds().map((peerId) => {
          const live = this.options.peers.getDescriptor(peerId);
          const cached = this.options.store.descriptors.get(peerId);
          return {
            peerId,
            ready: this.options.peers.isReady(peerId),
            descriptor: live ?? (cached ? (JSON.parse(cached.descriptor) as unknown) : undefined),
          };
        });
        return this.json(res, 200, {
          active: this.options.peers.getActivePeerIds(),
          configured: this.options.peers.getPeerIds(),
          capabilities: this.options.registry.snapshot().filter((e) => e.source === 'peer'),
          descriptors,
        });
      }
      if (url.pathname === '/api/admin/topology' && method === 'GET') {
        const peers = this.options.peers.listPeers().map((peer) => {
          const live = this.options.peers.getDescriptor(peer.id);
          const cached = this.options.store.descriptors.get(peer.id);
          const descriptor = live ?? (cached ? (JSON.parse(cached.descriptor) as unknown) : undefined);
          return {
            id: peer.id,
            url: peer.url,
            direction: peer.direction,
            enabled: peer.enabled,
            active: peer.active,
            ready: this.options.peers.isReady(peer.id),
            state: peer.state,
            attempts: peer.attempts,
            manualDisconnected: peer.manualDisconnected,
            descriptor,
            agents: this.options.registry.entriesForPeer(peer.id),
          };
        });
        const localAgents = this.options.pool.listProfiles();
        const instances = new Map<string, {
          instanceId: string;
          baseUrl: string;
          healthy?: boolean;
          active: number;
          queued: number;
          profiles: typeof localAgents;
        }>();
        for (const profile of localAgents) {
          const current = instances.get(profile.instanceId) ?? {
            instanceId: profile.instanceId,
            baseUrl: profile.baseUrl,
            healthy: undefined,
            active: 0,
            queued: 0,
            profiles: [],
          };
          current.profiles.push(profile);
          current.active += profile.active ?? 0;
          current.queued += profile.queued ?? 0;
          if (profile.healthy !== undefined) {
            current.healthy = current.healthy === false ? false : profile.healthy;
          }
          instances.set(profile.instanceId, current);
        }
        return this.json(res, 200, {
          node: {
            id: this.options.config.nodeId,
            fingerprint: this.options.config.identity.fingerprint,
            webPort: this.port ?? this.options.config.port,
            adminPort: this.adminPort ?? this.options.config.adminPort,
          },
          access: {
            webPort: this.port ?? this.options.config.port,
            adminPort: this.adminPort ?? this.options.config.adminPort,
            websocketClients: this.clients.size,
          },
          pool: {
            profiles: localAgents.length,
            enabled: localAgents.filter((profile) => profile.enabled !== false).length,
            healthy: localAgents.filter((profile) => profile.healthy === true).length,
            active: localAgents.reduce((sum, profile) => sum + (profile.active ?? 0), 0),
            queued: localAgents.reduce((sum, profile) => sum + (profile.queued ?? 0), 0),
          },
          localAgents,
          localInstances: [...instances.values()],
          endpoints: this.options.pool.endpointStatus(),
          eventHub: this.options.pool.eventStats(),
          peers,
        });
      }
      if (url.pathname === '/api/admin/topology/flows' && method === 'GET') {
        const rawSince = url.searchParams.get('since');
        const since = rawSince === null ? undefined : Number(rawSince);
        const rawLimit = url.searchParams.get('limit');
        const limit = rawLimit === null ? 200 : Number(rawLimit);
        return this.json(res, 200, this.topologyFlow.snapshot(
          Number.isFinite(since) ? since : undefined,
          Number.isFinite(limit) ? limit : 200,
        ));
      }
      if (url.pathname === '/api/admin/identity' && method === 'GET') {
        return this.json(res, 200, {
          nodeId: this.options.config.nodeId,
          publicKey: this.options.config.identity.publicKey,
          fingerprint: this.options.config.identity.fingerprint,
        });
      }
      if (url.pathname === '/api/admin/agents/catalog' && method === 'POST') {
        const body = await this.readJson(req);
        const profileId = typeof body.profileId === 'string' ? body.profileId.trim() : '';
        const current = profileId ? this.options.pool.getProfile(profileId) : undefined;
        const baseUrl = (
          typeof body.baseUrl === 'string' && body.baseUrl.trim()
            ? body.baseUrl.trim()
            : current?.baseUrl ?? ''
        ).replace(/\/+$/, '');
        if (!baseUrl) return this.json(res, 400, { error: 'baseUrl is required' });
        try {
          const url = new URL(baseUrl);
          if (url.protocol !== 'http:' && url.protocol !== 'https:') {
            return this.json(res, 400, { error: 'baseUrl must be http(s)' });
          }
        } catch {
          return this.json(res, 400, { error: 'baseUrl must be a valid URL' });
        }
        const client = new OpencodeClient({
          baseUrl,
          token:
            typeof body.token === 'string' && body.token.trim()
              ? body.token.trim()
              : current?.token,
          password:
            typeof body.password === 'string' && body.password.trim()
              ? body.password.trim()
              : current?.password,
          version:
            body.version === 'v1' || body.version === 'v2' || body.version === 'auto'
              ? body.version
              : current?.version,
          logger: this.log,
          requestTimeoutMs: 8000,
        });
        try {
          const catalog = await client.catalog();
          // 模型为空时给出可操作提示（原先静默返回空列表，前端只显示“0 个模型”）
          const warning =
            catalog.models.length > 0
              ? undefined
              : `未从 ${baseUrl} 获取到可用模型：请确认该实例是 opencode v2 且密码/Token 正确（v2 需 Basic 认证），或稍后重试`;
          return this.json(res, 200, warning ? { ...catalog, warning } : catalog);
        } catch (error) {
          return this.json(res, 502, { error: (error as Error).message });
        }
      }

      // ==================== 管理端：目标验收配置 ====================
      if (url.pathname === '/api/admin/goal/config' && method === 'GET') {
        const configs = this.options.goalConfigs;
        if (!configs) return this.json(res, 404, { error: 'GOAL_UNAVAILABLE' });
        const config = configs.load();
        return this.json(res, 200, {
          config,
          effectiveThreshold: resolveThreshold(config),
          strictnessLevels: STRICTNESS_LEVELS.map(({ value, label, threshold }) => ({ value, label, threshold })),
          inspectors: this.options.inspectors?.load() ?? [],
          builtinInspectorId: BUILTIN_INSPECTOR_ID,
          profiles: this.options.pool.listProfiles().map((profile) => ({
            id: profile.id,
            model: profile.model ?? '',
            internal: profile.internal === true,
            enabled: profile.enabled !== false,
          })),
        });
      }
      if (url.pathname === '/api/admin/goal/config' && method === 'POST') {
        const configs = this.options.goalConfigs;
        if (!configs) return this.json(res, 404, { error: 'GOAL_UNAVAILABLE' });
        const body = await this.readJson(req);
        const payload: Record<string, unknown> = body?.config && typeof body.config === 'object'
          ? (body.config as Record<string, unknown>)
          : (body as Record<string, unknown>);
        const current = configs.load();
        const merged = {
          ...current,
          ...payload,
          judge: {
            ...current.judge,
            ...(payload.judge && typeof payload.judge === 'object' ? payload.judge as Record<string, unknown> : {}),
          },
          inspection: {
            ...current.inspection,
            ...(payload.inspection && typeof payload.inspection === 'object'
              ? (payload.inspection as Record<string, unknown>)
              : {}),
            ...(payload.inspection
              && typeof payload.inspection === 'object'
              && typeof (payload.inspection as Record<string, unknown>).lead === 'object'
              ? { lead: { ...current.inspection.lead, ...((payload.inspection as Record<string, unknown>).lead as Record<string, unknown>) } }
              : {}),
          },
        };
        try {
          const candidate = parseGoalConfig(merged);
          if (candidate.judge.profileId && !this.options.pool.hasProfile(candidate.judge.profileId)) {
            return this.json(res, 400, { error: `评审 profile 不存在: ${candidate.judge.profileId}` });
          }
          if (candidate.inspection.lead.profileId && !this.options.pool.hasProfile(candidate.inspection.lead.profileId)) {
            return this.json(res, 400, { error: `检查负责人 profile 不存在: ${candidate.inspection.lead.profileId}` });
          }
          if (this.options.inspectors) {
            const inspectorError = validateInspectionConfig(candidate.inspection, this.options.inspectors.load());
            if (inspectorError) return this.json(res, 400, { error: inspectorError });
          }
          const saved = configs.save(candidate);
          return this.json(res, 200, {
            saved: true,
            config: saved,
            effectiveThreshold: resolveThreshold(saved),
          });
        } catch (error) {
          return this.json(res, 400, { error: (error as Error).message });
        }
      }
      if (url.pathname === '/api/admin/goal/judge-template' && method === 'GET') {
        const configs = this.options.goalConfigs;
        if (!configs) return this.json(res, 404, { error: 'GOAL_UNAVAILABLE' });
        const judge = configs.load().judge;
        const template = (judge.template ?? '').trim();
        return this.json(res, 200, {
          template,
          custom: template.length > 0,
          defaultTemplate: DEFAULT_JUDGE_TEMPLATE,
          placeholders: JUDGE_TEMPLATE_PLACEHOLDERS,
          requiredPlaceholders: REQUIRED_JUDGE_TEMPLATE_PLACEHOLDERS,
        });
      }
      if (url.pathname === '/api/admin/goal/judge-template' && method === 'POST') {
        const configs = this.options.goalConfigs;
        if (!configs) return this.json(res, 404, { error: 'GOAL_UNAVAILABLE' });
        const body = await this.readJson(req);
        const raw = typeof body?.template === 'string' ? body.template : '';
        const validation = validateJudgeTemplate(raw);
        if (!validation.ok) return this.json(res, 400, { error: validation.error, missing: validation.missing });
        const current = configs.load();
        try {
          const saved = configs.save({
            ...current,
            judge: { ...current.judge, template: raw.trim() ? raw : '' },
          });
          return this.json(res, 200, { saved: true, template: saved.judge.template ?? '' });
        } catch (error) {
          return this.json(res, 400, { error: (error as Error).message });
        }
      }
      if (url.pathname === '/api/admin/goal/judge-template/generate' && method === 'POST') {
        const configs = this.options.goalConfigs;
        if (!configs) return this.json(res, 404, { error: 'GOAL_UNAVAILABLE' });
        const body = await this.readJson(req);
        const config = configs.load();
        if (config.judge.profileId && !this.options.pool.hasProfile(config.judge.profileId)) {
          return this.json(res, 400, { error: `评审 profile 不存在: ${config.judge.profileId}` });
        }
        try {
          const generated = await generateJudgeTemplate({
            pool: this.options.pool,
            profileId: config.judge.profileId,
            model: config.judge.model,
            timeoutMs: config.judge.timeoutMs,
            hint: typeof body?.hint === 'string' ? body.hint : '',
            current: typeof body?.current === 'string' ? body.current : (config.judge.template ?? ''),
            strictness: strictnessRubric(config.strictness),
            logger: this.options.logger,
          });
          return this.json(res, 200, { template: generated.template, warnings: generated.warnings });
        } catch (error) {
          return this.json(res, 502, { error: (error as Error).message });
        }
      }
      // ==================== 管理端：检查员目录 ====================
      if (url.pathname === '/api/admin/inspectors' && method === 'GET') {
        const store = this.options.inspectors;
        if (!store) return this.json(res, 404, { error: 'INSPECTION_UNAVAILABLE' });
        return this.json(res, 200, {
          items: store.load(),
          builtinId: BUILTIN_INSPECTOR_ID,
          defaultTemplate: DEFAULT_INSPECTOR_TEMPLATE,
        });
      }
      if (url.pathname === '/api/admin/inspectors' && method === 'POST') {
        const store = this.options.inspectors;
        if (!store) return this.json(res, 404, { error: 'INSPECTION_UNAVAILABLE' });
        const body = await this.readJson(req);
        try {
          const inspector = parseInspector(body?.inspector ?? body);
          if (inspector.id === BUILTIN_INSPECTOR_ID) {
            // 内置项只允许调整绑定模型，其余字段由服务端保持默认。
            const base = store.load().find((item) => item.id === BUILTIN_INSPECTOR_ID);
            if (base) Object.assign(inspector, {
              name: base.name,
              domain: base.domain,
              description: base.description,
              prompt: base.prompt,
              enabled: true,
              builtin: true,
              order: base.order,
            });
          }
          const templateCheck = validateInspectorTemplate(inspector.template ?? '');
          if (!templateCheck.ok) return this.json(res, 400, { error: templateCheck.error, missing: templateCheck.missing });
          if (!this.options.pool.hasProfile(inspector.profileId)) {
            return this.json(res, 400, { error: `Agent 不存在: ${inspector.profileId}` });
          }
          const mode = body?.mode === 'update' ? 'update' : 'create';
          const items = store.upsert(inspector, mode);
          return this.json(res, 200, { saved: true, items });
        } catch (error) {
          return this.json(res, 400, { error: (error as Error).message });
        }
      }
      if (url.pathname === '/api/admin/inspectors/generate-focus' && method === 'POST') {
        const body = await this.readJson(req);
        const name = String(body?.name ?? '').trim();
        const domain = String(body?.domain ?? '').trim();
        if (!name || !domain) {
          return this.json(res, 400, { error: '生成检核要点前请先填写名称与领域' });
        }
        const config = this.options.goalConfigs?.load();
        const profileId = String(body?.profileId ?? '').trim() || config?.judge.profileId || '';
        if (!profileId || !this.options.pool.hasProfile(profileId)) {
          return this.json(res, 400, { error: `Agent 不存在: ${profileId || '(未配置)'}` });
        }
        try {
          const generated = await generateInspectorFocus({
            pool: this.options.pool,
            profileId,
            model: typeof body?.model === 'string' ? body.model : '',
            timeoutMs: Math.min(config?.judge.timeoutMs ?? 120000, 120000),
            inspector: {
              name,
              domain,
              description: typeof body?.description === 'string' ? body.description : '',
            },
            hint: typeof body?.hint === 'string' ? body.hint : '',
            current: typeof body?.current === 'string' ? body.current : '',
            logger: this.options.logger,
          });
          return this.json(res, 200, { focus: generated.focus, warnings: generated.warnings });
        } catch (error) {
          return this.json(res, 502, { error: (error as Error).message });
        }
      }
      if (url.pathname === '/api/admin/inspectors/generate' && method === 'POST') {
        const body = await this.readJson(req);
        const name = String(body?.name ?? '').trim();
        const domain = String(body?.domain ?? '').trim();
        const prompt = String(body?.prompt ?? '').trim();
        if (!name || !domain || !prompt) {
          return this.json(res, 400, { error: '生成模板前请先填写名称、领域与检核要点' });
        }
        const config = this.options.goalConfigs?.load();
        const profileId = String(body?.profileId ?? '').trim() || config?.judge.profileId || '';
        if (!profileId || !this.options.pool.hasProfile(profileId)) {
          return this.json(res, 400, { error: `Agent 不存在: ${profileId || '(未配置)'}` });
        }
        try {
          const generated = await generateInspectorTemplate({
            pool: this.options.pool,
            profileId,
            model: typeof body?.model === 'string' ? body.model : '',
            // 生成模板属于交互操作，兜底 2 分钟，避免沿用 30 分钟的评审超时。
            timeoutMs: Math.min(config?.judge.timeoutMs ?? 120000, 120000),
            inspector: { name, domain, prompt },
            hint: typeof body?.hint === 'string' ? body.hint : '',
            current: typeof body?.current === 'string' ? body.current : '',
            logger: this.options.logger,
          });
          return this.json(res, 200, { template: generated.template, warnings: generated.warnings });
        } catch (error) {
          return this.json(res, 502, { error: (error as Error).message });
        }
      }
      if (parts.length === 4 && parts[0] === 'api' && parts[1] === 'admin' && parts[2] === 'inspectors' && method === 'DELETE') {
        const store = this.options.inspectors;
        if (!store) return this.json(res, 404, { error: 'INSPECTION_UNAVAILABLE' });
        try {
          const items = store.remove(decodeURIComponent(parts[3]));
          return this.json(res, 200, { removed: true, items });
        } catch (error) {
          const message = (error as Error).message;
          return this.json(res, message === 'BUILTIN_INSPECTOR' ? 400 : 404, { error: message });
        }
      }
      if (url.pathname === '/api/admin/goals' && method === 'GET') {
        if (!this.options.goals) return this.json(res, 404, { error: 'GOAL_UNAVAILABLE' });
        const statusRaw = url.searchParams.get('status');
        const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') ?? 50) || 50));
        return this.json(res, 200, {
          goals: this.options.goals.list({
            sessionId: url.searchParams.get('sessionId') ?? undefined,
            status: statusRaw ? (statusRaw as GoalStatus) : undefined,
            activeOnly: url.searchParams.get('active') === '1',
            limit,
          }),
        });
      }
      if (parts.length === 5 && parts[1] === 'admin' && parts[2] === 'goals' && parts[4] === 'cancel' && method === 'POST') {
        if (!this.options.goals) return this.json(res, 404, { error: 'GOAL_UNAVAILABLE' });
        try {
          return this.json(res, 202, { goal: await this.options.goals.cancel(decodeURIComponent(parts[3])) });
        } catch (error) {
          return this.json(res, goalErrorStatus(error), { error: goalErrorMessage(error) });
        }
      }

      if (url.pathname === '/api/admin/agents' && method === 'GET') {
        return this.json(res, 200, { profiles: this.options.pool.listProfiles() });
      }
      if (url.pathname === '/api/admin/agents' && method === 'POST') {
        const parsed = this.parseProfileInput(await this.readJson(req));
        if ('error' in parsed) {
          return this.json(res, 400, { error: parsed.error });
        }
        const profile = this.withBuiltinProfile(parsed.profile);
        const existing = this.options.pool.getProfile(profile.id);
        if (parsed.mode === 'create' && existing) {
          return this.json(res, 409, { error: `agent ${profile.id} already exists; use update mode` });
        }
        if (parsed.mode === 'update' && !existing) {
          return this.json(res, 404, { error: `agent ${profile.id} not found` });
        }
        const instanceConflict = this.options.pool.listProfiles().find(
          (candidate) => candidate.id !== profile.id && candidate.instanceId === profile.instanceId,
        );
        const changesInstance = !existing || existing.instanceId !== profile.instanceId;
        if (instanceConflict && (parsed.mode === 'create' || changesInstance)) {
          return this.json(res, 409, {
            error: `agent instance id ${profile.instanceId} is already used by ${instanceConflict.id}`,
          });
        }
        // 保存前校验模型是否真实存在于该实例，避免保存后在运行期才报 Model unavailable
        const modelError = await this.validateProfileModel(profile);
        if (modelError) {
          return this.json(res, 400, { error: modelError });
        }
        try {
          this.options.pool.upsertProfile(profile);
          this.options.profileConfigs.save(this.options.pool.exportProfiles());
          this.afterPoolChange();
          return this.json(res, 201, {
            profile: this.options.pool.listProfiles().find((item) => item.id === profile.id),
          });
        } catch (error) {
          return this.json(res, 409, { error: (error as Error).message });
        }
      }
      if (parts.length >= 4 && parts[1] === 'admin' && parts[2] === 'agents') {
        const profileId = decodeURIComponent(parts[3]);
        if (method === 'DELETE' && parts.length === 4) {
          try {
            this.options.pool.removeProfile(profileId);
            this.options.profileConfigs.save(this.options.pool.exportProfiles());
            this.afterPoolChange();
            return this.json(res, 200, { removed: true, id: profileId });
          } catch (error) {
            const message = (error as Error).message;
            const status = message.includes('busy') || message.includes('built-in') ? 409 : 404;
            return this.json(res, status, { error: message });
          }
        }
        if (method === 'POST' && parts.length === 5 && parts[4] === 'test') {
          try {
            const ok = await this.options.pool.testProfile(profileId);
            this.afterPoolChange(false);
            return this.json(res, 200, { healthy: ok });
          } catch (error) {
            return this.json(res, 404, { error: (error as Error).message });
          }
        }
        if (method === 'POST' && parts.length === 5 && parts[4] === 'toggle') {
          const body = await this.readJson(req);
          if (typeof body.enabled !== 'boolean') {
            return this.json(res, 400, { error: 'enabled must be boolean' });
          }
          const current = this.options.pool.getProfile(profileId);
          if (!current) {
            return this.json(res, 404, { error: 'profile not found' });
          }
          try {
            this.options.pool.upsertProfile({ ...current, enabled: body.enabled });
            this.options.profileConfigs.save(this.options.pool.exportProfiles());
            this.afterPoolChange();
            return this.json(res, 200, {
              profile: this.options.pool.listProfiles().find((profile) => profile.id === profileId),
            });
          } catch (error) {
            return this.json(res, 409, { error: (error as Error).message });
          }
        }
      }
      if (url.pathname === '/api/admin/peers' && method === 'GET') {
        return this.json(res, 200, {
          nodeId: this.options.config.nodeId,
          identity: {
            publicKey: this.options.config.identity.publicKey,
            fingerprint: this.options.config.identity.fingerprint,
          },
          peers: this.options.peers.listPeers(),
        });
      }
      if (url.pathname === '/api/admin/peers' && method === 'POST') {
        const body = await this.readJson(req);
        const parsed = this.parsePeerInput(body);
        if ('error' in parsed) {
          return this.json(res, 400, { error: parsed.error });
        }
        this.options.peerConfigs.upsert(parsed.peer);
        this.options.peers.addPeer(parsed.peer);
        this.options.store.peers.upsert({
          id: parsed.peer.id,
          baseUrl: parsed.peer.url,
          publicKeyFp: fingerprintOfPublicKey(parsed.peer.publicKey),
          status: 'unknown',
          lastSeen: 0,
        });
        return this.json(res, 201, {
          peer: this.options.peers.getPeerStatus(parsed.peer.id),
          fingerprint: fingerprintOfPublicKey(parsed.peer.publicKey),
        });
      }
      if (parts.length >= 4 && parts[1] === 'admin' && parts[2] === 'peers') {
        const peerId = decodeURIComponent(parts[3]);
        if (method === 'DELETE' && parts.length === 4) {
          this.options.peers.removePeer(peerId);
          this.options.peerConfigs.remove(peerId);
          return this.json(res, 200, { removed: true, id: peerId });
        }
        if (method === 'POST' && parts.length === 5 && parts[4] === 'disconnect') {
          this.options.peers.disconnectPeer(peerId);
          return this.json(res, 200, { peer: this.options.peers.getPeerStatus(peerId) });
        }
        if (method === 'POST' && parts.length === 5 && parts[4] === 'connect') {
          const result = this.options.peers.connectPeer(peerId);
          if (result === 'unknown') {
            return this.json(res, 404, { error: 'peer not found' });
          }
          return this.json(res, 200, { result, peer: this.options.peers.getPeerStatus(peerId) });
        }
      }
      if (method === 'GET' && url.pathname === '/api/admin/resources') {
        return this.json(res, 200, this.resourceSnapshot());
      }
      if (method === 'GET' && url.pathname === '/api/metrics') {
        const memory = process.memoryUsage();
        return this.json(res, 200, {
          uptimeSec: Math.round(process.uptime()),
          memory: { rss: memory.rss, heapUsed: memory.heapUsed },
          sessions: this.options.store.sessions.list(1000).length,
          channels: ['web', 'feishu', 'peer', 'api'].reduce<Record<string, number>>((acc, channel) => {
            acc[channel] = this.options.store.sessions.listByChannel(channel as never, 1000).length;
            return acc;
          }, {}),
          pool: this.options.pool.status(),
          peers: this.options.peers.getActivePeerIds(),
          bindings: this.options.sessions.bindingMetrics(),
        });
      }
      if (method === 'DELETE' && parts.length === 3 && parts[1] === 'sessions') {
        const sessionId = decodeURIComponent(parts[2]);
        const result = await this.webSessionAdapter.execute({ type: 'session.delete', sessionId });
        if (!result.data) return this.json(res, 404, { error: 'session not found' });
        return this.json(res, 200, { deleted: true, id: sessionId });
      }
      if (
        method === 'POST' &&
        parts.length === 6 &&
        parts[1] === 'sessions' &&
        parts[3] === 'interactions' &&
        parts[5] === 'respond'
      ) {
        const sessionId = decodeURIComponent(parts[2]);
        const interactionId = decodeURIComponent(parts[4]);
        const body = await this.readJson(req);
        try {
          const result = await this.webSessionAdapter.execute({
            type: 'interaction.respond',
            sessionId,
            interactionId,
            input: body,
          });
          return this.json(res, 202, { interaction: result.data });
        } catch (error) {
          const message = (error as Error).message;
          const status = message === 'INTERACTION_NOT_FOUND' ? 404 : message === 'INTERACTION_BUSY' ? 409 : 400;
          return this.json(res, status, { error: message });
        }
      }
      if (parts.length >= 4 && parts[1] === 'sessions') {
        const sessionId = decodeURIComponent(parts[2]);
        const action = parts[3];
        if (method === 'GET' && action === 'messages') {
          const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit') ?? 50) || 50));
          const beforeRaw = url.searchParams.get('beforeSeq');
          const beforeSeq = beforeRaw === null ? undefined : Number(beforeRaw);
          if (beforeSeq !== undefined && (!Number.isFinite(beforeSeq) || beforeSeq <= 0)) {
            return this.json(res, 400, { error: 'beforeSeq must be a positive number' });
          }
          return this.json(res, 200, this.options.sessions.getMessagesPage(sessionId, limit, beforeSeq));
        }
        if (method === 'GET' && action === 'agents') {
          return this.json(res, 200, { agents: this.options.sessions.getSessionAgents(sessionId) });
        }
        if (method === 'GET' && action === 'agent-messages') {
          const agentKey = url.searchParams.get('agentKey');
          if (!agentKey) return this.json(res, 400, { error: 'agentKey is required' });
          const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') ?? 100) || 100));
          return this.json(res, 200, {
            messages: this.options.sessions.getAgentMessages(sessionId, agentKey, limit),
          });
        }
        if (method === 'GET' && action === 'events') {
          return this.json(res, 200, {
            events: this.options.sessions.getTurnEvents(sessionId, url.searchParams.get('turnId') ?? undefined),
          });
        }
        if (method === 'POST' && action === 'messages') {
          const body = await this.readJson(req);
          const result = await this.webSessionAdapter.execute({
            type: 'session.send',
            sessionId,
            text: String(body.text ?? ''),
            target: typeof body.target === 'string' ? body.target : undefined,
            tags: Array.isArray(body.tags) ? (body.tags as string[]) : undefined,
            turnId: typeof body.turnId === 'string' ? body.turnId : undefined,
            promptId: typeof body.promptId === 'string' ? body.promptId : undefined,
            mode: body.mode === 'append' ? 'append' : 'queue',
          });
          return this.json(res, 202, { decision: result.data });
        }
        if (method === 'POST' && action === 'reply') {
          const body = await this.readJson(req);
          const result = await this.webSessionAdapter.execute({
            type: 'session.reply',
            sessionId,
            text: String(body.text ?? ''),
          });
          return this.json(res, 202, result.data);
        }
        if (method === 'POST' && action === 'cancel') {
          await this.webSessionAdapter.execute({ type: 'session.cancel', sessionId });
          return this.json(res, 202, { ok: true });
        }
        if (method === 'POST' && action === 'approve') {
          const body = await this.readJson(req);
          await this.webSessionAdapter.execute({
            type: 'interaction.approve',
            sessionId,
            permissionId: String(body.permissionId ?? ''),
            response: (body.response as 'once' | 'always' | 'reject') ?? 'reject',
          });
          return this.json(res, 202, { ok: true });
        }
        if (method === 'POST' && action === 'answer') {
          const body = await this.readJson(req);
          await this.webSessionAdapter.execute({
            type: 'interaction.answer',
            sessionId,
            questionId: String(body.questionId ?? ''),
            text: String(body.text ?? ''),
            answers: body.answers && typeof body.answers === 'object'
              ? (body.answers as Record<string, unknown>)
              : undefined,
          });
          return this.json(res, 202, { ok: true });
        }
      }
      if (method === 'GET' && parts.length === 3 && parts[1] === 'sessions') {
        const session = this.options.sessions.getSession(decodeURIComponent(parts[2]));
        if (!session) {
          return this.json(res, 404, { error: 'session not found' });
        }
        const includeMessages = url.searchParams.get('messages') !== '0';
        return this.json(res, 200, {
          session,
          ...(includeMessages ? { messages: this.options.sessions.getMessages(session.id) } : {}),
          interactions: this.options.sessions.getPendingInteractions(session.id),
          goal: this.options.goals?.getLatestBySession(session.id) ?? null,
        });
      }
      return this.json(res, 404, { error: 'not found' });
    } catch (error) {
      return this.json(res, 400, { error: (error as Error).message });
    }
  }

  private async serveStatic(req: IncomingMessage, path: string, res: ServerResponse, scope: 'web' | 'admin'): Promise<void> {
    const loggedInWeb = scope === 'web' && this.webSessionValid(cookieValue(req, 'x-web-token'));
    const relative = path === '/'
      ? (scope === 'admin' ? 'admin-login.html' : loggedInWeb ? 'chat.html' : 'web-login.html')
      : path.replace(/^\/+/, '');
    if (scope === 'web' && ['admin.html', 'admin.js', 'admin-login.html', 'admin-login.js'].includes(relative)) {
      return this.json(res, 404, { error: 'not found' });
    }
    const safe = normalize(relative).replace(/^(\.\.(\/|\\|$))+/, '');
    const file = join(this.options.webDir, safe);
    if (!file.startsWith(this.options.webDir)) {
      return this.json(res, 403, { error: 'forbidden' });
    }
    try {
      const data = await readFile(file);
      const ext = extname(file);
      const noStore = ext === '.html' || ext === '.js' || ext === '.css';
      res.writeHead(200, {
        'content-type': MIME[ext] ?? 'application/octet-stream',
        'cache-control': noStore ? 'no-store, no-cache, must-revalidate' : 'public, max-age=3600',
      });
      res.end(data);
    } catch {
      this.json(res, 404, { error: 'not found' });
    }
  }

  private withBuiltinProfile(profile: AgentProfileConfig): AgentProfileConfig {
    if (!isBuiltinDecisionProfile(profile.id)) {
      return profile;
    }
    return {
      ...profile,
      id: profile.id,
      instanceId: BUILTIN_DECISION_INSTANCE_ID,
    };
  }

  private afterPoolChange(refreshRegistry = true): void {
    this.options.store.capabilities.replaceSource('local', this.options.pool.localCapabilities());
    if (refreshRegistry) {
      this.options.peers.broadcastCapabilities();
    }
  }

  private async validateProfileModel(profile: AgentProfileConfig): Promise<string | undefined> {
    const model = (profile.model ?? '').trim();
    if (!model) return undefined;
    const client = new OpencodeClient({
      baseUrl: profile.baseUrl,
      token: profile.token,
      password: profile.password,
      version: profile.version,
      logger: this.log,
      requestTimeoutMs: 8000,
    });
    try {
      const catalog = await client.catalog();
      // 实例未返回模型（离线/认证失败/协议不兼容）时不阻断保存，交由运行期健康检查暴露
      if (!catalog.models.length) return undefined;
      if (catalog.models.some((option) => option.value === model)) return undefined;
      const providerId = model.split('/')[0];
      const sameProvider = catalog.models.filter((option) => option.provider === providerId);
      const pool = sameProvider.length ? sameProvider : catalog.models;
      const sample = pool.slice(0, 8).map((option) => option.value).join(', ');
      const suffix = pool.length > 8 ? ' …' : '';
      const hint = sameProvider.length ? '该 provider 可用示例' : '可用示例';
      return `模型 ${model} 在 ${profile.baseUrl} 不可用，请从该实例已有模型中选择（${hint}：${sample}${suffix}）`;
    } catch (error) {
      this.log.warn('model validation skipped', {
        profileId: profile.id,
        baseUrl: profile.baseUrl,
        error: (error as Error).message,
      });
      return undefined;
    }
  }

  private parseProfileInput(body: Record<string, unknown>): { profile: AgentProfileConfig; mode: 'create' | 'update' } | { error: string } {
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim().replace(/\/+$/, '') : '';
    if (!id) return { error: 'id is required' };
    if (!baseUrl) return { error: 'baseUrl is required' };
    if (body.mode !== undefined && body.mode !== 'create' && body.mode !== 'update') {
      return { error: 'mode must be create or update' };
    }
    const mode = body.mode === 'update' ? 'update' : 'create';
    try {
      const url = new URL(baseUrl);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return { error: 'baseUrl must be http(s)' };
      }
    } catch {
      return { error: 'baseUrl must be a valid URL' };
    }
    const provider = typeof body.provider === 'string' && body.provider.trim() ? body.provider.trim() : undefined;
    const providerOptions = body.providerOptions && typeof body.providerOptions === 'object' && !Array.isArray(body.providerOptions)
      ? body.providerOptions as Record<string, unknown>
      : undefined;
    const token = typeof body.token === 'string' && body.token.trim() ? body.token.trim() : undefined;
    const password = typeof body.password === 'string' && body.password.trim() ? body.password.trim() : undefined;
    const version =
      body.version === 'v1' || body.version === 'v2' || body.version === 'auto' ? body.version : undefined;
    const tags = Array.isArray(body.tags)
      ? body.tags.map((tag) => String(tag).trim()).filter(Boolean)
      : typeof body.tags === 'string'
        ? body.tags.split(',').map((tag) => tag.trim()).filter(Boolean)
        : [];
    const maxConcurrency = body.maxConcurrency === undefined ? 1 : Number(body.maxConcurrency);
    if (!Number.isFinite(maxConcurrency) || maxConcurrency < 1) {
      return { error: 'maxConcurrency must be a positive number' };
    }
    const endpointMaxConcurrency = body.endpointMaxConcurrency === undefined
      ? undefined
      : Number(body.endpointMaxConcurrency);
    if (endpointMaxConcurrency !== undefined && (!Number.isFinite(endpointMaxConcurrency) || endpointMaxConcurrency < 1)) {
      return { error: 'endpointMaxConcurrency must be a positive number' };
    }
    return {
      mode,
      profile: {
        id,
        instanceId: typeof body.instanceId === 'string' && body.instanceId.trim() ? body.instanceId.trim() : id,
        provider,
        providerOptions,
        endpointId: typeof body.endpointId === 'string' && body.endpointId.trim() ? body.endpointId.trim() : undefined,
        baseUrl,
        token,
        password,
        version,
        model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined,
        agent: typeof body.agent === 'string' && body.agent.trim() ? body.agent.trim() : undefined,
        workdir: typeof body.workdir === 'string' && body.workdir.trim() ? body.workdir.trim() : undefined,
        tags,
        maxConcurrency: Math.floor(maxConcurrency),
        endpointMaxConcurrency: endpointMaxConcurrency === undefined ? undefined : Math.floor(endpointMaxConcurrency),
        readOnly: body.readOnly === true,
        internal: body.internal === true,
        enabled: body.enabled === undefined ? true : Boolean(body.enabled),
      },
    };
  }

  private parsePeerInput(body: Record<string, unknown>): { peer: PeerConfig } | { error: string } {
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    const url = typeof body.url === 'string' ? body.url.trim() : '';
    const publicKey = typeof body.publicKey === 'string' ? body.publicKey.trim() : '';
    const direction = (typeof body.direction === 'string' ? body.direction : 'both') as PeerConfig['direction'];
    const enabled = body.enabled === undefined ? true : Boolean(body.enabled);
    if (!id || !url || !publicKey) {
      return { error: 'id, url and publicKey are required' };
    }
    if (id === this.options.config.nodeId) {
      return { error: 'peer id must differ from local nodeId' };
    }
    if (!['outbound', 'inbound', 'both'].includes(direction)) {
      return { error: 'direction must be outbound, inbound or both' };
    }
    if (!/^wss?:\/\//i.test(url)) {
      return { error: 'url must start with ws:// or wss://' };
    }
    try {
      fingerprintOfPublicKey(publicKey);
    } catch {
      return { error: 'publicKey must be a valid PEM RSA public key' };
    }
    let policy: PeerPolicy | undefined;
    if (body.policy !== undefined) {
      if (!body.policy || typeof body.policy !== 'object' || Array.isArray(body.policy)) {
        return { error: 'policy must be an object' };
      }
      const raw = body.policy as Record<string, unknown>;
      policy = {};
      if (raw.canServe !== undefined) policy.canServe = Boolean(raw.canServe);
      if (raw.canCall !== undefined) policy.canCall = Boolean(raw.canCall);
      if (raw.requireWss !== undefined) policy.requireWss = Boolean(raw.requireWss);
      if (Array.isArray(raw.allowedTags)) policy.allowedTags = raw.allowedTags.map(String);
      if (Array.isArray(raw.allowedAgentIds)) policy.allowedAgentIds = raw.allowedAgentIds.map(String);
      for (const key of ['maxSessions', 'maxConcurrency', 'sessionTtlMs'] as const) {
        const value = raw[key];
        if (value !== undefined) {
          if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
            return { error: `policy.${key} must be a positive number` };
          }
          policy[key] = Math.floor(value);
        }
      }
    }
    return { peer: { id, url, publicKey, direction, enabled, policy } };
  }

  private async handleWebAuth(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.readJson(req);
    const token = typeof body.token === 'string' ? body.token : '';
    const expected = this.options.config.authToken ?? '';
    if (expected && token !== expected) {
      return this.json(res, 401, { error: 'invalid auth token' });
    }
    const secret = this.options.config.adminTotpSecret;
    if (this.totpEnabled() && secret) {
      const code = typeof body.code === 'string' ? body.code : '';
      if (!verifyTotp(secret, code)) {
        return this.json(res, 401, { error: 'invalid TOTP code' });
      }
    }
    const webToken = randomBytes(32).toString('base64url');
    const expiresAt = Date.now() + 8 * 60 * 60 * 1000;
    this.cleanupWebSessions();
    this.webSessions.set(webToken, expiresAt);
    res.setHeader('set-cookie', `x-web-token=${webToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=28800`);
    return this.json(res, 200, { webToken, expiresAt, totpRequired: this.totpEnabled() });
  }

  private async handleAdminAuth(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.readJson(req);
    const token = typeof body.token === 'string' ? body.token : '';
    const expected = this.options.config.authToken ?? '';
    if (token !== expected) {
      return this.json(res, 401, { error: 'invalid auth token' });
    }
    const secret = this.options.config.adminTotpSecret;
    if (this.totpEnabled() && secret) {
      const code = typeof body.code === 'string' ? body.code : '';
      if (!verifyTotp(secret, code)) {
        return this.json(res, 401, { error: 'invalid TOTP code' });
      }
    }
    const adminToken = randomBytes(32).toString('base64url');
    const expiresAt = Date.now() + 8 * 60 * 60 * 1000;
    this.cleanupAdminSessions();
    this.adminSessions.set(adminToken, expiresAt);
    return this.json(res, 200, { adminToken, expiresAt });
  }

  private totpEnabled(): boolean {
    if (process.env.X_ADMIN_TOTP_SECRET) return true;
    return Boolean(this.options.config.adminTotpSecret) && this.options.config.adminTotpEnabled !== false;
  }

  private authorizedAdmin(req: IncomingMessage): boolean {
    // Before 2FA is enabled, keep accepting the configured authToken for
    // backward compatibility, while also accepting login-issued sessions.
    if (!this.totpEnabled() && this.authorized(req, new URL('http://localhost/'))) {
      return true;
    }
    const header = req.headers.authorization;
    const token = header?.startsWith('Bearer ')
      ? header.slice(7)
      : typeof req.headers['x-x-token'] === 'string'
        ? req.headers['x-x-token']
        : '';
    if (!token) return false;
    this.cleanupAdminSessions();
    const expiresAt = this.adminSessions.get(token);
    if (!expiresAt || expiresAt <= Date.now()) {
      this.adminSessions.delete(token);
      return false;
    }
    return true;
  }

  private resourceSnapshot(): unknown {
    const now = Date.now();
    const usage = process.cpuUsage();
    const elapsedMs = Math.max(1, now - this.lastCpuAt);
    const cpuMs = ((usage.user - this.lastCpuUsage.user) + (usage.system - this.lastCpuUsage.system)) / 1000;
    const cpuPercent = Math.round((cpuMs / elapsedMs) * 1000) / 10;
    this.lastCpuUsage = usage;
    this.lastCpuAt = now;
    const memory = process.memoryUsage();
    const eventLoop = {
      meanMs: Math.round((this.eventLoopDelay.mean / 1e6) * 100) / 100,
      p99Ms: Math.round((this.eventLoopDelay.percentile(99) / 1e6) * 100) / 100,
      maxMs: Math.round((this.eventLoopDelay.max / 1e6) * 100) / 100,
    };
    this.eventLoopDelay.reset();
    const clients = [...this.clients.entries()].map(([ws, metrics]) => ({
      ...metrics,
      readyState: ws.readyState,
      bufferedAmount: ws.bufferedAmount,
    }));
    const sessions = this.options.store.sessions.list(10000);
    const statuses: Record<string, number> = {};
    const channels: Record<string, number> = {};
    for (const session of sessions) {
      statuses[session.status] = (statuses[session.status] ?? 0) + 1;
      channels[session.channel] = (channels[session.channel] ?? 0) + 1;
    }
    const pendingInteractions = this.options.sessions.getPendingInteractions();
    const interactions: Record<string, number> = {};
    for (const item of pendingInteractions) {
      interactions[item.kind] = (interactions[item.kind] ?? 0) + 1;
    }
    const outbox = this.options.store.outbox.listPending();
    let dbBytes = 0;
    let walBytes = 0;
    try {
      dbBytes = statSync(join(this.options.config.dataDir, 'x.db')).size;
    } catch {
      // database file may not exist yet
    }
    try {
      walBytes = statSync(join(this.options.config.dataDir, 'x.db-wal')).size;
    } catch {
      // WAL may not exist
    }
    return {
      at: now,
      process: {
        cpuPercent,
        uptimeSec: Math.round(process.uptime()),
        rss: memory.rss,
        heapUsed: memory.heapUsed,
        heapTotal: memory.heapTotal,
        external: memory.external,
        arrayBuffers: memory.arrayBuffers,
        eventLoop,
      },
      ws: {
        active: clients.length,
        total: this.wsTotalConnections,
        messagesIn: this.wsMessagesIn,
        messagesOut: this.wsMessagesOut,
        bytesIn: this.wsBytesIn,
        bytesOut: this.wsBytesOut,
        clients,
      },
      sessions: {
        total: sessions.length,
        statuses,
        channels,
      },
      interactions: {
        active: pendingInteractions.length,
        pending: pendingInteractions.filter((item) => item.status === 'pending').length,
        byKind: interactions,
      },
      outbox: {
        pending: outbox.length,
        maxAttempts: outbox.reduce((max, row) => Math.max(max, row.attempts), 0),
      },
      pool: this.options.pool.status(),
      endpoints: this.options.pool.endpointStatus(),
      eventHub: this.options.pool.eventStats(),
      peers: {
        active: this.options.peers.getActivePeerIds(),
        configured: this.options.peers.getPeerIds().length,
      },
      bindings: this.options.sessions.bindingMetrics(),
      turns: this.options.sessions.turnMetrics(),
      storage: { dbBytes, walBytes },
    };
  }

  private cleanupTotpSetups(): void {
    const now = Date.now();
    for (const [id, setup] of this.totpSetups) {
      if (setup.expiresAt <= now) this.totpSetups.delete(id);
    }
  }

  private cleanupAdminSessions(): void {
    const now = Date.now();
    for (const [token, expiresAt] of this.adminSessions) {
      if (expiresAt <= now) this.adminSessions.delete(token);
    }
  }

  private cleanupWebSessions(): void {
    const now = Date.now();
    for (const [token, expiresAt] of this.webSessions) {
      if (expiresAt <= now) this.webSessions.delete(token);
    }
  }

  private webSessionValid(token: string): boolean {
    if (!token) return false;
    this.cleanupWebSessions();
    const expiresAt = this.webSessions.get(token);
    if (!expiresAt || expiresAt <= Date.now()) {
      this.webSessions.delete(token);
      return false;
    }
    return true;
  }

  private authorized(req: IncomingMessage, url: URL): boolean {
    const token = this.options.config.authToken;
    if (!token) {
      return true;
    }
    const header = req.headers.authorization;
    const supplied = header?.startsWith('Bearer ')
      ? header.slice(7)
      : typeof req.headers['x-x-token'] === 'string'
        ? req.headers['x-x-token']
        : url.searchParams.get('token') ?? '';
    if (this.totpEnabled()) {
      return this.webSessionValid(supplied);
    }
    return supplied === token || this.webSessionValid(supplied);
  }

  private readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) {
          reject(new Error('request body too large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (chunks.length === 0) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
        } catch {
          reject(new Error('invalid json body'));
        }
      });
      req.on('error', reject);
    });
  }

  private prometheusMetrics(): string {
    const bindings = this.options.sessions.bindingMetrics();
    const summary = bindings.summary;
    const counters = bindings.counters;
    const lines: string[] = [];
    const put = (name: string, help: string, type: 'gauge' | 'counter', samples: string[]) => {
      lines.push(`# HELP ${name} ${help}`);
      lines.push(`# TYPE ${name} ${type}`);
      lines.push(...samples);
    };
    const stateSamples = Object.entries(summary.byStateProvider).map(([key, value]) => {
      const [state, provider] = key.split('|');
      return `x_bindings{state="${escapeProm(state)}",provider="${escapeProm(provider)}"} ${value}`;
    });
    put('x_bindings', 'Binding count by state and provider.', 'gauge',
      stateSamples.length > 0 ? stateSamples : ['x_bindings{state="none",provider="none"} 0']);
    put('x_bindings_total', 'Total binding rows.', 'gauge', [`x_bindings_total ${summary.total}`]);
    put('x_binding_parked_oldest_seconds', 'Age of the oldest parked binding.', 'gauge', [
      `x_binding_parked_oldest_seconds ${summary.oldestParkedAt ? Math.max(0, (Date.now() - summary.oldestParkedAt) / 1000) : 0}`,
    ]);
    for (const [key, value] of Object.entries({
      acquired: counters.acquired,
      resumed: counters.resumed,
      rebuilt: counters.rebuilt,
      parked: counters.parked,
      activated: counters.activated,
      closed: counters.closed,
      reaped: counters.reaped,
      delivered: counters.delivered,
    })) {
      put(`x_binding_${key}_total`, `Binding ${key} events.`, 'counter', [`x_binding_${key}_total ${value}`]);
    }
    const transitionSamples = Object.entries(counters.transitions).map(([key, value]) => {
      const [from, to] = key.split('->');
      return `x_binding_transitions_total{from="${escapeProm(from)}",to="${escapeProm(to)}"} ${value}`;
    });
    put('x_binding_transitions_total', 'Binding state transitions.', 'counter',
      transitionSamples.length > 0 ? transitionSamples : ['x_binding_transitions_total{from="none",to="none"} 0']);
    const sessions = this.options.store.sessions.list(10000);
    const byChannel: Record<string, number> = {};
    for (const session of sessions) {
      byChannel[session.channel] = (byChannel[session.channel] ?? 0) + 1;
    }
    put('x_sessions_total', 'Sessions by channel.', 'gauge',
      Object.entries(byChannel).map(([channel, value]) => `x_sessions_total{channel="${escapeProm(channel)}"} ${value}`));
    const endpoints = this.options.pool.endpointStatus();
    const eventStats = this.options.pool.eventStats();
    put('x_endpoint_sse_connections', 'Upstream event streams grouped by endpoint.', 'gauge',
      endpoints.map((endpoint) => `x_endpoint_sse_connections{endpoint_id="${escapeProm(endpoint.endpointId)}",base_url="${escapeProm(endpoint.baseUrl)}",stream="${endpoint.streamHealthy ? 'healthy' : 'down'}"} 1`));
    put('x_endpoint_profiles', 'Profiles sharing an upstream endpoint.', 'gauge',
      endpoints.map((endpoint) => `x_endpoint_profiles{endpoint_id="${escapeProm(endpoint.endpointId)}"} ${endpoint.profiles.length}`));
    put('x_events_received_total', 'Upstream agent events received.', 'counter', [
      `x_events_received_total ${eventStats.received}`,
    ]);
    put('x_events_deduped_total', 'Upstream agent events dropped by event-id de-duplication.', 'counter', [
      `x_events_deduped_total ${eventStats.deduped}`,
    ]);
    const turnMetrics = this.options.sessions.turnMetrics();
    put('x_local_draft_diverged_total', 'Finalized assistant text differed in length from the local draft.', 'counter', [
      `x_local_draft_diverged_total ${turnMetrics.localDraftDiverged}`,
    ]);
    return `${lines.join('\n')}\n`;
  }

  private text(res: ServerResponse, status: number, body: string): void {
    res.writeHead(status, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
    res.end(body);
  }

  private json(res: ServerResponse, status: number, data: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
  }
}

function escapeProm(value: string): string {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}



function listen(server: Server | undefined, port: number, host: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (!server) {
      reject(new Error('server not initialized'));
      return;
    }
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
}

function cookieValue(req: IncomingMessage, name: string): string {
  const raw = req.headers.cookie ?? '';
  for (const part of raw.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return '';
}
