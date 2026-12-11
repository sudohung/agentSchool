function storageGet(key) {
  try { return localStorage.getItem(key) || ''; } catch { return ''; }
}

function storageSet(key, value) {
  try { localStorage.setItem(key, value); } catch { /* storage unavailable */ }
}

function storageRemove(key) {
  try { localStorage.removeItem(key); } catch { /* storage unavailable */ }
}

function loadTargetBySession() {
  try {
    const raw = JSON.parse(storageGet('x-targets') || '{}');
    return new Map(Object.entries(raw && typeof raw === 'object' ? raw : {}));
  } catch {
    return new Map();
  }
}

function persistTargets() {
  try {
    storageSet('x-targets', JSON.stringify(Object.fromEntries(state.targetBySession)));
  } catch {
    // localStorage may be unavailable in private modes
  }
}

function loadSeenBySession() {
  try {
    const raw = JSON.parse(storageGet('x-session-seen') || '{}');
    return new Map(Object.entries(raw && typeof raw === 'object' ? raw : {}).map(([key, value]) => [key, Number(value) || 0]));
  } catch {
    return new Map();
  }
}

function persistSeenSessions() {
  storageSet('x-session-seen', JSON.stringify(Object.fromEntries(state.seenBySession)));
}

const AGENT_COLOR_PALETTE = ['#6b7cff', '#22c3a6', '#f59e0b', '#ec4899', '#06b6d4', '#a78bfa', '#84cc16'];
const INITIAL_MESSAGE_LIMIT = 10;
const OLDER_MESSAGE_LIMIT = 20;
const OLDER_PREFETCH_REMAINING = 4;
const MAX_RUNTIME_SESSIONS = 32;
const MAX_CACHED_SESSIONS = 32;
const MAX_CACHED_MESSAGES = 600;
const MAX_PENDING_EVENTS = 400;

const state = {
  token: storageGet('x-token'),
  redirecting: false,
  interactions: new Map(),
  targetBySession: loadTargetBySession(),
  seenBySession: loadSeenBySession(),
  seenInitialized: false,
  ws: null,
  nodeId: '',
  // desiredSessionId: 用户最后选择的会话；displayedSessionId: 当前真正渲染的会话
  desiredSessionId: null,
  displayedSessionId: null,
  currentSession: null,
  sessionRuntime: new Map(),
  // sessionId + 请求类型 -> { promise, controller }，用于同会话同请求去重
  sessionRequests: new Map(),
  messageHasMore: false,
  oldestMessageSeq: undefined,
  loadingOlder: false,
  sessionScope: 'local',
  sessions: [],
  capabilities: [],
  routeByTurn: new Map(),
  sessionMessages: [],
  sessionAgents: new Map(),
  sessionAgentSummaries: new Map(),
  messageCache: new Map(),
  mention: null,
  stickToBottom: true,
  // 按 `${sessionId}:${turnId}` 保存用户消息节点，避免跨会话错挂
  userMessageEls: new Map(),
  quote: null,
  reconnectTimer: null,
  manualClose: false,
  goalOptions: null,
  // 检查组：可选检查员列表与当前选中的 id。
  inspectors: null,
  inspectorIds: [],
  clarifySignature: '',
  // 目标模式：下一次发送用于创建目标，而不是普通对话。
  goalMode: false,
};

// 兼容既有调用：currentSessionId 始终表示“用户希望查看的会话”。
Object.defineProperty(state, 'currentSessionId', {
  configurable: true,
  get() { return this.desiredSessionId; },
  set(value) { this.desiredSessionId = value; },
});

const $ = (id) => document.getElementById(id);
const messagesEl = $('messages');

function createSessionRuntime(id) {
  return {
    id,
    phase: 'idle',
    epoch: 0,
    detail: null,
    messages: [],
    messageIndex: new Map(),
    messageEls: new Map(),
    assistantEls: new Map(),
    assistantRuns: new Map(),
    routeByTurn: new Map(),
    sessionAgents: new Map(),
    sessionAgentSummaries: new Map(),
    bindings: [],
    activeBindingId: '',
    bindingsLoading: false,
    settledTurns: new Set(),
    activeTurnId: null,
    oldestSeq: undefined,
    hasMore: false,
    loadingOlder: false,
    pendingEvents: [],
    needsResync: false,
    revalidating: false,
    scrollTop: 0,
    stickToBottom: true,
    lastError: '',
    lastUpdatedAt: 0,
    goal: null,
  };
}

function evictRuntimes() {
  if (state.sessionRuntime.size <= MAX_RUNTIME_SESSIONS) return;
  const idleFirst = [...state.sessionRuntime.entries()].sort(([, a], [, b]) => {
    const rank = (runtime) => {
      if (runtime.id === state.desiredSessionId || runtime.id === state.displayedSessionId) return 0;
      if (runtime.phase === 'loading') return 1;
      if (runtime.assistantRuns.size > 0) return 2;
      if (runtime.phase === 'ready') return 3;
      return 4;
    };
    const delta = rank(a) - rank(b);
    return delta !== 0 ? delta : (a.lastUpdatedAt || 0) - (b.lastUpdatedAt || 0);
  });
  for (const [id, runtime] of idleFirst) {
    if (state.sessionRuntime.size <= MAX_RUNTIME_SESSIONS) break;
    if (id === state.desiredSessionId || id === state.displayedSessionId) continue;
    if (runtime.phase === 'loading' || runtime.pendingEvents.length > 0) continue;
    state.sessionRuntime.delete(id);
  }
}

function runtimeFor(sessionId) {
  if (!sessionId) return null;
  let runtime = state.sessionRuntime.get(sessionId);
  if (!runtime) {
    runtime = createSessionRuntime(sessionId);
    state.sessionRuntime.set(sessionId, runtime);
    evictRuntimes();
  }
  return runtime;
}

function currentRuntime() {
  return runtimeFor(state.desiredSessionId);
}

function isCurrentSelection(sessionId, epoch) {
  if (state.desiredSessionId !== sessionId) return false;
  const runtime = runtimeFor(sessionId);
  return Boolean(runtime && runtime.epoch === epoch);
}

function syncViewFromRuntime(runtime) {
  if (!runtime) return;
  state.currentSession = runtime.detail;
  state.sessionMessages = runtime.messages;
  state.messageHasMore = runtime.hasMore;
  state.oldestMessageSeq = runtime.oldestSeq;
  state.routeByTurn = runtime.routeByTurn;
  state.sessionAgents = runtime.sessionAgents;
  state.sessionAgentSummaries = runtime.sessionAgentSummaries;
  state.loadingOlder = runtime.loadingOlder;
  state.stickToBottom = runtime.stickToBottom;
}

function persistRuntimeView(runtime, { captureScroll = true } = {}) {
  if (!runtime) return;
  runtime.messageIndex = new Map(runtime.messages.filter((message) => message.id).map((message) => [message.id, message]));
  if (runtime.id === state.displayedSessionId) {
    runtime.stickToBottom = state.stickToBottom;
    if (captureScroll) runtime.scrollTop = messagesEl.scrollTop;
  }
  runtime.lastUpdatedAt = Date.now();
}

function assistantKey(sessionId, turnId) {
  return `${sessionId}:${turnId}`;
}

function assistantRunFor(runtime, turnId, create = true) {
  if (!runtime || !turnId) return null;
  const key = assistantKey(runtime.id, turnId);
  let run = runtime.assistantRuns.get(key);
  if (!run && create) {
    run = {
      sessionId: runtime.id,
      turnId,
      el: runtime.assistantEls.get(turnId) || null,
      text: '',
      reasoning: '',
      tools: [],
      renderTimer: null,
      streaming: true,
    };
    runtime.assistantRuns.set(key, run);
  }
  return run || null;
}

function randomId() {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID();
  if (cryptoApi?.getRandomValues) {
    const bytes = cryptoApi.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function updateScrollBottomButton() {
  const button = $('scrollBottomBtn');
  if (!button) return;
  const overflow = messagesEl.scrollHeight > messagesEl.clientHeight + 8;
  const nearBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 72;
  button.classList.toggle('hidden', !overflow || nearBottom);
}

function scrollMessagesToBottom(force = false) {
  if (!force && !state.stickToBottom) return;
  state.stickToBottom = true;
  messagesEl.scrollTop = messagesEl.scrollHeight;
  const runtime = currentRuntime();
  if (runtime) {
    runtime.stickToBottom = true;
    runtime.scrollTop = messagesEl.scrollTop;
  }
  requestAnimationFrame(updateScrollBottomButton);
}

let scrollFramePending = false;
let lastScrollTop = 0;
messagesEl.addEventListener('scroll', () => {
  if (scrollFramePending) return;
  scrollFramePending = true;
  requestAnimationFrame(() => {
    scrollFramePending = false;
    const currentTop = messagesEl.scrollTop;
    const scrollingUp = currentTop < lastScrollTop - 1;
    lastScrollTop = currentTop;
    const nearBottom = messagesEl.scrollHeight - currentTop - messagesEl.clientHeight < 72;
    state.stickToBottom = nearBottom;
    const runtime = currentRuntime();
    if (runtime) {
      runtime.scrollTop = currentTop;
      runtime.stickToBottom = nearBottom;
    }
    updateScrollBottomButton();
    if (scrollingUp && shouldPreloadOlder()) void loadOlderMessages();
  });
});
$('scrollBottomBtn').onclick = () => scrollMessagesToBottom(true);
const sessionListEl = $('sessionList');
const sessionItemEls = new Map();

sessionListEl.addEventListener('wheel', (event) => {
  const maxScroll = sessionListEl.scrollWidth - sessionListEl.clientWidth;
  if (maxScroll <= 1) return;
  const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
  if (!delta) return;
  const next = Math.max(0, Math.min(maxScroll, sessionListEl.scrollLeft + delta));
  if (next === sessionListEl.scrollLeft) return;
  event.preventDefault();
  sessionListEl.scrollBy({ left: delta, behavior: 'auto' });
}, { passive: false });
const toastEl = $('toast');

function toast(text) {
  toastEl.textContent = text;
  toastEl.classList.remove('hidden');
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => toastEl.classList.add('hidden'), 2600);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderMarkdown(raw) {
  if (typeof window !== 'undefined' && window.XMarkdown && typeof window.XMarkdown.render === 'function') {
    return window.XMarkdown.render(raw);
  }
  // markdown.js 未加载时的兜底：转义 + 保留换行。
  return escapeHtml(raw ?? '').replace(/\r\n/g, '\n').replace(/\n/g, '<br>');
}

const markdownHtmlCache = new Map();

function renderMarkdownCached(raw) {
  const key = String(raw ?? '');
  const cached = markdownHtmlCache.get(key);
  if (cached !== undefined) {
    markdownHtmlCache.delete(key);
    markdownHtmlCache.set(key, cached);
    return cached;
  }
  const html = renderMarkdown(raw);
  markdownHtmlCache.set(key, html);
  if (markdownHtmlCache.size > 80) markdownHtmlCache.delete(markdownHtmlCache.keys().next().value);
  return html;
}

function renderAssistantBody(el, text) {
  const body = el.querySelector('.msg-body');
  if (body) body.innerHTML = renderMarkdown(text);
}

let markdownRenderTimer = null;
let pendingMarkdown = null;

function cancelAssistantRender() {
  if (markdownRenderTimer) clearTimeout(markdownRenderTimer);
  markdownRenderTimer = null;
  pendingMarkdown = null;
}

function scheduleAssistantRender(el, run = null) {
  pendingMarkdown = { el, text: run?.text ?? '' };
  if (markdownRenderTimer) return;
  markdownRenderTimer = setTimeout(() => {
    markdownRenderTimer = null;
    const pending = pendingMarkdown;
    pendingMarkdown = null;
    if (!pending) return;
    renderAssistantBody(pending.el, pending.text);
    scrollMessagesToBottom();
  }, 80);
}

function flushAssistantRender(el, run = null) {
  const text = run?.text ?? '';
  cancelAssistantRender();
  if (el) {
    renderAssistantBody(el, text);
    scrollMessagesToBottom();
  }
}

function webTokenExpiresAt() {
  return Number(storageGet('x-token-expires') || 0);
}

function webTokenExpired() {
  const expiresAt = webTokenExpiresAt();
  return expiresAt > 0 && expiresAt <= Date.now();
}

function expireWebSession() {
  if (state.redirecting) return;
  state.redirecting = true;
  state.manualClose = true;
  clearTimeout(state.reconnectTimer);
  if (state.ws) {
    try { state.ws.close(4001, 'session expired'); } catch { /* already closed */ }
    state.ws = null;
  }
  storageRemove('x-token');
  storageRemove('x-token-expires');
  state.token = '';
  location.replace('/?expired=1');
}

async function api(path, options = {}) {
  if (state.redirecting) throw new Error('登录已失效');
  if (webTokenExpired()) {
    expireWebSession();
    throw new Error('登录已失效');
  }
  const response = await fetch(path, {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...(state.token ? { authorization: `Bearer ${state.token}` } : {}),
      ...(options.headers || {}),
    },
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401) {
    expireWebSession();
    throw new Error(data.error || '登录已失效');
  }
  if (!response.ok) {
    throw new Error(data.error || `HTTP ${response.status}`);
  }
  return data;
}

// ---------------------------------------------------------------------------
// Session request coordinator
// 同一会话同一类请求复用 Promise；不同会话允许并行；切换会话时只中止旧会话请求。
// ---------------------------------------------------------------------------
function sessionRequestKey(sessionId, name) {
  return `${sessionId}:${name}`;
}

function sessionRequest(sessionId, name, fn) {
  const key = sessionRequestKey(sessionId, name);
  const existing = state.sessionRequests.get(key);
  if (existing) return existing.promise;
  const controller = new AbortController();
  const entry = { sessionId, name, controller, promise: null };
  entry.promise = Promise.resolve()
    .then(() => fn(controller.signal))
    .finally(() => {
      if (state.sessionRequests.get(key) === entry) state.sessionRequests.delete(key);
    });
  state.sessionRequests.set(key, entry);
  return entry.promise;
}

function abortSessionRequests(sessionId) {
  if (!sessionId) return;
  for (const [key, entry] of [...state.sessionRequests]) {
    if (entry.sessionId !== sessionId) continue;
    try { entry.controller.abort(); } catch { /* already settled */ }
    state.sessionRequests.delete(key);
  }
}

function abortAllSessionRequests() {
  for (const [key, entry] of [...state.sessionRequests]) {
    try { entry.controller.abort(); } catch { /* already settled */ }
    state.sessionRequests.delete(key);
  }
}

function wsUrl() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const token = state.token ? `?token=${encodeURIComponent(state.token)}` : '';
  return `${proto}//${location.host}/ws${token}`;
}

function connect() {
  if (state.redirecting) return;
  if (!state.token || webTokenExpired()) {
    expireWebSession();
    return;
  }
  state.manualClose = false;
  clearTimeout(state.reconnectTimer);
  if (state.ws) {
    try { state.ws.close(); } catch {}
  }
  const ws = new WebSocket(wsUrl());
  state.ws = ws;
  const connectButton = $('connectBtn');
  if (connectButton) connectButton.textContent = '连接中…';
  ws.onopen = () => {
    if (state.ws !== ws) return;
    if (connectButton) connectButton.textContent = '已连接';
    setChatSub('connected');
    scheduleSessionsRefresh(0);
    // 重连恢复：已就绪的会话做增量校准，不盲目重建整个会话视图。
    void recoverSessionAfterReconnect();
  };
  ws.onclose = (event) => {
    if (state.ws !== ws) return;
    // 断线后中止在途快照请求，重连时统一做增量校准。
    abortAllSessionRequests();
    if (connectButton) connectButton.textContent = '连接';
    $('nodeInfo').textContent = '未连接';
    if (event.code === 4001) {
      expireWebSession();
      return;
    }
    if (!state.manualClose) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = setTimeout(() => {
        void checkWebSession().finally(() => {
          if (!state.redirecting) connect();
        });
      }, 3000);
    }
  };
  ws.onerror = () => {
    if (state.ws === ws) toast('WebSocket 连接异常，正在重试');
  };
  ws.onmessage = (event) => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    handleMessage(message);
  };
}

function send(payload) {
  if (!state.ws || state.ws.readyState !== 1) {
    toast('尚未连接');
    return false;
  }
  state.ws.send(JSON.stringify(payload));
  return true;
}

let sessionsRefreshTimer = null;
let sessionsRefreshBusy = false;
let sessionsRefreshQueued = false;

function scheduleSessionsRefresh(delay = 120) {
  if (sessionsRefreshTimer) return;
  sessionsRefreshTimer = setTimeout(() => {
    sessionsRefreshTimer = null;
    void refreshSessions();
  }, delay);
}

async function refreshSessions() {
  if (sessionsRefreshTimer) {
    clearTimeout(sessionsRefreshTimer);
    sessionsRefreshTimer = null;
  }
  if (sessionsRefreshBusy) {
    sessionsRefreshQueued = true;
    return;
  }
  sessionsRefreshBusy = true;
  try {
    const data = await api(`/api/sessions?scope=${encodeURIComponent(state.sessionScope)}`);
    state.sessions = data.sessions || [];
    initializeSeenSessions();
    renderSessions();
    syncSidebarCanvasStats();
  } catch (error) {
    toast(error.message);
  } finally {
    sessionsRefreshBusy = false;
    if (sessionsRefreshQueued) {
      sessionsRefreshQueued = false;
      scheduleSessionsRefresh(80);
    }
  }
}

function markSessionSeen(session) {
  if (!session?.id) return;
  const stamp = Number(session.updatedAt || Date.now());
  if ((state.seenBySession.get(session.id) || 0) >= stamp) return;
  state.seenBySession.set(session.id, stamp);
  persistSeenSessions();
}

function initializeSeenSessions() {
  if (state.seenInitialized) return;
  state.seenInitialized = true;
  for (const session of state.sessions) {
    if (['done', 'error', 'cancelled', 'interrupted', 'frozen'].includes(session.status) && !state.seenBySession.has(session.id)) {
      state.seenBySession.set(session.id, Number(session.updatedAt || 0));
    }
  }
  persistSeenSessions();
}

function sessionItemSignature(session, variant) {
  const pending = activeInteractions(session.id).length;
  const isCurrent = session.id === state.currentSessionId;
  const seen = state.seenBySession.get(session.id) || 0;
  return [
    variant,
    session.id,
    session.title || '',
    session.status,
    session.updatedAt || '',
    session.remoteAgentId || '',
    session.profileId || '',
    pending,
    isCurrent ? 1 : 0,
    seen,
  ].join('|');
}

function buildSessionItem(session, variant = 'strip') {
  const el = document.createElement('div');
  el.dataset.sessionId = session.id;
  el.className = `${variant === 'sheet' ? 'sheet-session-item' : 'session-item'}${session.id === state.currentSessionId ? ' active' : ''}`;
  const source = session.channel === 'peer' ? 'peer:' + escapeHtml(session.peerId || '') : 'local';
  const pending = activeInteractions(session.id).length;
  const isCurrent = session.id === state.currentSessionId;
  if (isCurrent && ['done', 'error', 'cancelled', 'interrupted', 'frozen'].includes(session.status)) markSessionSeen(session);
  const running = ['running', 'queued', 'waiting', 'cancelling'].includes(session.status);
  const unread = !isCurrent
    && ['done', 'error', 'cancelled', 'interrupted', 'frozen'].includes(session.status)
    && (state.seenBySession.get(session.id) || 0) < Number(session.updatedAt || 0);
  const identity = agentForSession(session);
  const dotColor = agentColor(identity);
  const dot = running || unread
    ? `<span class="session-state-dot ${running ? 'running' : 'unread'}" style="--agent-color:${dotColor}"></span>`
    : '';
  el.innerHTML = `
    <div class="s-title">${escapeHtml(session.title || session.id)}${pending ? ` <span class="badge off">待处理 ${pending}</span>` : ''}</div>
    <div class="s-meta"><span>${escapeHtml(session.status)}</span><span>${source}</span></div>
    ${dot}
    <button type="button" class="session-delete" title="删除会话">×</button>`;
  el.onclick = () => {
    closeSessionSheet();
    void selectSession(session.id);
  };
  el.querySelector('.session-delete').onclick = (event) => {
    event.stopPropagation();
    void deleteSession(session.id);
  };
  return el;
}

function updateSessionMoreButton() {
  const button = $('sessionMoreBtn');
  if (!button) return;
  const overflow = state.sessions.length > 0 && sessionListEl.scrollWidth > sessionListEl.clientWidth + 6;
  button.classList.toggle('hidden', !overflow);
}

function renderSessionSheet() {
  const list = $('sessionSheetList');
  if (!list) return;
  const isRemote = state.sessionScope === 'remote';
  list.innerHTML = '';
  if (!isRemote) list.appendChild(buildCreateSessionItem('sheet'));
  if (state.sessions.length === 0) {
    if (isRemote) list.appendChild(buildSessionEmptyItem('暂无远端会话', 'sheet'));
  } else {
    for (const session of state.sessions) list.appendChild(buildSessionItem(session, 'sheet'));
  }
  const meta = $('sessionSheetMeta');
  if (meta) meta.textContent = `${isRemote ? '远端接入' : '本地会话'} · ${state.sessions.length} 个`;
}

function buildCreateSessionItem(variant = 'strip') {
  const el = document.createElement('div');
  el.className = `${variant === 'sheet' ? 'sheet-session-item' : 'session-item'} new-session-item`;
  el.dataset.create = '1';
  el.innerHTML = '<div class="s-title">＋ 新建会话</div><div class="s-meta"><span>local</span><span>点击创建</span></div>';
  el.onclick = () => {
    closeSessionSheet();
    void createSession();
  };
  return el;
}

function buildSessionEmptyItem(text, variant = 'strip') {
  const el = document.createElement('div');
  el.className = `${variant === 'sheet' ? 'sheet-session-item' : 'session-item'} session-empty-item`;
  el.innerHTML = `<div class="s-meta">${escapeHtml(text)}</div>`;
  return el;
}

function openSessionSheet() {
  renderSessionSheet();
  $('sessionSheet').classList.remove('hidden');
}

function closeSessionSheet() {
  $('sessionSheet')?.classList.add('hidden');
}

function renderSessions() {
  const isRemote = state.sessionScope === 'remote';
  // 新建入口只属于本地会话；远端接入不提供创建。
  const createEl = isRemote ? null : buildCreateSessionItem();
  for (const node of sessionListEl.querySelectorAll('.new-session-item, .session-empty-item')) node.remove();
  if (state.sessions.length === 0) {
    sessionItemEls.clear();
    sessionListEl.innerHTML = '';
    sessionListEl.scrollLeft = 0;
    sessionListEl.appendChild(createEl || buildSessionEmptyItem('暂无远端会话'));
    updateSessionMoreButton();
    if (!$('sessionSheet').classList.contains('hidden')) renderSessionSheet();
    return;
  }
  const alive = new Set();
  if (createEl) sessionListEl.appendChild(createEl);
  for (const session of state.sessions) {
    alive.add(session.id);
    let el = sessionItemEls.get(session.id);
    const signature = sessionItemSignature(session, 'strip');
    if (!el) {
      el = buildSessionItem(session);
      sessionItemEls.set(session.id, el);
    } else if (el.dataset.signature !== signature) {
      const next = buildSessionItem(session);
      el.replaceWith(next);
      el = next;
      sessionItemEls.set(session.id, el);
    } else {
      el.classList.toggle('active', session.id === state.currentSessionId);
    }
    el.dataset.signature = sessionItemSignature(session, 'strip');
    sessionListEl.appendChild(el);
  }
  for (const [id, el] of [...sessionItemEls]) {
    if (alive.has(id)) continue;
    el.remove();
    sessionItemEls.delete(id);
  }
  // 会话数量/范围变化后把横向滚动位置收回到有效范围，避免停留在空白区域。
  const maxScroll = Math.max(0, sessionListEl.scrollWidth - sessionListEl.clientWidth);
  if (sessionListEl.scrollLeft > maxScroll) sessionListEl.scrollLeft = maxScroll;
  requestAnimationFrame(updateSessionMoreButton);
  if (!$('sessionSheet').classList.contains('hidden')) renderSessionSheet();
}

function setChatSub(text) {
  $('chatStatus').textContent = text || '';
}

function syncSidebarCanvasStats() {
  const chart = window.xSidebarCanvas;
  if (!chart) return;
  const peerIds = new Set();
  for (const entry of state.capabilities) {
    if (entry.source === 'peer' && entry.peerId) peerIds.add(entry.peerId);
  }
  chart.setStats({
    sessions: state.sessions.length,
    agents: state.capabilities.length,
    peers: peerIds.size,
    running: state.sessions.filter((session) => ['running', 'queued', 'waiting', 'cancelling'].includes(session.status)).length,
  });
}

function pulseSidebarCanvas(type) {
  window.xSidebarCanvas?.pulse(type);
}

const IN_PROGRESS_STATUSES = new Set(['running', 'queued', 'waiting']);
const COMPOSER_ACTION_META = {
  send: { label: '发送消息', title: '发送消息' },
  append: { label: '追加到当前轮', title: '追加到当前轮（Ctrl / ⌘ + Enter）' },
  abort: { label: '中断当前轮', title: '中断当前轮' },
  goal: { label: '开始目标', title: '以目标模式发送：自动评审并循环完善' },
  'goal-supplement': { label: '补充目标内容', title: '作为目标补充内容，在下一轮纳入' },
  disabled: { label: '发送消息', title: '输入内容后可发送' },
};

function applySessionMode() {
  const remote = state.currentSession?.channel === 'peer';
  const frozen = state.currentSession?.status === 'frozen';
  const running = ['running', 'queued', 'waiting'].includes(state.currentSession?.status);
  const goal = currentGoalForSession(state.currentSessionId);
  const goalActive = isGoalActive(goal);
  $('target').classList.toggle('hidden', remote);
  $('target').disabled = remote || frozen || running || goalActive;
  syncTargetPickerState();
  $('target').title = goalActive
    ? '目标执行中，执行者已固定'
    : running ? '当前会话有进行中的内容，结束后可切换执行者' : '选择执行者';
  $('remoteSessionBadge').classList.toggle('hidden', !remote);
  $('remoteSessionBadge').textContent = frozen ? '远端已删除 · 已冻结' : '远端会话';
  $('cancelBtn').disabled = frozen;
  updateComposerAction();
  const subgoalsEnabled = state.goalOptions?.subgoals?.enabled !== false;
  $('splitGoalToggle').classList.toggle('hidden', !state.goalMode || !subgoalsEnabled);
  if (!state.goalMode && $('splitGoal')) $('splitGoal').checked = false;
  $('inspectorWrap').classList.toggle('hidden', !state.goalMode || !inspectorEnabled());
  if (!state.goalMode) toggleInspectorPanel(false);
  $('input').disabled = frozen;
  $('input').placeholder = frozen
    ? '远端已删除，本会话已冻结；仅可删除本地副本'
    : state.goalMode
      ? '描述你要达成的目标，系统会自动评审并循环完善'
      : goalActive
        ? '目标进行中：发送内容将作为补充，在下一轮纳入'
        : remote
          ? `向 peer:${state.currentSession?.peerId || ''} 发送人工回复`
          : '输入任务，Enter 发送，Shift+Enter 换行';
  renderBindingPanel();
}


// ==================== 目标功能（Goal Loop） ====================

const GOAL_TERMINAL_STATUSES = new Set(['passed', 'exhausted', 'cancelled', 'interrupted', 'failed']);
const GOAL_STRICTNESS_LABELS = { 1: '宽松', 2: '较宽松', 3: '标准', 4: '严格', 5: '极严' };
const GOAL_STATUS_LABELS = {
  pending: '准备中',
  running: '执行中',
  planning: '拆解中',
  clarifying: '待确认',
  waiting_input: '等待你的操作',
  judging: '评审中',
  passed: '已达成',
  exhausted: '未达线',
  cancelled: '已取消',
  interrupted: '已中断',
  failed: '执行失败',
};

function currentGoalForSession(sessionId) {
  if (!sessionId) return null;
  return state.sessionRuntime.get(sessionId)?.goal || null;
}

function isGoalActive(goal) {
  return Boolean(goal && !GOAL_TERMINAL_STATUSES.has(goal.status));
}

function currentSubgoalOf(goal) {
  const subgoals = Array.isArray(goal?.subgoals) ? goal.subgoals : [];
  if (goal?.currentSubgoalId) {
    const byId = subgoals.find((item) => item.id === goal.currentSubgoalId);
    if (byId) return byId;
  }
  if (goal?.currentSubgoalSeq) {
    return subgoals.find((item) => Number(item.seq) === Number(goal.currentSubgoalSeq)) || null;
  }
  return null;
}

function canSkipGoalSubgoal(goal) {
  if (!goal || goal.mode !== 'subgoals' || isGoalActive(goal)) return false;
  const allowSkip = goal.allowSkip === true || goal.config?.subgoals?.allowSkip === true;
  if (!allowSkip) return false;
  const subgoal = currentSubgoalOf(goal);
  return Boolean(subgoal && ['confirmed', 'exhausted'].includes(subgoal.status));
}

function goalStrictnessText(goal) {
  const level = Number(goal?.strictness) || 0;
  return goal?.strictnessLabel || GOAL_STRICTNESS_LABELS[level] || `等级 ${level || '-'}`;
}

function renderGoalBar(runtimeArg) {
  const bar = $('goalBar');
  if (!bar) return;
  const sessionId = runtimeArg?.id || state.displayedSessionId || state.desiredSessionId;
  const goal = runtimeArg ? runtimeArg.goal : currentGoalForSession(sessionId);
  if (!goal) {
    bar.classList.add('hidden');
    $('goalDetails').classList.add('hidden');
    $('goalClarifyPanel').classList.add('hidden');
    state.clarifySignature = '';
    hideGoalHistory();
    return;
  }
  bar.classList.remove('hidden');
  $('goalBarTitle').textContent = `目标：${goal.goal || ''}`;
  const parts = [
    `#${goal.id}`,
    GOAL_STATUS_LABELS[goal.status] || goal.status,
    `严格度 ${goalStrictnessText(goal)}（通过线 ${goal.threshold}）`,
  ];
  if (goal.mode === 'subgoals') {
    const total = Number(goal.subgoalTotal) || 0;
    const passed = Number(goal.subgoalPassed) || 0;
    parts.push(`子目标 ${passed}/${total}`);
    if (goal.currentSubgoalSeq) parts.push(`当前 #${goal.currentSubgoalSeq}`);
  }
  if (Number(goal.inspectionMemberCount) > 0) parts.push(`检查组 ${goal.inspectionMemberCount} 人`);
  parts.push(`第 ${goal.round || 0}/${goal.maxRounds || 0} 轮`);
  if (goal.lastVerdict && Number.isFinite(Number(goal.lastVerdict.score))) {
    parts.push(`最近评分 ${goal.lastVerdict.score}`);
  }
  if (Number(goal.bestScore) >= 0) parts.push(`最佳 ${goal.bestScore}`);
  $('goalBarMeta').textContent = parts.join(' · ');
  const active = isGoalActive(goal);
  const resumable = GOAL_RESUMABLE_STATUSES.has(goal.status);
  $('goalCancelBtn').classList.toggle('hidden', !active);
  $('goalSkipGoalBtn').classList.toggle('hidden', !active);
  $('goalResumeBtn').classList.toggle('hidden', !resumable);
  const skip = canSkipGoalSubgoal(goal);
  $('goalSkipBtn').classList.toggle('hidden', !skip);
  if (skip) {
    const subgoal = currentSubgoalOf(goal);
    $('goalSkipBtn').title = subgoal ? `跳过子目标 ${subgoal.seq}：${subgoal.title || ''}` : '跳过当前子目标';
  }
  $('goalDetailsBtn').classList.toggle('hidden', !goal.id);
  $('goalHistoryBtn').classList.toggle('hidden', !goal.id);
  if (!active) $('goalDetails').classList.add('hidden');
  renderGoalClarify(runtimeArg || runtimeFor(sessionId));
}

/** 子目标拆解/确认面板：planning 显示进度，clarifying 逐个确认。 */
function renderGoalClarify(runtimeArg) {
  const panel = $('goalClarifyPanel');
  if (!panel) return;
  const runtime = runtimeArg || runtimeFor(state.displayedSessionId || state.desiredSessionId);
  const goal = runtime?.goal || null;
  if (!goal || goal.mode !== 'subgoals' || !['planning', 'clarifying'].includes(goal.status)) {
    panel.classList.add('hidden');
    state.clarifySignature = '';
    return;
  }
  panel.classList.remove('hidden');
  if (goal.status === 'planning') {
    state.clarifySignature = `${goal.id}:planning`;
    panel.innerHTML = '<div class="goal-clarify-title">🧩 决策 Agent 正在拆解目标…</div>'
      + '<div class="goal-clarify-status">拆解完成后需要你逐个确认子目标并回答澄清问题。</div>'
      + '<div class="goal-clarify-actions"><button type="button" class="ghost" id="goalClarifyCancel">取消目标</button></div>';
    $('goalClarifyCancel').onclick = () => cancelCurrentGoal();
    return;
  }
  const subgoals = Array.isArray(goal.subgoals) ? goal.subgoals : [];
  const subgoal = subgoals.find((item) => item.status === 'draft');
  if (!subgoal) {
    panel.classList.add('hidden');
    state.clarifySignature = '';
    return;
  }
  const signature = `${goal.id}:${subgoal.id}:${subgoal.seq}`;
  if (state.clarifySignature === signature) return;
  state.clarifySignature = signature;
  const total = subgoals.length || Number(goal.subgoalTotal) || 0;
  const questions = Array.isArray(subgoal.questions) ? subgoal.questions : [];
  const acceptance = Array.isArray(subgoal.acceptance) ? subgoal.acceptance.join('\n') : '';
  panel.innerHTML = `
    <div class="goal-clarify-head">
      <div>
        <div class="goal-clarify-title">子目标 ${subgoal.seq}/${total} · 待确认</div>
        <div class="goal-clarify-meta">确认后自动进入下一个；全部确认后开始执行。</div>
      </div>
      <span class="goal-history-tag active">待确认</span>
    </div>
    <div class="goal-clarify-section">
      <div class="goal-clarify-label">标题</div>
      <input type="text" id="goalClarifyTitle" maxlength="80" value="${escapeHtml(subgoal.title || '')}">
    </div>
    <div class="goal-clarify-section">
      <div class="goal-clarify-label">描述</div>
      <textarea id="goalClarifyDescription">${escapeHtml(subgoal.description || '')}</textarea>
    </div>
    <div class="goal-clarify-section">
      <div class="goal-clarify-label">验收标准（每行一条）</div>
      <textarea id="goalClarifyAcceptance">${escapeHtml(acceptance)}</textarea>
    </div>
    ${questions.map((question, index) => {
      const value = subgoal.answers?.[question.id] || '';
      const control = Array.isArray(question.options) && question.options.length
        ? `<select data-goal-answer="${escapeHtml(question.id)}">
             <option value="">请选择…</option>
             ${question.options.map((option) => `<option value="${escapeHtml(option)}"${option === value ? ' selected' : ''}>${escapeHtml(option)}</option>`).join('')}
           </select>`
        : `<input type="text" data-goal-answer="${escapeHtml(question.id)}" value="${escapeHtml(value)}" placeholder="请输入回答">`;
      return `<div class="goal-clarify-question">
        <div class="goal-clarify-label">问题 ${index + 1}：${escapeHtml(question.text || '')}</div>
        ${control}
      </div>`;
    }).join('')}
    <div class="goal-clarify-section">
      <div class="goal-clarify-label">补充说明（可选）</div>
      <textarea id="goalClarifyNotes">${escapeHtml(subgoal.notes || '')}</textarea>
    </div>
    <div class="goal-clarify-actions">
      <button type="button" class="primary" id="goalClarifyConfirm">确认并继续</button>
      <button type="button" class="ghost" id="goalClarifyReplan">重新拆解</button>
      <button type="button" class="ghost" id="goalClarifyCancel">取消目标</button>
    </div>
    <div id="goalClarifyStatus" class="goal-clarify-status"></div>`;
  $('goalClarifyCancel').onclick = () => cancelCurrentGoal();
  $('goalClarifyReplan').onclick = () => {
    send({ type: 'goal_replan', goalId: goal.id });
    $('goalClarifyStatus').textContent = '已提交重新拆解，等待决策 Agent…';
  };
  $('goalClarifyConfirm').onclick = () => {
    const answers = {};
    for (const input of panel.querySelectorAll('[data-goal-answer]')) {
      answers[input.dataset.goalAnswer] = input.value;
    }
    const title = $('goalClarifyTitle')?.value.trim();
    const description = $('goalClarifyDescription')?.value.trim();
    const acceptanceLines = ($('goalClarifyAcceptance')?.value || '')
      .split('\n').map((item) => item.trim()).filter(Boolean);
    const notes = $('goalClarifyNotes')?.value.trim() || '';
    $('goalClarifyStatus').textContent = '已提交，等待服务端保存…';
    send({
      type: 'goal_subgoal_confirm',
      goalId: goal.id,
      subgoalId: subgoal.id,
      answers,
      notes,
      title,
      description,
      acceptance: acceptanceLines,
    });
  };
}

function cancelCurrentGoal() {
  const goal = currentGoalForSession(state.currentSessionId);
  if (!goal?.id) return;
  if (!confirm('取消当前目标？已产生的最佳结果会保留。')) return;
  send({ type: 'goal_cancel', goalId: goal.id });
}

function inspectorName(id) {
  if (id === 'lead') return '检查负责人';
  return (state.inspectors || []).find((item) => item.id === id)?.name || id;
}

/** 单轮检查区块：按检查员列问题数，最后一行是负责人结论。 */
function renderCheckBlock(detail, round) {
  const checks = (Array.isArray(detail.checks) ? detail.checks : []).filter((check) =>
    Number(check.round) === Number(round.round)
    && (round.subgoalSeq ? Number(check.subgoalSeq) === Number(round.subgoalSeq) : true));
  if (checks.length === 0) return '';
  const members = checks.filter((check) => check.role === 'member');
  const lead = checks.find((check) => check.role === 'lead');
  const rows = members.map((check) => {
    const count = check.findings?.issues?.length ?? 0;
    const detailText = check.status === 'error'
      ? `<span class="check-error">失败：${escapeHtml(check.error || '')}</span>`
      : `${count} 项`;
    const blocked = (check.findings?.issues || []).filter((issue) => issue.severity === 'blocker').length;
    return `<div class="goal-check-row">
      <span class="goal-check-name">${escapeHtml(inspectorName(check.inspectorId))}</span>
      <span class="goal-check-count${blocked ? ' has-blocker' : ''}">${detailText}</span>
    </div>`;
  }).join('');
  const leadText = lead
    ? lead.status === 'ok'
      ? `负责人结论：${lead.score ?? '-'} 分${lead.summary ? ` · ${escapeHtml(lead.summary)}` : ''}`
      : `负责人失败：${escapeHtml(lead.error || '')}`
    : '';
  return `<div class="goal-checks">
    <div class="goal-checks-title">🛡 检查组（${members.length} 人）</div>
    ${rows}
    ${leadText ? `<div class="goal-check-lead">${leadText}</div>` : ''}
  </div>`;
}

function renderGoalDetails(detail) {
  const panel = $('goalDetails');
  if (!panel || !detail) return;
  const rounds = Array.isArray(detail.rounds) ? detail.rounds : [];
  const subgoals = Array.isArray(detail.subgoals) ? detail.subgoals : [];
  const subgoalBlock = subgoals.length ? `<div class="goal-subgoal-list">${subgoals.map((subgoal) => {
    const tag = GOAL_HISTORY_TAG[subgoal.status] || { text: subgoal.status, cls: '' };
    return `<div class="goal-subgoal-row">
      <span class="goal-subgoal-seq">${subgoal.seq}.</span>
      <span class="goal-subgoal-name">${escapeHtml(subgoal.title || '')}</span>
      <span class="goal-history-tag ${tag.cls}">${escapeHtml(tag.text)}</span>
      <span class="muted">${Number(subgoal.rounds) || 0}/${Number(subgoal.maxRounds) || 0} 轮</span>
    </div>`;
  }).join('')}</div>` : '';
  if (rounds.length === 0) {
    panel.innerHTML = subgoalBlock
      ? `${subgoalBlock}<div class="muted" style="margin-top:8px">暂无轮次记录（等待开始执行）。</div>`
      : '暂无轮次记录（目标刚开始，等待第一轮执行）。';
    return;
  }
  panel.innerHTML = subgoalBlock + rounds.map((round) => {
    const verdict = round.verdict || null;
    const scoreText = verdict ? `${verdict.score}/${detail.threshold}` : (round.error ? '执行失败' : '进行中');
    const scoreClass = verdict ? (verdict.passed ? 'pass' : 'fail') : 'fail';
    const lines = [];
    if (verdict?.summary) lines.push(verdict.summary);
    if (verdict?.reasons?.length) lines.push(`原因：\n${verdict.reasons.map((item, index) => `${index + 1}. ${item}`).join('\n')}`);
    if (verdict?.missing?.length) lines.push(`缺口：${verdict.missing.join('；')}`);
    if (verdict?.nextActions?.length) lines.push(`下一步：${verdict.nextActions.join('；')}`);
    if (round.error) lines.push(`错误：${round.error}`);
    const checks = renderCheckBlock(detail, round);
    return `<div class="goal-round">
      <div class="goal-round-head">
        <span class="goal-round-title">${round.subgoalSeq ? `子目标 ${round.subgoalSeq} · ` : ''}第 ${round.round} 轮</span>
        <span class="goal-score ${scoreClass}">${escapeHtml(scoreText)}</span>
      </div>
      <div class="goal-round-body">${escapeHtml(lines.join('\n') || '（暂无评审详情）')}</div>
      ${checks}
    </div>`;
  }).join('');
}

async function showGoalDetail(goalId) {
  const panel = $('goalDetails');
  if (!panel || !goalId) return;
  panel.classList.remove('hidden');
  panel.textContent = '加载中…';
  try {
    const data = await api(`/api/goals/${encodeURIComponent(goalId)}`);
    if (!panel.classList.contains('hidden')) renderGoalDetails(data.goal);
  } catch (error) {
    panel.textContent = `加载失败：${error.message}`;
  }
}

async function toggleGoalDetails() {
  const panel = $('goalDetails');
  if (!panel) return;
  if (!panel.classList.contains('hidden')) {
    panel.classList.add('hidden');
    return;
  }
  const goal = currentGoalForSession(state.displayedSessionId || state.desiredSessionId);
  if (!goal?.id) return;
  await showGoalDetail(goal.id);
}

const GOAL_RESUMABLE_STATUSES = new Set(['interrupted', 'failed', 'exhausted', 'cancelled']);
const GOAL_HISTORY_TAG = {
  pending: { text: '准备中', cls: 'active' },
  planning: { text: '拆解中', cls: 'active' },
  clarifying: { text: '待确认', cls: 'active' },
  running: { text: '进行中', cls: 'active' },
  waiting_input: { text: '等待输入', cls: 'active' },
  judging: { text: '评审中', cls: 'active' },
  passed: { text: '已完成', cls: 'pass' },
  skipped: { text: '已跳过', cls: 'resume' },
  exhausted: { text: '未达线 · 可继续', cls: 'resume' },
  failed: { text: '失败 · 可继续', cls: 'resume' },
  interrupted: { text: '中断 · 可继续', cls: 'resume' },
  cancelled: { text: '已取消 · 可继续', cls: 'resume' },
};

function hideGoalHistory() {
  const menu = $('goalHistoryMenu');
  const button = $('goalHistoryBtn');
  if (menu) menu.classList.add('hidden');
  if (button) button.setAttribute('aria-expanded', 'false');
}

function historyGoalTime(value) {
  const stamp = Number(value);
  if (!Number.isFinite(stamp) || stamp <= 0) return '-';
  return new Date(stamp).toLocaleString('zh-CN', { hour12: false });
}

function renderGoalHistory(goals) {
  const menu = $('goalHistoryMenu');
  if (!menu) return;
  if (!goals || goals.length === 0) {
    menu.innerHTML = '<div class="goal-history-empty">本会话暂无历史目标</div>';
    return;
  }
  const ordered = [...goals].sort((a, b) => {
    const aActive = isGoalActive(a) ? 1 : 0;
    const bActive = isGoalActive(b) ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    return Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
  });
  menu.innerHTML = ordered.map((goal) => {
    const resumable = GOAL_RESUMABLE_STATUSES.has(goal.status);
    const tag = GOAL_HISTORY_TAG[goal.status] || { text: goal.status, cls: '' };
    const best = Number(goal.bestScore) >= 0 ? `最佳 ${goal.bestScore}` : '暂无评分';
    const subText = goal.mode === 'subgoals'
      ? `子目标 ${Number(goal.subgoalPassed) || 0}/${Number(goal.subgoalTotal) || 0} · `
      : '';
    return `<button type="button" class="goal-history-item" data-goal-id="${escapeHtml(goal.id)}" data-resumable="${resumable ? '1' : '0'}">
      <div class="goal-history-head">
        <span class="goal-history-title">${escapeHtml((goal.goal || '').replace(/\s+/g, ' ').slice(0, 90))}</span>
        <span class="goal-history-tag ${tag.cls}">${escapeHtml(tag.text)}</span>
      </div>
      <div class="goal-history-meta">#${escapeHtml(goal.id)} · ${escapeHtml(subText)}第 ${Number(goal.round) || 0}/${Number(goal.maxRounds) || 0} 轮 · ${escapeHtml(best)} · ${escapeHtml(historyGoalTime(goal.updatedAt))}</div>
      <div class="goal-history-hint">${resumable ? '点击继续推进' : (isGoalActive(goal) ? '进行中' : '点击查看详情')}</div>
    </button>`;
  }).join('');
  for (const item of menu.querySelectorAll('.goal-history-item')) {
    item.onclick = () => {
      const goal = ordered.find((entry) => entry.id === item.dataset.goalId);
      if (!goal) return;
      if (item.dataset.resumable === '1') {
        resumeGoalFromHistory(goal);
      } else {
        hideGoalHistory();
        void showGoalDetail(goal.id);
      }
    };
  }
}

async function toggleGoalHistory() {
  const menu = $('goalHistoryMenu');
  const button = $('goalHistoryBtn');
  if (!menu) return;
  if (!menu.classList.contains('hidden')) {
    hideGoalHistory();
    return;
  }
  const sessionId = state.displayedSessionId || state.desiredSessionId;
  if (!sessionId) return;
  menu.classList.remove('hidden');
  button?.setAttribute('aria-expanded', 'true');
  menu.innerHTML = '<div class="goal-history-empty">加载中…</div>';
  try {
    const data = await api(`/api/goals?sessionId=${encodeURIComponent(sessionId)}&limit=50`);
    if (!menu.classList.contains('hidden')) renderGoalHistory(data.goals || []);
  } catch (error) {
    menu.innerHTML = `<div class="goal-history-empty">加载失败：${escapeHtml(error.message)}</div>`;
  }
}

function resumeGoalFromHistory(goal) {
  if (!goal?.id) return;
  const current = currentGoalForSession(goal.sessionId);
  if (current && isGoalActive(current) && current.id !== goal.id) {
    toast('当前已有进行中的目标，请先取消或等待完成');
    return;
  }
  if (['running', 'queued', 'waiting', 'cancelling'].includes(state.currentSession?.status)) {
    toast('当前会话有进行中的轮次，请结束后再继续目标');
    return;
  }
  hideGoalHistory();
  send({ type: 'goal_resume', goalId: goal.id });
}

async function loadGoalOptions() {
  let data = null;
  try {
    data = await api('/api/goal-config');
    state.goalOptions = data;
    const split = $('splitGoal');
    if (split) split.checked = Boolean(data?.subgoals?.defaultEnabled);
  } catch {
    state.goalOptions = { enabled: true, subgoals: { enabled: false, defaultEnabled: false } };
  }
  await loadInspectors(data);
  applySessionMode();
}

/** 加载检查员目录并恢复上次选择（不可用的 id 自动丢弃）。 */
async function loadInspectors(goalConfig) {
  let items = [];
  try {
    const data = await api('/api/inspectors');
    items = Array.isArray(data?.items) ? data.items : [];
  } catch {
    items = [];
  }
  state.inspectors = items;
  const allowed = new Set(items.map((item) => item.id));
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem('x.inspectorIds') || 'null');
  } catch {
    saved = null;
  }
  const defaults = (goalConfig?.inspection?.defaultMemberIds || []).filter((id) => allowed.has(id));
  state.inspectorIds = Array.isArray(saved) ? saved.filter((id) => allowed.has(id)) : defaults;
  renderInspectorPanel();
  updateInspectorBadge();
}

function inspectorEnabled() {
  return state.goalOptions?.inspection?.enabled !== false && (state.inspectors || []).length > 0;
}

function toggleInspectorPanel(force) {
  const panel = $('inspectorPanel');
  const button = $('inspectorBtn');
  if (!panel || !button) return;
  const next = typeof force === 'boolean' ? force : panel.classList.contains('hidden');
  panel.classList.toggle('hidden', !next);
  button.classList.toggle('active', next);
}

function renderInspectorPanel() {
  const panel = $('inspectorPanel');
  if (!panel) return;
  const items = state.inspectors || [];
  if (items.length === 0) {
    panel.innerHTML = '<div class="muted">暂无可用检查员，请先在管理端添加。</div>';
    return;
  }
  const max = Number(state.goalOptions?.inspection?.maxMembers) || 5;
  const selected = new Set(state.inspectorIds || []);
  panel.innerHTML = items.map((item) => {
    const checked = selected.has(item.id);
    const disabled = !checked && selected.size >= max;
    return `<label class="inspector-item${disabled ? ' disabled' : ''}">
      <input type="checkbox" value="${escapeHtml(item.id)}" ${checked ? 'checked' : ''} ${disabled ? 'disabled' : ''}>
      <span class="inspector-name">${escapeHtml(item.name || item.id)}</span>
      <span class="inspector-domain">${escapeHtml(item.domain || '')}</span>
    </label>`;
  }).join('') + `<div class="inspector-hint">最多 ${max} 人；不勾选则使用默认检查组。</div>`;
  for (const input of panel.querySelectorAll('input[type=checkbox]')) {
    input.onchange = () => {
      const id = input.value;
      const next = new Set(state.inspectorIds || []);
      if (input.checked) next.add(id);
      else next.delete(id);
      state.inspectorIds = [...next];
      try { localStorage.setItem('x.inspectorIds', JSON.stringify(state.inspectorIds)); } catch { /* ignore */ }
      updateInspectorBadge();
      renderInspectorPanel();
    };
  }
}

function updateInspectorBadge() {
  const button = $('inspectorBtn');
  if (!button) return;
  const count = (state.inspectorIds || []).length;
  button.textContent = count > 0 ? `🛡 检查组 ${count}` : '🛡 检查组';
}

function setGoalMode(enabled) {
  const wasEnabled = state.goalMode;
  state.goalMode = Boolean(enabled);
  if (state.goalMode && !wasEnabled && $('splitGoal')) {
    $('splitGoal').checked = state.goalOptions?.subgoals?.defaultEnabled === true;
  }
  const button = $('goalBtn');
  if (button) {
    button.classList.toggle('active', state.goalMode);
    button.setAttribute('aria-pressed', state.goalMode ? 'true' : 'false');
  }
  applySessionMode();
  if (state.goalMode) $('input').focus();
}

function appendOptimisticGoalMessage(sessionId, content, status) {
  const runtime = runtimeFor(sessionId);
  if (!runtime) return;
  const entry = { role: 'user', content, createdAt: Date.now(), status };
  runtime.messages.push(entry);
  if (runtime.id === state.displayedSessionId) {
    appendMessage('user', content, {
      sessionId,
      createdAt: entry.createdAt,
      status,
    });
    scrollMessagesToBottom(true);
  }
}


/**
 * 发送按钮的展示模式（图标）：
 * - 有文本：目标模式 > 目标补充 > 运行中追加 > 普通发送
 * - 无文本且当前轮进行中：中断
 * - 其余：禁用（发送图标置灰）
 */
function composerActionMode() {
  const session = state.currentSession;
  if (session?.status === 'frozen') return 'disabled';
  const text = $('input').value.trim();
  const goal = currentGoalForSession(state.currentSessionId);
  const goalActive = isGoalActive(goal);
  if (text) {
    if (state.goalMode) return 'goal';
    if (goalActive) return 'goal-supplement';
    const canAppend = session?.channel !== 'peer' && session?.status === 'running';
    return canAppend ? 'append' : 'send';
  }
  if (IN_PROGRESS_STATUSES.has(session?.status)) return 'abort';
  return 'disabled';
}

function updateComposerAction() {
  const button = $('sendBtn');
  if (!button) return;
  const mode = composerActionMode();
  const meta = COMPOSER_ACTION_META[mode] || COMPOSER_ACTION_META.disabled;
  button.dataset.mode = mode;
  button.disabled = mode === 'disabled';
  button.classList.toggle('is-append', mode === 'append');
  button.classList.toggle('is-abort', mode === 'abort');
  button.classList.toggle('is-goal', mode === 'goal');
  button.setAttribute('aria-label', meta.label);
  button.title = meta.title;
}

function clearComposerInput() {
  $('input').value = '';
  updateComposerAction();
}

function abortCurrentTurn() {
  if (!state.currentSessionId || state.currentSession?.status === 'frozen') return;
  send({ type: 'command', command: 'abort', sessionId: state.currentSessionId });
}

function setSidebarOpen(open) {
  document.body.classList.toggle('sidebar-open', open);
  const backdrop = $('sidebarBackdrop');
  if (backdrop) backdrop.classList.toggle('hidden', !open);
  const toggle = $('sidebarToggle');
  if (toggle) toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
}

function shouldPreloadOlder() {
  const runtime = currentRuntime();
  if (!runtime || runtime.phase !== 'ready') return false;
  if (!state.messageHasMore || state.loadingOlder || state.oldestMessageSeq === undefined) return false;
  const containerTop = messagesEl.getBoundingClientRect().top;
  let above = 0;
  for (const item of messagesEl.querySelectorAll('.msg')) {
    if (item.getBoundingClientRect().bottom < containerTop) above += 1;
    else break;
  }
  return above <= OLDER_PREFETCH_REMAINING;
}

async function loadOlderMessages() {
  const sessionId = state.displayedSessionId;
  const runtime = runtimeFor(sessionId);
  if (!runtime || runtime.phase !== 'ready' || runtime.id !== state.displayedSessionId) return;
  if (!sessionId || !runtime.hasMore || runtime.loadingOlder || runtime.oldestSeq === undefined) return;
  const epoch = runtime.epoch;
  runtime.loadingOlder = true;
  state.loadingOlder = true;
  const beforeSeq = runtime.oldestSeq;
  const previousHeight = messagesEl.scrollHeight;
  const previousTop = messagesEl.scrollTop;
  const containerTop = messagesEl.getBoundingClientRect().top;
  const anchor = [...messagesEl.querySelectorAll('.msg')].find(
    (item) => item.getBoundingClientRect().bottom > containerTop + 1,
  );
  const anchorTop = anchor?.getBoundingClientRect().top;
  const previousBehavior = messagesEl.style.scrollBehavior;
  try {
    const page = await sessionRequest(sessionId, 'older', (signal) => api(
      `/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=${OLDER_MESSAGE_LIMIT}&beforeSeq=${encodeURIComponent(beforeSeq)}`,
      { signal },
    ));
    if (!isCurrentSelection(sessionId, epoch) || state.displayedSessionId !== sessionId) return;
    const older = page.messages || [];
    // 服务端按「完整 turn」返回一页，边界 turn 中可能包含已经加载过的消息，
    // 这里按 id 去重，避免上拉历史后同一消息出现两次或被打乱顺序。
    const existingIds = new Set(runtime.messages.map((message) => message.id).filter(Boolean));
    const fresh = older.filter((message) => !message.id || !existingIds.has(message.id));
    runtime.hasMore = Boolean(page.hasMore);
    runtime.oldestSeq = page.oldestSeq;
    state.messageHasMore = runtime.hasMore;
    state.oldestMessageSeq = runtime.oldestSeq;
    if (fresh.length === 0) {
      return;
    }
    const fragment = document.createDocumentFragment();
    for (const message of fresh) {
      appendMessage(message.role || 'user', message.content, {
        agent: message.agent,
        createdAt: message.createdAt,
        status: message.status,
        sessionId,
        messageId: message.id,
        turnId: message.turnId,
        fragment,
        history: true,
      });
    }
    messagesEl.style.scrollBehavior = 'auto';
    messagesEl.insertBefore(fragment, messagesEl.firstChild);
    if (anchor && anchorTop !== undefined) {
      messagesEl.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
    } else {
      messagesEl.scrollTop = previousTop + (messagesEl.scrollHeight - previousHeight);
    }
    lastScrollTop = messagesEl.scrollTop;
    runtime.messages = [...fresh, ...runtime.messages];
    runtime.oldestSeq = page.oldestSeq;
    runtime.hasMore = Boolean(page.hasMore);
    runtime.messageIndex = new Map(runtime.messages.filter((message) => message.id).map((message) => [message.id, message]));
    state.sessionMessages = runtime.messages;
    state.oldestMessageSeq = runtime.oldestSeq;
    state.messageHasMore = runtime.hasMore;
    state.stickToBottom = false;
    runtime.stickToBottom = false;
    runtime.scrollTop = messagesEl.scrollTop;
    runtime.lastUpdatedAt = Date.now();
    rememberSessionMessages(sessionId, runtime.messages, runtime.hasMore, runtime.oldestSeq);
    updateScrollBottomButton();
  } catch (error) {
    if (error.name !== 'AbortError') toast(error.message);
  } finally {
    runtime.loadingOlder = false;
    state.loadingOlder = false;
    requestAnimationFrame(() => {
      messagesEl.style.scrollBehavior = previousBehavior;
    });
  }
}

const REPLAYABLE_EVENT_TYPES = new Set(['route', 'status', 'chunk', 'tool', 'question', 'permission', 'done', 'error', 'goal']);

function mergeSnapshotMessages(base, incoming, oldestSeq) {
  if (!base.length) return [...incoming];
  const incomingIds = new Set(incoming.map((message) => message.id).filter(Boolean));
  const incomingAssistantTurns = new Set(
    incoming
      .filter((message) => message.role === 'assistant' && message.turnId)
      .map((message) => message.turnId),
  );
  const incomingUserKeys = new Set(
    incoming
      .filter((message) => message.role === 'user' && message.turnId)
      .map((message) => `${message.turnId}:${message.content}`),
  );
  const incomingPeerContents = new Set(
    incoming
      .filter((message) => message.role === 'peer')
      .map((message) => message.content),
  );
  const before = [];
  const extra = [];
  for (const message of base) {
    if (message.id && incomingIds.has(message.id)) continue;
    if (message.role === 'assistant' && message.turnId && incomingAssistantTurns.has(message.turnId)) continue;
    if (message.role === 'user' && message.turnId && incomingUserKeys.has(`${message.turnId}:${message.content}`)) continue;
    if (message.role === 'peer' && incomingPeerContents.has(message.content)) continue;
    const seq = Number(message.seq);
    if (oldestSeq !== undefined && Number.isFinite(seq) && seq < oldestSeq) before.push(message);
    else extra.push(message);
  }
  // before 来自已按服务端展示顺序排好的 base，保持原顺序；
  // 再按 seq 排序会破坏「同一 turn 内 user 在前、assistant 在后」的展示顺序。
  return [...before, ...incoming, ...extra];
}

function buildStreamingRuns(runtime, previousRuns) {
  runtime.assistantRuns.clear();
  runtime.assistantEls.clear();
  runtime.messageEls.clear();
  for (const message of runtime.messages) {
    if (message.role !== 'assistant' || message.status !== 'streaming' || !message.turnId) continue;
    const key = assistantKey(runtime.id, message.turnId);
    const prior = previousRuns.get(key);
    const run = {
      sessionId: runtime.id,
      turnId: message.turnId,
      el: null,
      text: prior && prior.text.length > (message.content || '').length ? prior.text : (message.content || ''),
      reasoning: prior?.reasoning || '',
      tools: prior?.tools ? [...prior.tools] : [],
      renderTimer: null,
      streaming: true,
    };
    runtime.assistantRuns.set(key, run);
  }
}

function applySessionSnapshot(runtime, { detail, page, agentData, interactions, bindings, activeBindingId, goal }) {
  const previousRuns = new Map(runtime.assistantRuns);
  const pageMessages = page.messages || [];
  if (detail) runtime.detail = detail;
  // 服务端 session detail 把当前目标放在顶层（session 之外），兼容旧格式 detail.goal。
  if (goal !== undefined) runtime.goal = goal || null;
  else if (detail && detail.goal !== undefined) runtime.goal = detail.goal || null;
  if (Array.isArray(bindings)) runtime.bindings = bindings;
  if (typeof activeBindingId === 'string' || activeBindingId === undefined) {
    runtime.activeBindingId = activeBindingId || '';
  }
  runtime.messages = mergeSnapshotMessages(runtime.messages, pageMessages, page.oldestSeq);
  runtime.messageIndex = new Map(
    runtime.messages.filter((message) => message.id).map((message) => [message.id, message]),
  );
  runtime.hasMore = Boolean(page.hasMore);
  runtime.oldestSeq = page.oldestSeq;
  runtime.settledTurns = new Set(
    runtime.messages
      .filter((message) => message.role === 'assistant'
        && (message.status === 'done' || message.status === 'error' || message.status === 'cancelled')
        && message.turnId)
      .map((message) => message.turnId),
  );
  runtime.sessionAgentSummaries = new Map(
    (agentData?.agents || [])
      .filter((item) => item.agent?.key)
      .map((item) => [item.agent.key, { identity: item.agent, count: Number(item.count) || 0 }]),
  );
  runtime.sessionAgents = new Map(
    runtime.messages
      .filter((message) => message.role === 'assistant' && message.agent?.key)
      .map((message) => [message.agent.key, message.agent]),
  );
  buildStreamingRuns(runtime, previousRuns);
  for (const interaction of interactions || []) upsertInteraction(interaction, false);
}

function renderRuntimeMessages(runtime, emptyText = '发第一条消息开始') {
  messagesEl.innerHTML = '';
  const messages = runtime.messages;
  if (messages.length === 0) {
    messagesEl.innerHTML = `<div class="empty">${escapeHtml(emptyText)}</div>`;
    return;
  }
  const fragment = document.createDocumentFragment();
  for (const message of messages) {
    const el = appendMessage(message.role || 'user', message.content, {
      agent: message.agent,
      createdAt: message.createdAt,
      status: message.status,
      sessionId: runtime.id,
      messageId: message.id,
      turnId: message.turnId,
      fragment,
      history: true,
    });
    if (el && message.role === 'assistant' && message.turnId) {
      // 重新渲染后把流式气泡重新绑定到 run，避免下一个 chunk 再创建一个重复气泡。
      runtime.assistantEls.set(message.turnId, el);
      const run = runtime.assistantRuns.get(assistantKey(runtime.id, message.turnId));
      if (run) run.el = el;
    }
  }
  messagesEl.appendChild(fragment);
  // 重新渲染后恢复流式卡片的思考过程 / 工具列表。
  for (const run of runtime.assistantRuns.values()) {
    if (!run.el || (!run.reasoning && run.tools.length === 0)) continue;
    renderRunProcess(run.el, run);
  }
}

function restoreRuntimeScroll(runtime) {
  state.stickToBottom = runtime.stickToBottom;
  if (runtime.stickToBottom || runtime.scrollTop <= 0) {
    scrollMessagesToBottom(true);
  } else {
    messagesEl.scrollTop = runtime.scrollTop;
  }
  lastScrollTop = messagesEl.scrollTop;
}

function renderLoadingSkeleton(text = '加载会话…') {
  messagesEl.innerHTML = `<div class="empty">${escapeHtml(text)}</div>`;
}

function renderSessionLoadError(runtime) {
  messagesEl.innerHTML = '';
  const box = document.createElement('div');
  box.className = 'empty';
  box.textContent = `加载失败：${runtime.lastError || '未知错误'}`;
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'ghost';
  retry.textContent = '重试';
  retry.style.marginLeft = '8px';
  retry.onclick = () => void selectSession(runtime.id, { force: true });
  box.appendChild(retry);
  messagesEl.appendChild(box);
}

function bindingTarget(binding) {
  if (!binding) return '';
  return binding.provider === 'xpeer' && binding.nodeId
    ? `peer:${encodeURIComponent(binding.nodeId)}/${encodeURIComponent(binding.agentId)}`
    : `local:${encodeURIComponent(binding.agentId)}`;
}

function bindingLabel(binding) {
  if (!binding) return '';
  return binding.provider === 'xpeer'
    ? `peer:${binding.nodeId || ''}/${binding.agentId || ''}`
    : `local:${binding.agentId || ''}`;
}

function bindingStateLabel(state) {
  const labels = {
    active: '当前',
    idle: '就绪',
    parked: '休眠',
    stale: '待恢复',
    provisioning: '建立中',
    closing: '关闭中',
    closed: '已释放',
    failed: '失败',
  };
  return labels[state] || state || '-';
}

function formatBindingTime(value) {
  if (!value) return '';
  const delta = Date.now() - Number(value);
  if (!Number.isFinite(delta) || delta < 0) return '';
  if (delta < 60 * 1000) return '刚刚';
  if (delta < 60 * 60 * 1000) return `${Math.round(delta / 60000)} 分钟前`;
  if (delta < 24 * 60 * 60 * 1000) return `${Math.round(delta / 3600000)} 小时前`;
  return `${Math.round(delta / 86400000)} 天前`;
}

function renderBindingPanel() {
  const panel = $('bindingPanel');
  if (!panel) return;
  const runtime = currentRuntime();
  const remote = state.currentSession?.channel === 'peer';
  panel.classList.toggle('hidden', remote || !runtime?.detail);
  if (remote || !runtime?.detail) return;
  const list = $('bindingList');
  if (!list) return;
  const bindings = runtime.bindings || [];
  if (bindings.length === 0) {
    list.innerHTML = '<div class="muted binding-empty">暂无绑定；发送消息后生成</div>';
    return;
  }
  list.innerHTML = '';
  const running = ['running', 'queued', 'waiting', 'cancelling'].includes(state.currentSession?.status);
  for (const binding of bindings) {
    const item = document.createElement('div');
    item.className = `binding-item ${binding.state || ''}${binding.id === runtime.activeBindingId ? ' active' : ''}`;
    const actions = [];
    if (binding.id !== runtime.activeBindingId && binding.state !== 'closed') {
      actions.push(`<button type="button" data-action="activate" data-binding="${escapeHtml(binding.id)}" ${running ? 'disabled' : ''}>设为当前</button>`);
    }
    if (binding.state !== 'closed') {
      actions.push(`<button type="button" data-action="release" data-binding="${escapeHtml(binding.id)}" ${binding.state === 'active' && running ? 'disabled' : ''}>释放</button>`);
    }
    item.innerHTML = `
      <div class="binding-row1">
        <span class="binding-dot"></span>
        <span class="binding-name" title="${escapeHtml(bindingLabel(binding))}">${escapeHtml(bindingLabel(binding))}</span>
        <span class="binding-state">${escapeHtml(bindingStateLabel(binding.state))}</span>
      </div>
      <div class="binding-meta">${escapeHtml(binding.provider || '')}${binding.profileId ? ` · ${escapeHtml(binding.profileId)}` : ''}${binding.lastUsedAt ? ` · ${escapeHtml(formatBindingTime(binding.lastUsedAt))}` : ''}${binding.lastError ? ` · ${escapeHtml(binding.lastError)}` : ''}</div>
      <div class="binding-actions">${actions.join('')}</div>`;
    item.querySelectorAll('button[data-action]').forEach((button) => {
      button.onclick = (event) => {
        event.stopPropagation();
        const id = button.dataset.binding;
        if (button.dataset.action === 'activate') void activateBinding(id, button);
        if (button.dataset.action === 'release') void releaseBinding(id, button);
      };
    });
    list.appendChild(item);
  }
}

let bindingsRefreshTimer = null;
function scheduleBindingsRefresh(delay = 250) {
  if (bindingsRefreshTimer) return;
  bindingsRefreshTimer = setTimeout(() => {
    bindingsRefreshTimer = null;
    const sessionId = state.desiredSessionId;
    if (sessionId) void loadBindings(sessionId).catch(() => undefined);
  }, delay);
}

async function loadBindings(sessionId) {
  if (!sessionId) return;
  const data = await api(`/api/sessions/${encodeURIComponent(sessionId)}/bindings`);
  const runtime = runtimeFor(sessionId);
  if (!runtime) return;
  runtime.bindings = Array.isArray(data.bindings) ? data.bindings : [];
  runtime.activeBindingId = data.activeBindingId || '';
  if (runtime.id === state.desiredSessionId) renderBindingPanel();
}

async function activateBinding(bindingId, button) {
  const sessionId = state.currentSession?.id;
  if (!sessionId || !bindingId) return;
  if (button) button.disabled = true;
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(sessionId)}/bindings/${encodeURIComponent(bindingId)}/activate`, {
      method: 'POST',
    });
    const binding = data.binding;
    const target = bindingTarget(binding);
    if (target) {
      state.currentSession.target = target;
      state.targetBySession.set(sessionId, target);
      persistTargets();
      $('target').value = target;
      renderTargetPickerMenu();
    }
    await loadBindings(sessionId);
    toast('已切换到该执行端');
  } catch (error) {
    toast(error.message);
  } finally {
    if (button) button.disabled = false;
  }
}

async function releaseBinding(bindingId, button) {
  const sessionId = state.currentSession?.id;
  if (!sessionId || !bindingId) return;
  if (!confirm('释放该执行端绑定？远端会话会被关闭，下次使用会重新建立。')) return;
  if (button) button.disabled = true;
  try {
    await api(`/api/sessions/${encodeURIComponent(sessionId)}/bindings/${encodeURIComponent(bindingId)}/release`, {
      method: 'POST',
    });
    await loadBindings(sessionId);
    toast('绑定已释放');
  } catch (error) {
    toast(error.message);
    if (button) button.disabled = false;
  }
}

function updateSessionHeader(runtime) {
  const detail = runtime.detail;
  const sessionId = runtime.id;
  $('chatTitle').textContent = detail?.title || sessionId;
  resetSessionTitleEditor();
  $('chatSessionId').textContent = detail?.id || sessionId;
  $('chatSessionId').title = detail?.id || sessionId;
  if (detail) {
    const remote = detail.channel === 'peer';
    setChatSub(`${detail.status}${detail.status === 'frozen' ? ' · 远端已删除，仅可删除本地副本' : ''}${remote ? ' · 远端接入 peer:' + (detail.peerId || '') : detail.peerId ? ' · peer:' + detail.peerId : ''}`);
    $('target').value = preferredTarget(sessionId);
  }
  renderBindingPanel();
}

// 快照里的 assistant 草稿可能已经包含部分加载期间到达的 chunk。
// 如果快照文本以这段 chunk 结尾，说明这些事件已被快照吸收，重放时跳过，避免文本重复。
function bufferedChunksIncluded(runtime, events) {
  const groups = new Map();
  for (const event of events) {
    if (event.type !== 'chunk' || event.data?.kind === 'reasoning') continue;
    const turnId = event.turnId || runtime.activeTurnId;
    if (!turnId) continue;
    if (!groups.has(turnId)) groups.set(turnId, []);
    groups.get(turnId).push(event);
  }
  const included = new Set();
  for (const [turnId, list] of groups) {
    const run = runtime.assistantRuns.get(assistantKey(runtime.id, turnId));
    if (!run || !run.text) continue;
    const text = list.map((event) => event.data?.text || '').join('');
    if (text && run.text.endsWith(text)) {
      for (const event of list) included.add(event);
    }
  }
  return included;
}

function drainPendingEvents(runtime) {
  const pending = runtime.pendingEvents.splice(0);
  if (runtime.needsResync) {
    runtime.needsResync = false;
    if (runtime.id === state.displayedSessionId) scheduleRevalidate(runtime.id, 60);
    return;
  }
  const included = bufferedChunksIncluded(runtime, pending);
  for (const event of pending) {
    if (event.turnId && runtime.settledTurns.has(event.turnId) && REPLAYABLE_EVENT_TYPES.has(event.type)) continue;
    if (included.has(event)) continue;
    if (event.type === 'session' && event.data?.deleted) {
      handleMessage(event);
      continue;
    }
    const change = applySessionEvent(runtime, event);
    renderSessionEvent(runtime, change);
  }
}

async function selectSession(sessionId, options = {}) {
  if (!sessionId) return;
  const current = state.sessionRuntime.get(sessionId);
  // 同会话正在加载时复用进行中的请求，不吞掉用户对其他会话的选择。
  if (!options.force && state.desiredSessionId === sessionId && current?.phase === 'loading') return;
  const previousId = state.desiredSessionId;
  // 切换前保存旧会话滚动位置，切回来时恢复。
  const previousRuntime = state.displayedSessionId ? state.sessionRuntime.get(state.displayedSessionId) : null;
  if (previousRuntime) {
    previousRuntime.scrollTop = messagesEl.scrollTop;
    previousRuntime.stickToBottom = state.stickToBottom;
  }
  closeSessionSheet();
  closeMobileAgentSheet();
  setSidebarOpen(false);

  state.desiredSessionId = sessionId;
  if (previousId && previousId !== sessionId) abortSessionRequests(previousId);

  const runtime = runtimeFor(sessionId);
  const epoch = ++runtime.epoch;
  runtime.phase = 'loading';
  $('goalDetails').classList.add('hidden');
  $('goalClarifyPanel').classList.add('hidden');
  state.clarifySignature = '';
  hideGoalHistory();
  runtime.pendingEvents = [];
  runtime.needsResync = false;
  runtime.loadingOlder = false;
  runtime.lastError = '';
  // runtime 被淘汰后从 SessionSnapshot Cache 恢复，命中缓存可先展示旧内容。
  if (runtime.messages.length === 0) {
    const cached = state.messageCache.get(sessionId);
    if (cached?.messages?.length) {
      runtime.messages = cached.messages.map((message) => ({ ...message }));
      runtime.hasMore = cached.hasMore;
      runtime.oldestSeq = cached.oldestSeq;
    }
  }
  // DOM 引用已失效，但保留 assistant run 的文本状态用于恢复流式卡片。
  runtime.messageEls.clear();
  runtime.assistantEls.clear();
  cancelAssistantRender();
  state.loadingOlder = false;
  state.displayedSessionId = null;
  $('routeInfo').classList.add('hidden');
  clearQuote();
  syncViewFromRuntime(runtime);
  state.currentSession = runtime.detail || null;
  updateSessionHeader(runtime);
  state.currentSession = runtime.detail || null;
  if (!runtime.detail) {
    $('chatTitle').textContent = sessionId;
    $('chatSessionId').textContent = sessionId;
    $('chatSessionId').title = sessionId;
  }
  setChatSub('加载会话…');
  applySessionMode();
  // 请求前立即清空旧会话 DOM：命中缓存展示本会话缓存，否则展示 loading 骨架。
  if (runtime.messages.length > 0) {
    syncViewFromRuntime(runtime);
    renderRuntimeMessages(runtime, '加载会话…');
    restoreRuntimeScroll(runtime);
    // 缓存预览本身就是目标会话内容，允许它成为当前渲染会话；
    // loading 期间事件仍会进入 pendingEvents，不会直接改写 DOM。
    state.displayedSessionId = sessionId;
  } else {
    renderLoadingSkeleton();
  }
  renderSessions();

  try {
    const [data, page, agentData, bindingData] = await Promise.all([
      sessionRequest(sessionId, 'detail', (signal) => api(`/api/sessions/${encodeURIComponent(sessionId)}?messages=0`, { signal })),
      sessionRequest(sessionId, 'messages', (signal) => api(`/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=${INITIAL_MESSAGE_LIMIT}`, { signal })),
      sessionRequest(sessionId, 'agents', (signal) => api(`/api/sessions/${encodeURIComponent(sessionId)}/agents`, { signal })),
      sessionRequest(sessionId, 'bindings', (signal) => api(`/api/sessions/${encodeURIComponent(sessionId)}/bindings`, { signal })),
    ]);
    if (!isCurrentSelection(sessionId, epoch)) return;

    applySessionSnapshot(runtime, {
      detail: data.session,
      page,
      agentData,
      interactions: data.interactions,
      bindings: bindingData?.bindings,
      activeBindingId: bindingData?.activeBindingId,
      goal: data.goal,
    });
    syncViewFromRuntime(runtime);
    markSessionSeen(data.session);
    updateSessionHeader(runtime);
    applySessionMode();
    renderRuntimeMessages(runtime);
    restoreRuntimeScroll(runtime);
    renderGoalBar(runtime);
    rememberSessionMessages(sessionId, runtime.messages, runtime.hasMore, runtime.oldestSeq);
    renderInteractions();
    renderSessions();
    runtime.phase = 'ready';
    runtime.lastError = '';
    runtime.lastUpdatedAt = Date.now();
    state.displayedSessionId = sessionId;
    persistRuntimeView(runtime);
    drainPendingEvents(runtime);
  } catch (error) {
    if (error.name === 'AbortError') {
      // 被更新的会话选择取代时退出 loading，否则后续事件会被无限缓冲。
      if (!isCurrentSelection(sessionId, epoch) && runtime.phase === 'loading') {
        // 加载期间已缓冲的事件先落入 runtime，避免下次选中时丢失。
        for (const event of runtime.pendingEvents.splice(0)) {
          if (event.type === 'session' && event.data?.deleted) continue;
          applySessionEvent(runtime, event);
        }
        runtime.phase = runtime.messages.length > 0 ? 'ready' : 'idle';
      }
      return;
    }
    if (!isCurrentSelection(sessionId, epoch)) return;
    runtime.phase = 'error';
    runtime.lastError = error.message;
    setChatSub(`加载失败：${error.message}`);
    if (runtime.messages.length === 0) {
      renderSessionLoadError(runtime);
    } else {
      // 有缓存时保留缓存内容，并允许后续事件继续增量更新。
      state.displayedSessionId = sessionId;
      syncViewFromRuntime(runtime);
      restoreRuntimeScroll(runtime);
    }
    toast(error.message);
  }
}

async function revalidateSession(sessionId) {
  const runtime = runtimeFor(sessionId);
  if (!runtime || runtime.id !== state.displayedSessionId || runtime.phase !== 'ready' || runtime.revalidating) return;
  const epoch = runtime.epoch;
  runtime.revalidating = true;
  try {
    const [data, page, agentData, bindingData] = await Promise.all([
      sessionRequest(sessionId, 'detail', (signal) => api(`/api/sessions/${encodeURIComponent(sessionId)}?messages=0`, { signal })),
      sessionRequest(sessionId, 'messages', (signal) => api(`/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=${INITIAL_MESSAGE_LIMIT}`, { signal })),
      sessionRequest(sessionId, 'agents', (signal) => api(`/api/sessions/${encodeURIComponent(sessionId)}/agents`, { signal })),
      sessionRequest(sessionId, 'bindings', (signal) => api(`/api/sessions/${encodeURIComponent(sessionId)}/bindings`, { signal })),
    ]);
    if (!isCurrentSelection(sessionId, epoch) || state.displayedSessionId !== sessionId) return;
    applySessionSnapshot(runtime, {
      detail: data.session,
      page,
      agentData,
      interactions: data.interactions,
      bindings: bindingData?.bindings,
      activeBindingId: bindingData?.activeBindingId,
      goal: data.goal,
    });
    syncViewFromRuntime(runtime);
    markSessionSeen(data.session);
    updateSessionHeader(runtime);
    applySessionMode();
    renderRuntimeMessages(runtime);
    restoreRuntimeScroll(runtime);
    renderGoalBar(runtime);
    rememberSessionMessages(sessionId, runtime.messages, runtime.hasMore, runtime.oldestSeq);
    renderInteractions();
    renderSessions();
    runtime.lastError = '';
    runtime.lastUpdatedAt = Date.now();
    persistRuntimeView(runtime);
  } catch (error) {
    if (error.name !== 'AbortError') {
      runtime.lastError = error.message;
      toast(`会话校准失败：${error.message}`);
    }
  } finally {
    runtime.revalidating = false;
  }
}

let revalidateTimer = null;
function scheduleRevalidate(sessionId, delay = 120) {
  if (revalidateTimer) return;
  revalidateTimer = setTimeout(() => {
    revalidateTimer = null;
    void revalidateSession(sessionId);
  }, delay);
}

function recoverSessionAfterReconnect() {
  const sessionId = state.desiredSessionId;
  if (!sessionId) return;
  const runtime = runtimeFor(sessionId);
  if (runtime.phase === 'ready') void revalidateSession(sessionId);
  else void selectSession(sessionId, { force: true });
}

function clearChat() {
  const activeId = state.displayedSessionId || state.desiredSessionId;
  if (activeId) {
    abortSessionRequests(activeId);
    state.sessionRuntime.delete(activeId);
    state.messageCache.delete(activeId);
  }
  state.desiredSessionId = null;
  state.currentSession = null;
  state.displayedSessionId = null;
  state.messageHasMore = false;
  state.oldestMessageSeq = undefined;
  state.loadingOlder = false;
  cancelAssistantRender();
  state.routeByTurn = new Map();
  state.sessionMessages = [];
  state.sessionAgents = new Map();
  state.sessionAgentSummaries = new Map();
  state.stickToBottom = true;
  updateScrollBottomButton();
  closeMentionPanel();
  $('chatTitle').textContent = '未选择会话';
  clearQuote();
  resetSessionTitleEditor();
  $('chatSessionId').textContent = '-';
  $('chatSessionId').title = '';
  setChatSub('');
  messagesEl.innerHTML = '<div class="empty">连接后新建会话开始</div>';
  $('goalBar').classList.add('hidden');
  $('goalDetails').classList.add('hidden');
  $('goalClarifyPanel').classList.add('hidden');
  state.clarifySignature = '';
  hideGoalHistory();
  setGoalMode(false);
  $('interactionPanel').classList.add('hidden');
  $('routeInfo').classList.add('hidden');
  renderInteractions();
  applySessionMode();
  renderSessions();
}

async function deleteSession(sessionId) {
  if (!confirm('删除该会话及其本地消息？')) return;
  try {
    await api(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
    abortSessionRequests(sessionId);
    state.targetBySession.delete(sessionId);
    state.messageCache.delete(sessionId);
    state.sessionRuntime.delete(sessionId);
    persistTargets();
    if (state.displayedSessionId === sessionId || state.desiredSessionId === sessionId) clearChat();
    await refreshSessions();
    toast('会话已删除');
  } catch (error) {
    toast(error.message);
  }
}

function clearEmpty() {
  const empty = messagesEl.querySelector('.empty');
  if (empty) empty.remove();
}

function newestMessageSeq(messages) {
  let newest = 0;
  for (const message of messages) {
    const seq = Number(message.seq);
    if (Number.isFinite(seq)) newest = Math.max(newest, seq);
  }
  return newest || undefined;
}

function rememberSessionMessages(sessionId, messages, hasMore, oldestSeq) {
  if (!sessionId) return;
  const trimmed = messages.length > MAX_CACHED_MESSAGES
    ? messages.slice(messages.length - MAX_CACHED_MESSAGES)
    : [...messages];
  state.messageCache.set(sessionId, {
    messages: trimmed,
    hasMore: Boolean(hasMore),
    oldestSeq,
    newestSeq: newestMessageSeq(trimmed),
  });
  if (state.messageCache.size > MAX_CACHED_SESSIONS) {
    for (const key of [...state.messageCache.keys()]) {
      if (state.messageCache.size <= MAX_CACHED_SESSIONS) break;
      if (key === sessionId || key === state.displayedSessionId || key === state.desiredSessionId) continue;
      state.messageCache.delete(key);
    }
  }
}

const QUOTE_PREFIX = '【引用内容】\n';
const CURRENT_PREFIX = '\n\n【当前消息】\n';

function parseQuotedMessage(text) {
  const raw = String(text ?? '');
  if (!raw.startsWith(QUOTE_PREFIX)) return null;
  const split = raw.indexOf(CURRENT_PREFIX, QUOTE_PREFIX.length);
  if (split < 0) return null;
  return {
    quote: raw.slice(QUOTE_PREFIX.length, split),
    text: raw.slice(split + CURRENT_PREFIX.length),
  };
}

function quotePrompt(quote, text) {
  return `${QUOTE_PREFIX}${quote}\n${CURRENT_PREFIX}${text}`;
}

function messagePlainText(el) {
  return (el.querySelector('.msg-body, .msg-content')?.textContent || '').trim();
}

function clearQuote() {
  state.quote = null;
  $('quoteBar').classList.add('hidden');
  $('quotePreview').textContent = '';
  $('quoteLabel').textContent = '引用';
}

function setQuote(text, label = '引用') {
  const value = String(text ?? '').trim().slice(0, 8000);
  if (!value) return;
  state.quote = value;
  $('quoteLabel').textContent = label;
  $('quotePreview').textContent = value.length > 260 ? `${value.slice(0, 260)}…` : value;
  $('quotePreview').title = value;
  $('quoteBar').classList.remove('hidden');
  $('input').focus();
}

let quoteMenuEl = null;

function closeQuoteMenu() {
  if (!quoteMenuEl) return;
  quoteMenuEl.remove();
  quoteMenuEl = null;
}

function openQuoteMenu(x, y, messageEl) {
  closeQuoteMenu();
  const menu = document.createElement('div');
  menu.className = 'msg-context-menu';
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = '引用此消息';
  button.onclick = () => {
    setQuote(messagePlainText(messageEl));
    closeQuoteMenu();
  };
  menu.appendChild(button);
  document.body.appendChild(menu);
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, window.innerWidth - rect.width - 8)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - rect.height - 8)}px`;
  quoteMenuEl = menu;
  const close = (event) => {
    if (event?.target === button) return;
    closeQuoteMenu();
  };
  setTimeout(() => {
    document.addEventListener('click', close, { capture: true, once: true });
    document.addEventListener('contextmenu', close, { capture: true, once: true });
    window.addEventListener('scroll', close, { capture: true, once: true });
  }, 0);
}

messagesEl.addEventListener('contextmenu', (event) => {
  // 移动端保留系统长按菜单（选择/复制）；桌面端右键才弹出“引用此消息”。
  const mobileLayout = window.matchMedia?.('(pointer: coarse)').matches || window.innerWidth <= 860;
  if (mobileLayout) return;
  const message = event.target.closest('.msg');
  if (!message || message.classList.contains('system') || message.classList.contains('error')) return;
  event.preventDefault();
  openQuoteMenu(event.clientX, event.clientY, message);
});

function agentIdentityKey(identity) {
  if (!identity?.agentId) return '';
  const agentId = encodeURIComponent(identity.agentId);
  const instanceId = encodeURIComponent(identity.instanceId || identity.agentId);
  if (identity.scope === 'peer' && identity.peerId) {
    return `peer:${encodeURIComponent(identity.peerId)}/${instanceId}/${agentId}`;
  }
  return `local:${instanceId}/${agentId}`;
}

function agentFromRoute(route) {
  if (!route?.agentId) return null;
  const scope = route.kind === 'peer' ? 'peer' : 'local';
  const identity = {
    scope,
    agentId: route.agentId,
    instanceId: route.instanceId || route.agentId,
    peerId: route.peerId,
    peerName: route.peerName || route.peerId,
  };
  identity.key = agentIdentityKey(identity);
  return identity;
}

function agentLabel(identity) {
  if (!identity?.agentId) return 'assistant';
  return identity.scope === 'peer'
    ? `${identity.peerName || identity.peerId || 'peer'} / ${identity.instanceId || identity.agentId} / ${identity.agentId}`
    : `local / ${identity.instanceId || identity.agentId} / ${identity.agentId}`;
}

function agentColor(identity) {
  const palette = AGENT_COLOR_PALETTE;
  if (!identity?.agentId && !identity?.instanceId) return palette[0];
  const xId = identity.scope === 'peer' ? (identity.peerId || state.nodeId || '') : (state.nodeId || '');
  const instanceId = identity.instanceId || identity.agentId || '';
  const seed = `${xId}:${instanceId}`;
  const digest = window.xMd5 ? window.xMd5(seed) : '';
  if (!digest) {
    let hash = 0;
    for (let i = 0; i < seed.length; i += 1) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
    return palette[hash % palette.length];
  }
  return palette[parseInt(digest.slice(0, 8), 16) % palette.length];
}

function agentForTurn(turnId, sessionId = state.displayedSessionId || state.desiredSessionId) {
  const runtime = sessionId ? state.sessionRuntime.get(sessionId) : null;
  if (turnId) {
    const route = runtime?.routeByTurn.get(turnId) || state.routeByTurn.get(turnId);
    const fromRoute = agentFromRoute(route);
    if (fromRoute) return fromRoute;
  }
  const session = runtime?.detail || state.currentSession;
  if (session?.remoteAgentId) {
    return agentFromRoute({
      kind: 'peer',
      agentId: session.remoteAgentId,
      instanceId: session.remoteInstanceId || session.remoteAgentId,
      peerId: session.peerId,
      peerName: session.peerId,
    });
  }
  if (session?.profileId) {
    return agentFromRoute({ kind: 'local', agentId: session.profileId, instanceId: session.profileId });
  }
  return null;
}

function agentForSession(session) {
  if (session?.remoteAgentId) {
    return agentFromRoute({
      kind: 'peer',
      agentId: session.remoteAgentId,
      instanceId: session.remoteInstanceId || session.remoteAgentId,
      peerId: session.peerId,
      peerName: session.peerId,
    });
  }
  if (session?.profileId) {
    return agentFromRoute({ kind: 'local', agentId: session.profileId, instanceId: session.profileId });
  }
  return null;
}

function applyAgentColor(el, identity) {
  if (!el || !el.classList.contains('assistant')) return;
  const key = identity?.key || agentIdentityKey(identity);
  const color = agentColor(identity);
  const label = agentLabel(identity);
  el.dataset.agentKey = key;
  el.dataset.agentLabel = label;
  el.dataset.agentScope = identity?.scope || 'local';
  el.dataset.agentId = identity?.agentId || '';
  el.dataset.agentInstanceId = identity?.instanceId || identity?.agentId || '';
  el.dataset.agentPeerId = identity?.peerId || '';
  el.style.setProperty('--agent-color', color);
  el.classList.add('agent-colored');
  const meta = el.querySelector('.msg-meta');
  if (meta) {
    meta.textContent = `assistant · ${label}`;
    meta.style.color = color;
  }
}

function recolorAgentMessages() {
  for (const el of messagesEl.querySelectorAll('.msg.assistant')) {
    const identity = {
      key: el.dataset.agentKey || '',
      scope: el.dataset.agentScope || 'local',
      agentId: el.dataset.agentId || '',
      instanceId: el.dataset.agentInstanceId || el.dataset.agentId || '',
      peerId: el.dataset.agentPeerId || undefined,
    };
    applyAgentColor(el, identity);
  }
}

function formatMessageTime(timestamp) {
  const date = new Date(Number(timestamp) || Date.now());
  if (!Number.isFinite(date.getTime())) return '';
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function appendMessageTime(el, timestamp) {
  const time = document.createElement('div');
  time.className = 'msg-time';
  time.textContent = formatMessageTime(timestamp);
  el.appendChild(time);
}

function appendMessage(role, text, options = {}) {
  if (!options.fragment) clearEmpty();
  // 目标循环的自动轮次提示词只服务于模型，不进入用户可见消息流；
  // 用户可见的是目标状态条与系统评审消息。
  if (role === 'user' && typeof text === 'string' && /^\[目标·第\d+轮\]/.test(text)) return null;
  const runtime = options.sessionId ? runtimeFor(options.sessionId) : null;
  // keyed DOM：同一 message id / turnId 已存在时复用节点，避免重复挂载。
  const existing = runtime && options.messageId ? runtime.messageEls.get(options.messageId) : null;
  if (existing?.isConnected) {
    if (role === 'assistant') renderAssistantBody(existing, text);
    return existing;
  }
  const el = document.createElement('div');
  el.className = `msg ${role}${options.history ? ' history' : ''}${role === 'assistant' && options.status === 'streaming' ? ' streaming' : ''}`;
  if (options.messageId) el.dataset.messageId = options.messageId;
  if (options.turnId) el.dataset.turnId = options.turnId;
  if (role === 'assistant' || role === 'peer') {
    el.innerHTML = `<div class="msg-meta">${role === 'peer' ? 'peer · 人工回复' : 'assistant'}</div>`;
    const body = document.createElement('div');
    body.className = 'msg-body';
    if (role === 'assistant') body.innerHTML = renderMarkdownCached(text);
    else body.textContent = text;
    el.appendChild(body);
  } else if (role === 'user') {
    const parsed = parseQuotedMessage(text);
    if (parsed) {
      const quote = document.createElement('div');
      quote.className = 'msg-quote';
      quote.textContent = parsed.quote;
      el.appendChild(quote);
    }
    const body = document.createElement('div');
    body.className = 'msg-content';
    body.textContent = parsed ? parsed.text : text;
    el.appendChild(body);
    if (options.status) {
      const status = document.createElement('div');
      status.className = 'msg-status';
      status.textContent = options.status;
      el.appendChild(status);
    }
  } else {
    el.textContent = text;
  }
  if (role === 'user' || role === 'assistant' || role === 'peer') {
    const quote = document.createElement('button');
    quote.type = 'button';
    quote.className = 'msg-quote-btn';
    quote.textContent = '引用';
    quote.onclick = (event) => {
      event.stopPropagation();
      setQuote(messagePlainText(el));
    };
    el.appendChild(quote);
  }
  if (role === 'assistant') applyAgentColor(el, options.agent);
  appendMessageTime(el, options.createdAt);
  const messageSessionId = runtime?.id;
  if (runtime) {
    if (options.messageId) runtime.messageEls.set(options.messageId, el);
    if (options.turnId) {
      if (role === 'user') state.userMessageEls.set(`${runtime.id}:${options.turnId}`, el);
      if (role === 'assistant') {
        runtime.assistantEls.set(options.turnId, el);
        const key = assistantKey(runtime.id, options.turnId);
        let run = runtime.assistantRuns.get(key);
        // 只有流式消息才需要 run；历史 done 消息不创建 run，避免 done 重放重复收尾。
        if (!run && options.status === 'streaming') {
          run = {
            sessionId: runtime.id,
            turnId: options.turnId,
            el,
            text: '',
            reasoning: '',
            tools: [],
            renderTimer: null,
            streaming: true,
          };
          runtime.assistantRuns.set(key, run);
        }
        if (run) {
          run.el = el;
          if (options.status === 'streaming' && text.length >= run.text.length) run.text = text;
          // 快照内容可能落后于 runtime 中已累积的 chunk，恢复时以更长文本为准。
          if (options.status === 'streaming' && run.text.length > text.length) {
            renderAssistantBody(el, run.text);
          }
        }
      }
    }
  }
  if (options.fragment) {
    options.fragment.appendChild(el);
  } else {
    const before = options.beforeEl;
    if (before?.isConnected && before.parentElement === messagesEl) {
      // 追加提问时插到当前 assistant 气泡之前，保证 agent 回复始终在最下面。
      messagesEl.insertBefore(el, before);
    } else {
      messagesEl.appendChild(el);
    }
    if (messageSessionId && messageSessionId === state.displayedSessionId) scrollMessagesToBottom();
  }
  return el;
}

function setUserMessageStatus(runtime, turnId, text, tone = '') {
  if (!turnId) return;
  const sessionId = runtime?.id || state.displayedSessionId;
  const el = state.userMessageEls.get(`${sessionId}:${turnId}`);
  if (!el) return;
  let status = el.querySelector('.msg-status');
  if (!status) {
    status = document.createElement('div');
    status.className = 'msg-status';
    el.appendChild(status);
  }
  status.textContent = text;
  status.className = `msg-status${tone ? ` ${tone}` : ''}`;
}

function ensureAssistant(runtime, turnId) {
  if (!runtime) return null;
  const activeTurnId = turnId || runtime.activeTurnId || `draft-${randomId()}`;
  runtime.activeTurnId = activeTurnId;
  const run = assistantRunFor(runtime, activeTurnId, true);
  if (!run) return null;
  if (run.el?.isConnected) return run.el;
  const existing = runtime.assistantEls.get(activeTurnId);
  if (existing?.isConnected) {
    run.el = existing;
    return existing;
  }
  clearEmpty();
  const el = document.createElement('div');
  el.className = 'msg assistant streaming';
  el.innerHTML = '<div class="msg-meta">assistant</div>' +
    '<div class="msg-process hidden"><details class="process"><summary>思考过程</summary><div class="process-body"><div class="process-reasoning"></div><div class="process-tools"></div></div></details></div>' +
    '<div class="msg-body"></div>';
  el.dataset.turnId = activeTurnId;
  el.querySelector('details')?.addEventListener('toggle', (event) => {
    if (event.target.open) scrollProcessToBottom(el);
  });
  applyAgentColor(el, agentForTurn(activeTurnId, runtime.id));
  appendMessageTime(el, Date.now());
  messagesEl.appendChild(el);
  run.el = el;
  runtime.assistantEls.set(activeTurnId, el);
  return el;
}

function placeAssistantInTurn(el, turnId) {
  if (!el || !turnId) return;
  if (!el.parentElement) {
    messagesEl.appendChild(el);
    return;
  }
  // 找到本 turn 在 DOM 中的最后一条消息，把最终 assistant 气泡放到它后面。
  // 如果本 turn 之后已经有下一 turn 的用户消息，则不会被越过。
  let anchor = null;
  for (let node = messagesEl.lastElementChild; node; node = node.previousElementSibling) {
    if (node === el) continue;
    if (node.classList?.contains('msg') && node.dataset?.turnId === turnId) {
      anchor = node;
      break;
    }
  }
  if (anchor && anchor.nextElementSibling !== el) {
    messagesEl.insertBefore(el, anchor.nextElementSibling);
  }
}

function renderRunProcess(el, run) {
  if (!el || !run) return;
  const blocks = processBlocks(el);
  if (blocks.reasoning) blocks.reasoning.textContent = run.reasoning || '';
  if (blocks.tools) {
    blocks.tools.innerHTML = '';
    for (const tool of run.tools) appendToolRow(blocks.tools, tool);
  }
  updateProcessSummary(el, !run.streaming);
  scrollProcessToBottom(el);
}

function scrollProcessToBottom(el) {
  const details = el.querySelector('.process');
  if (!details?.open) return;
  const reasoning = el.querySelector('.process-reasoning');
  if (reasoning) reasoning.scrollTop = reasoning.scrollHeight;
}

function processBlocks(el) {
  const wrapper = el.querySelector('.msg-process');
  wrapper?.classList.remove('hidden');
  return {
    reasoning: el.querySelector('.process-reasoning'),
    tools: el.querySelector('.process-tools'),
  };
}

function updateProcessSummary(el, finished = false) {
  const summary = el.querySelector('.process summary');
  if (!summary) return;
  const tools = [...el.querySelectorAll('.process-tools .tool-item')];
  const latest = tools[tools.length - 1];
  const latestName = latest?.querySelector('.tool-name')?.textContent || '';
  const running = tools.some((item) => item.classList.contains('running'));
  const parts = ['思考过程'];
  if (tools.length) parts.push(`${tools.length} 次工具调用`);
  if (latestName) parts.push(`最近：${latestName}`);
  if (running) parts.push('运行中');
  else if (finished) parts.push('已完成');
  summary.textContent = parts.join(' · ');
}

function toolStateLabel(state) {
  return state === 'done' ? '完成' : state === 'error' ? '失败' : '运行中';
}

function appendToolRow(tools, data) {
  let row;
  if (data.toolId) {
    row = [...tools.querySelectorAll('.tool-item')].find((item) => item.dataset.toolId === data.toolId);
  }
  if (!row) {
    row = document.createElement('div');
    row.className = 'tool-item';
    if (data.toolId) row.dataset.toolId = data.toolId;
    tools.appendChild(row);
  }
  row.classList.toggle('running', data.state === 'running');
  row.classList.toggle('done', data.state === 'done');
  row.classList.toggle('error', data.state === 'error');
  const input = data.input === undefined ? '' : JSON.stringify(data.input, null, 2);
  const output = data.output === undefined ? '' : JSON.stringify(data.output, null, 2);
  row.innerHTML = `<div class="tool-head"><span class="tool-name">${escapeHtml(data.name || 'tool')}</span><span class="tool-state ${escapeHtml(data.state || 'running')}">${toolStateLabel(data.state)}</span></div>` +
    (input ? `<pre class="tool-detail">${escapeHtml(input)}</pre>` : '') +
    (output ? `<pre class="tool-detail">${escapeHtml(output)}</pre>` : '');
}

function renderAssistantChunk(runtime, turnId, kind) {
  const run = assistantRunFor(runtime, turnId, false);
  if (!run || !run.streaming) return;
  const el = ensureAssistant(runtime, turnId);
  if (!el) return;
  applyAgentColor(el, agentForTurn(turnId, runtime.id));
  if (kind === 'reasoning') renderRunProcess(el, run);
  else scheduleAssistantRender(el, run);
  scrollMessagesToBottom();
}

function renderAssistantTool(runtime, turnId) {
  const run = assistantRunFor(runtime, turnId, false);
  if (!run || !run.streaming) return;
  const el = ensureAssistant(runtime, turnId);
  if (!el) return;
  applyAgentColor(el, agentForTurn(turnId, runtime.id));
  renderRunProcess(el, run);
  scrollMessagesToBottom();
}

function showRoute(decision) {
  const info = $('routeInfo');
  if (!info) return;
  info.classList.remove('hidden');
  const target = decision.kind === 'peer'
    ? `peer:${decision.peerId}/${decision.agentId || '?'}`
    : decision.agentId || '-';
  const source = decision.decisionSource ? ` · ${decision.decisionSource}` : '';
  const confidence = typeof decision.confidence === 'number' ? ` · ${decision.confidence.toFixed(2)}` : '';
  info.innerHTML = `<span class="route-pill">路由 ${escapeHtml(decision.kind)}</span><span class="route-target">→ ${escapeHtml(target)}</span><span class="route-meta">${escapeHtml(source + confidence)}</span>`;
  info.title = decision.reason || '';
}

function activeInteractions(sessionId) {
  return [...state.interactions.values()]
    .filter((item) => item.sessionId === sessionId && ['pending', 'submitting', 'failed'].includes(item.status))
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

function interactionTitle(item) {
  const payload = item.payload && typeof item.payload === 'object' ? item.payload : {};
  if (item.kind === 'permission') return payload.title || payload.permission || '权限请求';
  return payload.text || payload.question || '需要回答';
}

function upsertInteraction(item, rerender = true) {
  if (!item || !item.id || !item.sessionId) return;
  if (item.status === 'resolved' || item.status === 'expired') {
    state.interactions.delete(item.id);
  } else {
    state.interactions.set(item.id, item);
    if (!String(item.id).startsWith('legacy:')) {
      for (const [key, existing] of [...state.interactions]) {
        if (
          String(existing.id).startsWith('legacy:') &&
          existing.sessionId === item.sessionId &&
          existing.kind === item.kind &&
          existing.externalId === item.externalId
        ) {
          state.interactions.delete(key);
        }
      }
    }
  }
  if (rerender) {
    renderInteractions();
    renderSessions();
  }
}

function renderInteractions() {
  const panel = $('interactionPanel');
  if (!panel) return;
  const items = state.currentSessionId ? activeInteractions(state.currentSessionId) : [];
  panel.innerHTML = '';
  panel.classList.toggle('hidden', items.length === 0);
  for (const item of items) panel.appendChild(buildInteractionCard(item));
  const total = [...state.interactions.values()].filter((item) =>
    ['pending', 'submitting', 'failed'].includes(item.status),
  ).length;
  document.title = `${total ? `(${total}) ` : ''}X`;
}

function fieldValues(payload) {
  const fields = Array.isArray(payload.fields) ? payload.fields : [];
  if (fields.length) {
    const suggestions = Array.isArray(payload.suggestions) ? payload.suggestions : undefined;
    return fields.map((field) =>
      suggestions && !field.suggestions && (field.type === 'text' || field.type === 'textarea' || !field.type)
        ? { ...field, suggestions }
        : field,
    );
  }
  if (Array.isArray(payload.options) && payload.options.length) {
    return [{ key: 'answer', type: 'select', title: payload.text || '请选择', options: payload.options }];
  }
  return [{
    key: 'answer',
    type: 'text',
    title: payload.text || '请输入回答',
    suggestions: Array.isArray(payload.suggestions) ? payload.suggestions : undefined,
  }];
}

function optionValue(option) {
  if (option && typeof option === 'object') return { label: String(option.label ?? option.value ?? ''), value: String(option.value ?? option.label ?? '') };
  return { label: String(option ?? ''), value: String(option ?? '') };
}

function buildInteractionCard(item) {
  const payload = item.payload && typeof item.payload === 'object' ? item.payload : {};
  const card = document.createElement('div');
  card.className = `interaction-card ${item.kind === 'question' ? 'question' : ''}${item.status === 'failed' ? ' failed' : ''}`;
  const head = document.createElement('div');
  head.className = 'i-head';
  head.innerHTML = `<div><span class="i-title">${item.kind === 'permission' ? '权限请求：' : '需要回答：'}${escapeHtml(interactionTitle(item))}</span></div>`;
  card.appendChild(head);
  if (item.status === 'failed' && item.lastError) {
    const error = document.createElement('div');
    error.className = 'i-error';
    error.textContent = `提交失败：${item.lastError}`;
    card.appendChild(error);
  }
  const actions = document.createElement('div');
  actions.className = 'i-actions';
  const disabled = item.status === 'submitting';
  if (item.kind === 'permission') {
    for (const [label, response] of [['允许一次', 'once'], ['始终允许', 'always'], ['拒绝', 'reject']]) {
      const button = document.createElement('button');
      button.className = response === 'reject' ? 'ghost' : 'primary';
      button.textContent = disabled ? '提交中…' : label;
      button.disabled = disabled;
      button.onclick = () => respondInteraction(item, { kind: 'permission', response });
      actions.appendChild(button);
    }
  } else {
    const fields = fieldValues(payload);
    const fieldBox = document.createElement('div');
    fieldBox.className = 'i-fields';
    const controls = [];
    const progress = document.createElement('div');
    progress.className = 'i-progress';
    const updateProgress = () => {
      const filled = controls.filter(({ isEmpty }) => !isEmpty()).length;
      progress.textContent = `已填写 ${filled}/${controls.length}`;
    };
    for (const field of fields) {
      const label = document.createElement('label');
      label.className = 'i-field';
      label.textContent = `${field.title || field.label || field.key || '回答'}${field.required ? ' *' : ''}`;
      const key = field.key || 'answer';
      const type = field.type || 'text';
      let getValue;
      let isEmpty;
      if ((type === 'select' || type === 'multiselect') && Array.isArray(field.options) && field.options.length) {
        const group = document.createElement('div');
        group.className = 'i-choice-group';
        const selected = new Set();
        const choices = (field.options || []).map(optionValue);
        const sync = () => {
          for (const button of group.querySelectorAll('.i-choice')) {
            const active = selected.has(button.dataset.value);
            button.classList.toggle('selected', active);
            button.setAttribute('aria-pressed', active ? 'true' : 'false');
          }
          updateProgress();
        };
        for (const option of choices) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'i-choice';
          button.dataset.value = option.value;
          button.textContent = option.label;
          button.onclick = () => {
            if (type === 'multiselect') {
              if (selected.has(option.value)) selected.delete(option.value);
              else selected.add(option.value);
            } else {
              selected.clear();
              selected.add(option.value);
            }
            sync();
          };
          group.appendChild(button);
        }
        label.appendChild(group);
        getValue = () => type === 'multiselect' ? [...selected] : [...selected][0] || '';
        isEmpty = () => selected.size === 0;
      } else {
        let control;
        if (type === 'boolean') {
          control = document.createElement('input');
          control.type = 'checkbox';
        } else if (type === 'number') {
          control = document.createElement('input');
          control.type = 'number';
        } else if (type === 'textarea') {
          control = document.createElement('textarea');
          control.rows = 3;
        } else {
          control = document.createElement('input');
          control.type = 'text';
        }
        control.dataset.key = key;
        control.dataset.type = type;
        control.dataset.required = field.required ? '1' : '0';
        control.addEventListener('input', updateProgress);
        control.addEventListener('change', updateProgress);
        label.appendChild(control);
        getValue = () => {
          if (type === 'boolean') return control.checked;
          if (type === 'number') {
            if (control.value === '') return '';
            const number = Number(control.value);
            return Number.isFinite(number) ? number : NaN;
          }
          return control.value.trim();
        };
        isEmpty = () => {
          if (type === 'boolean') return false;
          return String(control.value || '').trim() === '';
        };
        const suggestions = (field.suggestions || (Array.isArray(field.options) ? field.options : []))
          .map(optionValue)
          .filter((option) => option.value);
        if (suggestions.length > 0) {
          const box = document.createElement('div');
          box.className = 'i-suggestions';
          for (const option of suggestions) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'i-suggestion';
            button.textContent = option.label;
            button.onclick = () => {
              control.value = option.value;
              control.dispatchEvent(new Event('input', { bubbles: true }));
            };
            box.appendChild(button);
          }
          label.appendChild(box);
        }
      }
      fieldBox.appendChild(label);
      controls.push({ field, key, getValue, isEmpty });
    }
    fieldBox.appendChild(progress);
    updateProgress();
    card.appendChild(fieldBox);
    const submit = document.createElement('button');
    submit.className = 'primary i-submit';
    submit.textContent = disabled ? '提交中…' : '提交回答';
    submit.disabled = disabled;
    submit.onclick = () => {
      const answers = {};
      let first = '';
      for (const { field, key, getValue: read, isEmpty: empty } of controls) {
        const value = read();
        if (value === null || value === undefined || (typeof value === 'number' && Number.isNaN(value))) {
          if (field.type === 'number' && field.required) return toast(`请输入有效数字：${field.title || key}`);
        }
        if (field.required && empty()) return toast(`请填写：${field.title || key}`);
        answers[key] = value;
        if (!first && !empty()) first = Array.isArray(value) ? value[0] || '' : String(value);
      }
      if (!first && controls.every(({ field }) => field.required)) {
        return toast('请填写回答');
      }
      respondInteraction(item, { kind: 'question', text: first, answers });
    };
    actions.appendChild(submit);
  }
  card.appendChild(actions);
  return card;
}

async function respondInteraction(item, body) {
  if (item.status === 'submitting') return;
  item.status = 'submitting';
  upsertInteraction(item);
  try {
    const data = await api(
      `/api/sessions/${encodeURIComponent(item.sessionId)}/interactions/${encodeURIComponent(item.id)}/respond`,
      { method: 'POST', body: JSON.stringify(body) },
    );
    if (data.interaction) upsertInteraction(data.interaction);
    else {
      item.status = 'resolved';
      upsertInteraction(item);
    }
  } catch (error) {
    item.status = 'failed';
    item.lastError = error.message;
    upsertInteraction(item);
    toast(error.message);
  }
}

function legacyInteraction(sessionId, kind, data) {
  if (!sessionId || !data) return;
  const externalId = kind === 'permission' ? data.permissionId : data.questionId;
  if (!externalId) return;
  const exists = [...state.interactions.values()].some(
    (item) => item.sessionId === sessionId && item.kind === kind && item.externalId === externalId,
  );
  if (exists) return;
  upsertInteraction({
    id: `legacy:${kind}:${sessionId}:${externalId}`,
    sessionId,
    channel: 'web',
    kind,
    externalId,
    source: 'local',
    status: 'pending',
    payload: data,
    attempts: 0,
    createdAt: Date.now(),
  });
}

function bufferSessionEvent(runtime, message) {
  if (!runtime || runtime.phase !== 'loading') return;
  runtime.pendingEvents.push(message);
  if (runtime.pendingEvents.length > MAX_PENDING_EVENTS) {
    runtime.pendingEvents = runtime.pendingEvents.slice(-Math.floor(MAX_PENDING_EVENTS * 0.75));
    // 丢弃过多事件后无法保证增量完整，标记一次全量校准。
    runtime.needsResync = true;
  }
}

function placeAssistantMessage(runtime, message, turnId) {
  // 插到本 turn 最后一条消息之后，而不是无条件 push：
  // 若 done 事件晚于下一 turn 的用户消息到达，直接 push 会把 assistant 排到用户消息后面。
  const currentIndex = runtime.messages.indexOf(message);
  if (currentIndex >= 0) runtime.messages.splice(currentIndex, 1);
  let insertAt = runtime.messages.length;
  for (let index = runtime.messages.length - 1; index >= 0; index -= 1) {
    if (runtime.messages[index].turnId === turnId) {
      insertAt = index + 1;
      break;
    }
  }
  runtime.messages.splice(insertAt, 0, message);
}

function upsertAssistantMessage(runtime, turnId, text, status, agent) {
  let target = runtime.messages.find((message) => message.role === 'assistant' && message.turnId === turnId);
  if (target) {
    target.content = text;
    target.status = status;
    if (agent) target.agent = agent;
    if (target.id) runtime.messageIndex.set(target.id, target);
    placeAssistantMessage(runtime, target, turnId);
    return { message: target, added: false };
  }
  target = {
    role: 'assistant',
    content: text,
    status,
    turnId,
    agent: agent || undefined,
    createdAt: Date.now(),
  };
  placeAssistantMessage(runtime, target, turnId);
  return { message: target, added: true };
}

// 只更新 session runtime，不触碰 DOM；所有会话（当前/非当前）共用同一套事件语义。
function applySessionEvent(runtime, message) {
  const change = { message, turnId: message.turnId || null, run: null, messageEntry: null, added: false };
  runtime.lastUpdatedAt = Number(message.at) || Date.now();
  switch (message.type) {
    case 'status': {
      const status = message.data?.status;
      if (status && runtime.detail) runtime.detail = { ...runtime.detail, status };
      break;
    }
    case 'session': {
      if (message.data?.deleted) {
        runtime.phase = 'idle';
        runtime.detail = null;
        runtime.messages = [];
        runtime.messageIndex.clear();
        runtime.messageEls.clear();
        runtime.assistantEls.clear();
        runtime.assistantRuns.clear();
        runtime.settledTurns.clear();
        change.deleted = true;
      } else if (message.data) {
        runtime.detail = { ...(runtime.detail || {}), ...message.data };
      }
      break;
    }
    case 'route': {
      if (message.turnId && message.data) runtime.routeByTurn.set(message.turnId, message.data);
      break;
    }
    case 'message': {
      if (message.data?.role === 'user') {
        // 服务端可能因为 append 到已有轮次而使用不同的 turnId；把本地乐观消息
        // 对齐到服务端 turnId，后续快照合并才能按 turnId 正确去重。
        const content = String(message.data.content ?? '');
        const serverTurnId = message.turnId || message.data.turnId;
        const pending = runtime.messages.find(
          (item) => item.role === 'user' && item.optimistic && item.content === content,
        );
        if (pending) {
          pending.optimistic = false;
          if (serverTurnId && pending.turnId !== serverTurnId) {
            const previousTurn = pending.turnId;
            pending.turnId = serverTurnId;
            if (previousTurn) {
              const oldKey = `${runtime.id}:${previousTurn}`;
              const el = state.userMessageEls.get(oldKey);
              if (el) {
                state.userMessageEls.delete(oldKey);
                state.userMessageEls.set(`${runtime.id}:${serverTurnId}`, el);
                el.dataset.turnId = serverTurnId;
              }
            }
          }
        }
        break;
      }
      if (message.data?.role !== 'peer') break;
      const id = message.data.id || message.data.replyId || message.id;
      const content = message.data.content || '';
      const turnId = message.turnId || message.data.turnId;
      if (id && runtime.messageIndex.has(id)) break;
      if (!id && runtime.messages.some((item) => item.role === 'peer' && item.content === content && item.turnId === turnId)) break;
      const entry = { id, role: 'peer', content, turnId, createdAt: Number(message.at) || Date.now() };
      runtime.messages.push(entry);
      if (id) runtime.messageIndex.set(id, entry);
      change.messageEntry = entry;
      break;
    }
    case 'chunk': {
      const turnId = message.turnId || runtime.activeTurnId;
      if (!turnId || runtime.settledTurns.has(turnId)) break;
      runtime.activeTurnId = turnId;
      change.turnId = turnId;
      const run = assistantRunFor(runtime, turnId, true);
      const kind = message.data?.kind;
      const text = message.data?.text || '';
      if (kind === 'reasoning') run.reasoning += text;
      else run.text += text;
      change.run = run;
      break;
    }
    case 'tool': {
      const turnId = message.turnId || runtime.activeTurnId;
      if (!turnId || runtime.settledTurns.has(turnId)) break;
      runtime.activeTurnId = turnId;
      change.turnId = turnId;
      const run = assistantRunFor(runtime, turnId, true);
      const toolId = message.data?.toolId;
      const existing = toolId ? run.tools.findIndex((tool) => tool.toolId === toolId) : -1;
      if (existing >= 0) run.tools[existing] = message.data;
      else run.tools.push(message.data);
      change.run = run;
      break;
    }
    case 'question': {
      if (message.data?.questionId === 'route') {
        const entry = {
          role: 'system',
          content: `需要指定执行者：${message.data.text || ''}`,
          createdAt: Number(message.at) || Date.now(),
        };
        runtime.messages.push(entry);
        change.messageEntry = entry;
      } else {
        legacyInteraction(runtime.id, 'question', message.data || {});
      }
      break;
    }
    case 'permission': {
      legacyInteraction(runtime.id, 'permission', message.data || {});
      break;
    }
    case 'done': {
      const turnId = message.turnId || runtime.activeTurnId;
      if (!turnId) break;
      runtime.activeTurnId = turnId;
      change.turnId = turnId;
      const run = assistantRunFor(runtime, turnId, true);
      const serverText = message.data?.text || '';
      if (serverText && serverText.length >= run.text.length) run.text = serverText;
      run.streaming = false;
      runtime.settledTurns.add(turnId);
      const agent = message.data?.agent || agentForTurn(turnId, runtime.id) || null;
      const result = upsertAssistantMessage(runtime, turnId, run.text, 'done', agent);
      change.added = result.added;
      change.run = run;
      if (agent?.key) {
        runtime.sessionAgents.set(agent.key, agent);
        const summary = runtime.sessionAgentSummaries.get(agent.key);
        runtime.sessionAgentSummaries.set(agent.key, {
          identity: agent,
          count: (summary?.count || 0) + (result.added ? 1 : 0),
        });
      }
      break;
    }
    case 'error': {
      const turnId = message.turnId || runtime.activeTurnId;
      if (turnId) {
        runtime.activeTurnId = turnId;
        change.turnId = turnId;
        const run = assistantRunFor(runtime, turnId, true);
        run.streaming = false;
        runtime.settledTurns.add(turnId);
        if (run.text) {
          upsertAssistantMessage(runtime, turnId, run.text, 'error', message.data?.agent || agentForTurn(turnId, runtime.id));
        }
        change.run = run;
      }
      const entry = {
        role: 'error',
        content: message.data?.message || 'error',
        createdAt: Number(message.at) || Date.now(),
      };
      runtime.messages.push(entry);
      change.messageEntry = entry;
      break;
    }
    case 'goal': {
      const goal = message.data?.goal || null;
      runtime.goal = goal;
      change.goal = goal;
      change.goalEvent = message.event || '';
      const entry = message.data?.message;
      if (entry?.id && !runtime.messageIndex.has(entry.id)) {
        const item = {
          id: entry.id,
          role: entry.role || 'system',
          content: entry.content || '',
          turnId: entry.turnId,
          createdAt: Number(entry.createdAt) || Number(message.at) || Date.now(),
        };
        runtime.messages.push(item);
        runtime.messageIndex.set(item.id, item);
        change.messageEntry = item;
        change.added = true;
      }
      break;
    }
    default:
      break;
  }
  return change;
}

// 只渲染 displayedSessionId 的会话；非当前会话只更新 runtime 缓存。
function renderSessionEvent(runtime, change) {
  if (!runtime || runtime.id !== state.displayedSessionId) return;
  syncViewFromRuntime(runtime);
  const message = change.message;
  switch (message.type) {
    case 'status': {
      const status = message.data?.status;
      applySessionMode();
      setChatSub(status);
      if (status === 'queued') {
        setUserMessageStatus(runtime, message.turnId, '已排队，等待当前轮结束', 'muted');
      } else if (status === 'running') {
        if (message.data?.stage === 'agent-recovered') {
          toast('Agent 会话已恢复，已重新关联当前 X 会话');
        }
        setUserMessageStatus(
          runtime,
          message.turnId,
          message.data?.stage === 'appended' ? '已追加到当前轮' : '已发送，Agent 处理中',
          'active',
        );
      } else if (status === 'waiting') {
        setUserMessageStatus(runtime, message.turnId, '等待你的操作', 'warn');
      } else if (status === 'done') {
        setUserMessageStatus(runtime, message.turnId, '已完成', 'ok');
      } else if (status === 'error') {
        setUserMessageStatus(runtime, message.turnId, '执行失败', 'error');
      }
      if (status === 'done' || status === 'error' || status === 'frozen') {
        scheduleSessionsRefresh();
        scheduleBindingsRefresh();
      }
      break;
    }
    case 'session': {
      if (change.deleted) break;
      if (message.data?.title) $('chatTitle').textContent = message.data.title;
      if (typeof message.data?.target === 'string') {
        renderTargetOptions(state.capabilities);
        $('target').value = preferredTarget(runtime.id);
      }
      applySessionMode();
      scheduleSessionsRefresh();
      scheduleBindingsRefresh();
      break;
    }
    case 'route': {
      showRoute(message.data);
      const kind = message.data?.kind;
      setUserMessageStatus(
        runtime,
        message.turnId,
        kind === 'peer' ? '已路由到对端，等待 Agent 接收' : kind === 'local' ? '已路由到本机 Agent' : '路由失败',
        kind === 'user' ? 'error' : 'active',
      );
      break;
    }
    case 'message': {
      if (change.messageEntry) {
        appendMessage(change.messageEntry.role, change.messageEntry.content, {
          createdAt: change.messageEntry.createdAt,
          sessionId: runtime.id,
          messageId: change.messageEntry.id,
          turnId: change.messageEntry.turnId,
          history: true,
        });
      }
      scheduleSessionsRefresh();
      break;
    }
    case 'chunk': {
      if (change.turnId) renderAssistantChunk(runtime, change.turnId, message.data?.kind);
      break;
    }
    case 'tool': {
      if (change.turnId) renderAssistantTool(runtime, change.turnId);
      break;
    }
    case 'question': {
      if (change.messageEntry) {
        appendMessage('system', change.messageEntry.content, { sessionId: runtime.id });
      } else {
        renderInteractions();
      }
      break;
    }
    case 'permission': {
      renderInteractions();
      break;
    }
    case 'done': {
      setUserMessageStatus(runtime, message.turnId, '已完成', 'ok');
      const turnId = change.turnId;
      const run = change.run;
      if (run && turnId) {
        const el = ensureAssistant(runtime, turnId);
        if (el) {
          applyAgentColor(el, agentForTurn(turnId, runtime.id));
          run.streaming = false;
          flushAssistantRender(el, run);
          updateProcessSummary(el, true);
          el.classList.remove('streaming');
          runtime.assistantEls.set(turnId, el);
          // 只在「本 turn 的最后一条消息」之后落位：
          // 同 turn 的追加提问要排在 assistant 之前；
          // 但后续 turn 的用户消息不能被 assistant 越过（否则会出现 user/assistant 乱序）。
          placeAssistantInTurn(el, turnId);
        }
        runtime.assistantRuns.delete(assistantKey(runtime.id, turnId));
      }
      scrollMessagesToBottom();
      renderSessions();
      scheduleSessionsRefresh();
      break;
    }
    case 'error': {
      const turnId = change.turnId;
      if (change.run && turnId) {
        const el = ensureAssistant(runtime, turnId);
        if (el) {
          el.classList.remove('streaming');
          updateProcessSummary(el, true);
        }
        runtime.assistantRuns.delete(assistantKey(runtime.id, turnId));
      }
      setUserMessageStatus(runtime, message.turnId, `失败：${message.data?.message || 'error'}`, 'error');
      if (change.messageEntry) {
        appendMessage('error', change.messageEntry.content, { sessionId: runtime.id });
      }
      scheduleSessionsRefresh();
      break;
    }
    case 'goal': {
      if (message.event === 'started') hideGoalHistory();
      renderGoalBar(runtime);
      applySessionMode();
      if (change.messageEntry) {
        appendMessage(change.messageEntry.role || 'system', change.messageEntry.content, {
          createdAt: change.messageEntry.createdAt,
          sessionId: runtime.id,
          messageId: change.messageEntry.id,
          turnId: change.messageEntry.turnId,
          history: true,
        });
        scrollMessagesToBottom();
      }
      break;
    }
    default:
      break;
  }
  // 流式增量事件不需要重建 messageIndex，避免每个 token 做 O(n) 扫描。
  if (message.type === 'chunk' || message.type === 'tool') {
    if (runtime.id === state.displayedSessionId) {
      runtime.stickToBottom = state.stickToBottom;
      runtime.scrollTop = messagesEl.scrollTop;
    }
    runtime.lastUpdatedAt = Date.now();
  } else {
    persistRuntimeView(runtime);
  }
}

function handleMessage(message) {
  if (message.type === 'interaction.snapshot') {
    const activeIds = new Set();
    for (const item of message.interactions || []) {
      if (!item || !item.id) continue;
      activeIds.add(item.id);
      upsertInteraction(item, false);
    }
    for (const [id, item] of [...state.interactions]) {
      if (!activeIds.has(id) && !String(id).startsWith('legacy:')) state.interactions.delete(id);
    }
    renderInteractions();
    renderSessions();
    return;
  }
  if (typeof message.type === 'string' && message.type.startsWith('interaction.')) {
    if (message.data?.interaction) upsertInteraction(message.data.interaction);
    return;
  }
  if (message.type === 'hello') {
    state.nodeId = String(message.nodeId || '');
    $('nodeInfo').textContent = `${message.nodeId} · ${(message.capabilities || []).filter((c) => c.source === 'local').length} agents · ${(message.peers || []).length} peers`;
    renderCapabilities(message.capabilities || []);
    recolorAgentMessages();
    renderSessions();
    return;
  }
  if (message.type === 'session_created') {
    if (!state.desiredSessionId) void selectSession(message.session.id);
    scheduleSessionsRefresh();
    return;
  }
  if (message.type === 'pong') return;
  if (message.type === 'error' && !message.sessionId) {
    toast(message.error || 'error');
    return;
  }
  if (!message.sessionId) return;

  if (message.type === 'chunk' || message.type === 'tool' || message.type === 'route'
    || message.type === 'done' || message.type === 'error' || message.type === 'status') {
    pulseSidebarCanvas(message.type);
  }

  const runtime = runtimeFor(message.sessionId);
  // 会话删除：清理 runtime / 缓存 / 进行中的请求。
  if (message.type === 'session' && message.data?.deleted) {
    const wasActive = state.displayedSessionId === message.sessionId || state.desiredSessionId === message.sessionId;
    abortSessionRequests(message.sessionId);
    state.sessionRuntime.delete(message.sessionId);
    state.messageCache.delete(message.sessionId);
    if (wasActive) clearChat();
    scheduleSessionsRefresh();
    return;
  }
  // 加载期间所有目标会话事件先缓冲，快照渲染后统一 drain。
  if (runtime.phase === 'loading') {
    bufferSessionEvent(runtime, message);
    return;
  }
  const change = applySessionEvent(runtime, message);
  renderSessionEvent(runtime, change);
  if (message.type === 'status' || message.type === 'done' || message.type === 'session' || message.type === 'message' || message.type === 'error') {
    scheduleSessionsRefresh();
  }
}

function targetValue(entry) {
  return entry.source === 'local'
    ? `local:${encodeURIComponent(entry.agentId)}`
    : entry.peerId && entry.agentId
      ? `peer:${encodeURIComponent(entry.peerId)}/${encodeURIComponent(entry.agentId)}`
      : entry.peerId
        ? `peer:${encodeURIComponent(entry.peerId)}`
        : '';
}

function defaultTarget(entries = state.capabilities) {
  const local = entries.find((entry) => entry.source === 'local' && entry.agentId);
  return local ? targetValue(local) : '';
}

function preferredTarget(sessionId) {
  if (!sessionId) return defaultTarget();
  if (state.currentSession?.id === sessionId && typeof state.currentSession.target === 'string') {
    return state.currentSession.target;
  }
  if (state.targetBySession.has(sessionId)) return state.targetBySession.get(sessionId) || '';
  return defaultTarget();
}

function syncMobileAgentList() {
  const list = $('mobileAgentList');
  const select = $('target');
  if (!list || !select) return;
  list.innerHTML = '';
  for (const option of [...select.options]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `mobile-agent-option${option.value === select.value ? ' active' : ''}`;
    const label = document.createElement('span');
    label.className = 'agent-option-label';
    label.textContent = option.textContent || option.value || '自动选择';
    const check = document.createElement('span');
    check.className = 'agent-option-check';
    check.textContent = option.value === select.value ? '✓' : '';
    button.append(label, check);
    button.onclick = () => {
      select.value = option.value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      closeMobileAgentSheet();
    };
    list.appendChild(button);
  }
}

function openMobileAgentSheet() {
  syncMobileAgentList();
  $('mobileAgentSheet').classList.remove('hidden');
}

function closeMobileAgentSheet() {
  $('mobileAgentSheet')?.classList.add('hidden');
}

function syncTargetPickerState() {
  const select = $('target');
  const button = $('targetPickerBtn');
  if (!select || !button) return;
  button.disabled = select.disabled;
  if (select.disabled) closeTargetPicker();
}

function renderTargetPickerMenu() {
  const select = $('target');
  const menu = $('targetPickerMenu');
  const label = $('targetPickerLabel');
  if (!select || !menu || !label) return;
  const selected = select.selectedOptions[0];
  label.textContent = selected?.textContent || '自动选择';
  menu.innerHTML = '';
  for (const option of [...select.options]) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = `target-picker-option${option.value === select.value ? ' active' : ''}`;
    const text = document.createElement('span');
    text.className = 'target-option-label';
    text.textContent = option.textContent || option.value || '自动选择';
    const check = document.createElement('span');
    check.className = 'target-option-check';
    check.textContent = option.value === select.value ? '✓' : '';
    item.append(text, check);
    item.onclick = () => {
      select.value = option.value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      closeTargetPicker();
    };
    menu.appendChild(item);
  }
  syncTargetPickerState();
}

function syncTargetPicker() {
  renderTargetPickerMenu();
}

function openTargetPicker() {
  const button = $('targetPickerBtn');
  const menu = $('targetPickerMenu');
  if (!button || !menu || button.disabled) return;
  menu.classList.remove('hidden');
  button.setAttribute('aria-expanded', 'true');
}

function closeTargetPicker() {
  const button = $('targetPickerBtn');
  const menu = $('targetPickerMenu');
  if (!button || !menu) return;
  menu.classList.add('hidden');
  button.setAttribute('aria-expanded', 'false');
}

function renderTargetOptions(entries) {
  const select = $('target');
  const preferred = preferredTarget(state.currentSessionId);
  select.innerHTML = '';
  const seen = new Set();
  for (const entry of entries) {
    const value = targetValue(entry);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    const option = document.createElement('option');
    option.value = value;
    option.textContent = entry.source === 'local'
      ? `${entry.agentId} · ${(entry.tags || []).join(', ') || 'local'}`
      : `${entry.peerId} · ${entry.agentId || '?'} · ${(entry.tags || []).join(', ') || 'remote'}`;
    select.appendChild(option);
  }
  if (preferred && !seen.has(preferred)) {
    const option = document.createElement('option');
    option.value = preferred;
    option.textContent = `${preferred} · 当前不可用`;
    select.appendChild(option);
    seen.add(preferred);
  }
  const auto = document.createElement('option');
  auto.value = '';
  auto.textContent = '自动选择';
  select.appendChild(auto);
  select.value = preferred;
  syncMobileAgentList();
  syncTargetPicker();
}

function renderCapabilities(entries) {
  state.capabilities = entries;
  syncSidebarCanvasStats();
  renderTargetOptions(entries);
  const box = $('capabilities');
  box.innerHTML = '';
  if (!entries.length) {
    box.innerHTML = '<div class="cap-item">暂无已注册 agent</div>';
    return;
  }
  for (const entry of entries) {
    const cls = entry.status === 'healthy' ? 'ok' : entry.status === 'degraded' ? 'deg' : 'bad';
    const el = document.createElement('div');
    el.className = 'cap-item';
    el.innerHTML = `
      <div class="cap-head">
        <span><span class="dot ${cls}"></span>${escapeHtml(entry.agentId)}</span>
        <span class="tags">${entry.source === 'peer' ? 'peer:' + escapeHtml(entry.peerId || '') : 'local'}</span>
      </div>
      <div class="tags">${(entry.tags || []).join(' · ') || 'no tags'}${entry.model ? ' · ' + escapeHtml(entry.model) : ''}</div>`;
    box.appendChild(el);
  }
}

let editingSessionTitle = false;

function resetSessionTitleEditor() {
  editingSessionTitle = false;
  $('chatTitleInput').classList.add('hidden');
  $('chatTitle').classList.remove('hidden');
  $('renameSessionBtn').textContent = '重命名';
}

function beginSessionRename() {
  if (!state.currentSessionId) return;
  editingSessionTitle = true;
  $('chatTitleInput').value = state.currentSession?.title || '';
  $('chatTitle').classList.add('hidden');
  $('chatTitleInput').classList.remove('hidden');
  $('renameSessionBtn').textContent = '保存';
  $('chatTitleInput').focus();
  $('chatTitleInput').select();
}

async function commitSessionRename() {
  if (!editingSessionTitle || !state.currentSessionId) return;
  const title = $('chatTitleInput').value.trim();
  if (!title) return toast('会话名称不能为空');
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(state.currentSessionId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    });
    state.currentSession = data.session;
    $('chatTitle').textContent = data.session.title || state.currentSessionId;
    resetSessionTitleEditor();
    await refreshSessions();
    toast('会话名称已更新');
  } catch (error) {
    toast(error.message);
  }
}


async function createSession() {
  if (state.sessionScope === 'remote') {
    toast('远端接入会话不能手动新建');
    return;
  }
  try {
    const data = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ title: '新会话' }) });
    await selectSession(data.session.id);
    scheduleSessionsRefresh();
  } catch (error) {
    toast(error.message);
  }
}

async function verifyToken(token) {
  const response = await fetch('/api/auth/session', {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || (response.status === 401 ? '登录已失效' : `验证失败（HTTP ${response.status}）`));
  }
  const data = await response.json().catch(() => ({}));
  if (data.expiresAt) storageSet('x-token-expires', String(data.expiresAt));
  else storageRemove('x-token-expires');
  return data;
}

$('renameSessionBtn').onclick = () => {
  if (editingSessionTitle) void commitSessionRename();
  else beginSessionRename();
};
$('chatTitleInput').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    void commitSessionRename();
  } else if (event.key === 'Escape') {
    event.preventDefault();
    resetSessionTitleEditor();
  }
});
$('copySessionId').onclick = async () => {
  const value = $('chatSessionId').textContent.trim();
  if (!value || value === '-') return;
  try {
    await navigator.clipboard.writeText(value);
    toast('Session ID 已复制');
  } catch {
    toast('复制失败，请手动选中');
  }
};
$('targetPickerBtn').onclick = () => {
  if ($('targetPickerMenu').classList.contains('hidden')) openTargetPicker();
  else closeTargetPicker();
};
document.addEventListener('click', (event) => {
  if (event.target.closest('#targetPicker')) return;
  closeTargetPicker();
});
$('mobileAgentBtn').onclick = openMobileAgentSheet;
$('mobileAgentBackdrop').onclick = closeMobileAgentSheet;
$('closeMobileAgent').onclick = closeMobileAgentSheet;
$('mobileSessionDetails').onclick = () => {
  closeMobileAgentSheet();
  setSidebarOpen(true);
};
$('sidebarToggle').onclick = () => setSidebarOpen(!document.body.classList.contains('sidebar-open'));
$('sidebarBackdrop').onclick = () => setSidebarOpen(false);
window.addEventListener('resize', () => {
  if (window.innerWidth > 860) setSidebarOpen(false);
});

for (const button of document.querySelectorAll('.session-scope-tabs button')) {
  button.setAttribute('aria-selected', button.classList.contains('active') ? 'true' : 'false');
  button.onclick = () => {
    state.sessionScope = button.dataset.scope;
    for (const item of document.querySelectorAll('.session-scope-tabs button')) {
      item.classList.toggle('active', item === button);
      item.setAttribute('aria-selected', item === button ? 'true' : 'false');
    }
    applySessionMode();
    scheduleSessionsRefresh(0);
    // 小屏切换范围后收起侧栏，直接回到会话列表。
    if (window.innerWidth <= 860) setSidebarOpen(false);
  };
}

$('cancelBtn').onclick = () => {
  if (!state.currentSessionId || state.currentSession?.status === 'frozen') return;
  send({ type: 'cancel', sessionId: state.currentSessionId });
};

$('bindingRefresh')?.addEventListener('click', () => {
  if (state.currentSessionId) void loadBindings(state.currentSessionId).catch((error) => toast(error.message));
});

async function submitMessage(mode = 'queue') {
  if (state.currentSession?.status === 'frozen') return toast('远端会话已删除，仅可删除本地副本');
  const input = $('input');
  const text = input.value.trim();
  if (!text) return;
  let sessionId = state.currentSessionId;
  if (state.currentSession?.channel === 'peer') {
    if (state.currentSession?.status === 'frozen') return toast('远端会话已删除，仅可删除本地副本');
    send({ type: 'manual_reply', sessionId, text });
    clearComposerInput();
    return;
  }
  if (!sessionId) {
    if (mode === 'append') return toast('当前没有执行中的轮次');
    try {
      const data = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ title: text.slice(0, 40) }) });
      sessionId = data.session.id;
      await selectSession(sessionId);
    } catch (error) {
      toast(error.message);
      return;
    }
  }
  const activeGoal = currentGoalForSession(sessionId);
  if (state.goalMode) {
    const goalText = state.quote ? quotePrompt(state.quote, text) : text;
    const subgoalsEnabled = state.goalOptions?.subgoals?.enabled !== false;
    const decompose = subgoalsEnabled && Boolean($('splitGoal')?.checked);
    const memberIds = inspectorEnabled() ? (state.inspectorIds || []) : undefined;
    const sent = send({ type: 'goal_start', sessionId, goal: goalText, decompose, memberIds });
    if (!sent) return;
    setGoalMode(false);
    clearQuote();
    clearComposerInput();
    return;
  }
  if (activeGoal && isGoalActive(activeGoal)) {
    const sent = send({ type: 'goal_supplement', goalId: activeGoal.id, text });
    if (!sent) return;
    appendOptimisticGoalMessage(sessionId, text, '已记录补充，下一轮纳入');
    clearQuote();
    clearComposerInput();
    return;
  }
  // While a turn is running, a normal follow-up should reach the same
  // execution immediately instead of being silently queued behind it.
  const effectiveMode = mode === 'append' ||
    (mode === 'queue' && state.currentSession?.status === 'running')
    ? 'append'
    : mode;
  if (effectiveMode === 'append' && state.currentSession?.status !== 'running') {
    return toast('当前没有执行中的轮次');
  }
  const runtime = runtimeFor(sessionId);
  const turnId = effectiveMode === 'append'
    ? state.currentSession?.turnId || runtime?.activeTurnId || randomId()
    : randomId();
  const target = $('target').value.trim();
  const outgoingText = state.quote ? quotePrompt(state.quote, text) : text;
  const sent = send({
    type: 'message',
    sessionId,
    text: outgoingText,
    target,
    mode: effectiveMode,
    turnId,
  });
  if (!sent) return;
  const createdAt = Date.now();
  const statusText = effectiveMode === 'append' ? '已追加到当前轮' : '已提交';
  const assistantEl = effectiveMode === 'append'
    ? runtime?.assistantEls.get(turnId) || runtime?.assistantEls.get(runtime?.activeTurnId || '') || null
    : null;
  appendMessage('user', outgoingText, {
    sessionId,
    turnId,
    createdAt,
    status: statusText,
    beforeEl: assistantEl,
  });
  if (runtime) {
    // 乐观消息也进入 runtime，后续快照合并时按 turnId + 内容去重。
    const entry = { role: 'user', content: outgoingText, turnId, createdAt, status: statusText, optimistic: true };
    const assistantIndex = runtime.messages.findIndex(
      (message) => message.role === 'assistant' && message.turnId === turnId,
    );
    // 追加提问始终排在当前 agent 回复之前，和服务端展示顺序保持一致。
    if (assistantIndex >= 0) runtime.messages.splice(assistantIndex, 0, entry);
    else runtime.messages.push(entry);
    if (effectiveMode !== 'append') runtime.activeTurnId = turnId;
  }
  scrollMessagesToBottom(true);
  $('routeInfo').classList.add('hidden');
  clearQuote();
  clearComposerInput();
}

$('composer').onsubmit = async (event) => {
  event.preventDefault();
  const action = composerActionMode();
  if (action === 'abort') {
    abortCurrentTurn();
    return;
  }
  if (action === 'disabled') return;
  await submitMessage('queue');
};

$('goalBtn').onclick = () => setGoalMode(!state.goalMode);

$('inspectorBtn').onclick = (event) => {
  event.stopPropagation();
  if (!inspectorEnabled()) return;
  toggleInspectorPanel();
};

document.addEventListener('click', (event) => {
  if (event.target.closest?.('.inspector-wrap')) return;
  toggleInspectorPanel(false);
});

$('goalDetailsBtn').onclick = () => void toggleGoalDetails();

$('goalHistoryBtn').onclick = () => void toggleGoalHistory();

document.addEventListener('click', (event) => {
  if (event.target.closest?.('.goal-history-wrap')) return;
  hideGoalHistory();
});

$('goalResumeBtn').onclick = () => {
  const goal = currentGoalForSession(state.currentSessionId);
  if (!goal?.id) return;
  send({ type: 'goal_resume', goalId: goal.id });
};

$('goalSkipBtn').onclick = () => {
  const goal = currentGoalForSession(state.currentSessionId);
  if (!goal?.id || !canSkipGoalSubgoal(goal)) return;
  const subgoal = currentSubgoalOf(goal);
  if (!subgoal?.id) return;
  if (!confirm(`跳过子目标 ${subgoal.seq}：${subgoal.title || ''}？后续子目标会继续执行。`)) return;
  send({ type: 'goal_subgoal_skip', goalId: goal.id, subgoalId: subgoal.id });
};

$('goalSkipGoalBtn').onclick = () => {
  const goal = currentGoalForSession(state.currentSessionId);
  if (!goal?.id || !isGoalActive(goal)) return;
  if (!confirm('跳过当前目标？已产生的最佳结果会保留，之后可以直接发送下一个目标。')) return;
  send({ type: 'goal_skip', goalId: goal.id });
};

$('goalCancelBtn').onclick = () => {
  const goal = currentGoalForSession(state.currentSessionId);
  if (!goal?.id) return;
  if (!confirm('取消当前目标？已产生的最佳结果会保留。')) return;
  send({ type: 'goal_cancel', goalId: goal.id });
};

$('cancelQuote').onclick = clearQuote;

function currentTargetIdentity() {
  const raw = $('target').value.trim();
  if (!raw) return null;
  const colon = raw.indexOf(':');
  if (colon < 0) return null;
  const scope = raw.slice(0, colon);
  const rest = raw.slice(colon + 1);
  try {
    if (scope === 'local') {
      const agentId = decodeURIComponent(rest);
      return agentId ? { scope: 'local', agentId } : null;
    }
    if (scope === 'peer') {
      const slash = rest.indexOf('/');
      const peerId = decodeURIComponent(slash >= 0 ? rest.slice(0, slash) : rest);
      const agentId = slash >= 0 ? decodeURIComponent(rest.slice(slash + 1)) : '';
      return peerId && agentId ? { scope: 'peer', peerId, agentId } : null;
    }
  } catch {
    return null;
  }
  return null;
}

function sameTargetAgent(identity, target) {
  if (!identity || !target) return false;
  if (target.scope === 'local') return identity.scope === 'local' && identity.agentId === target.agentId;
  return identity.scope === 'peer' && identity.peerId === target.peerId && identity.agentId === target.agentId;
}

function mentionCandidates(query) {
  const target = currentTargetIdentity();
  const agents = new Map();
  for (const [key, summary] of state.sessionAgentSummaries) {
    agents.set(key, { identity: summary.identity, count: summary.count });
  }
  if (agents.size === 0) {
    for (const message of state.sessionMessages) {
      if (message.role !== 'assistant' || !message.agent?.key) continue;
      const entry = agents.get(message.agent.key) || { identity: message.agent, count: 0 };
      entry.count += 1;
      agents.set(message.agent.key, entry);
    }
  }
  for (const [key, identity] of state.sessionAgents) {
    if (!agents.has(key)) agents.set(key, { identity, count: 0 });
  }
  const needle = query.toLowerCase();
  return [...agents.values()]
    .filter(({ identity }) => !sameTargetAgent(identity, target))
    .filter(({ identity }) => {
      return agentLabel(identity).toLowerCase().includes(needle)
        || identity.agentId.toLowerCase().includes(needle)
        || (identity.peerName || '').toLowerCase().includes(needle);
    })
    .sort((a, b) => agentLabel(a.identity).localeCompare(agentLabel(b.identity)))
    .map(({ identity, count }) => ({ identity, count, label: agentLabel(identity) }));
}

function parseMentionInput() {
  const input = $('input');
  const caret = input.selectionStart ?? input.value.length;
  const before = input.value.slice(0, caret);
  const match = before.match(/(^|\s)@([^\s@]*)$/);
  if (!match) return null;
  const query = match[2];
  return {
    query,
    start: caret - query.length - 1,
    end: caret,
  };
}

function closeMentionPanel() {
  state.mention = null;
  $('mentionPanel').classList.add('hidden');
  $('mentionPanel').innerHTML = '';
}

function renderMentionPanel() {
  const panel = $('mentionPanel');
  const mention = state.mention;
  if (!mention || mention.candidates.length === 0) {
    closeMentionPanel();
    return;
  }
  panel.innerHTML = '';
  mention.candidates.forEach((candidate, index) => {
    const item = document.createElement('div');
    item.className = `mention-item${index === mention.index ? ' active' : ''}`;
    const name = document.createElement('span');
    name.textContent = `@${candidate.label}`;
    const count = document.createElement('span');
    count.className = 'mention-count';
    count.textContent = `${candidate.count} 条回复`;
    item.append(name, count);
    item.addEventListener('mousedown', (event) => {
      event.preventDefault();
      void selectMention(candidate.identity);
    });
    panel.appendChild(item);
  });
  panel.classList.remove('hidden');
}

function updateMentionPanel() {
  const parsed = parseMentionInput();
  if (!parsed) {
    closeMentionPanel();
    return;
  }
  const candidates = mentionCandidates(parsed.query);
  if (candidates.length === 0) {
    closeMentionPanel();
    return;
  }
  const previous = state.mention;
  const index = previous ? Math.min(previous.index, candidates.length - 1) : 0;
  state.mention = { ...parsed, candidates, index };
  renderMentionPanel();
}

async function selectMention(identity) {
  const mention = state.mention;
  const input = $('input');
  const sessionId = state.currentSessionId;
  if (!mention || !identity || !sessionId) return;
  const value = input.value;
  input.value = value.slice(0, mention.start) + value.slice(mention.end);
  input.setSelectionRange(mention.start, mention.start);
  closeMentionPanel();
  let messages = [];
  try {
    const data = await sessionRequest(sessionId, `agent-messages:${identity.key}`, (signal) => api(
      `/api/sessions/${encodeURIComponent(sessionId)}/agent-messages?agentKey=${encodeURIComponent(identity.key)}&limit=100`,
      { signal },
    ));
    messages = data.messages || [];
  } catch (error) {
    if (error.name === 'AbortError' || state.desiredSessionId !== sessionId) return;
    messages = state.sessionMessages.filter((message) => message.role === 'assistant' && message.agent?.key === identity.key);
  }
  if (state.desiredSessionId !== sessionId) return;
  const history = messages
    .map((message, index) => {
      const time = message.createdAt ? new Date(message.createdAt).toLocaleString('zh-CN', { hour12: false }) : '-';
      const agent = message.agent || identity;
      return `#${index + 1} [${time} · assistant · ${agentLabel(agent)}]\n${message.content}`;
    })
    .join('\n\n');
  const label = agentLabel(identity);
  if (!history) {
    toast(`Agent ${label} 暂无历史回复`);
    input.focus();
    return;
  }
  setQuote(`【引用 Agent 历史】\nAgent: ${label}\n\n${history}`, `引用 ${label}`);
  input.focus();
}

function mentionKeydown(event) {
  if (!state.mention) return false;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    const count = state.mention.candidates.length;
    state.mention.index = (state.mention.index + delta + count) % count;
    renderMentionPanel();
    return true;
  }
  if (event.key === 'Enter') {
    event.preventDefault();
    void selectMention(state.mention.candidates[state.mention.index].identity);
    return true;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    closeMentionPanel();
    return true;
  }
  return false;
}

$('input').addEventListener('input', updateMentionPanel);

function resizeComposerInput() {
  const input = $('input');
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
}

$('input').addEventListener('input', resizeComposerInput);
$('input').addEventListener('input', updateComposerAction);


$('input').addEventListener('keydown', (event) => {
  if (mentionKeydown(event)) return;
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    if ($('input').value.trim() && state.currentSession?.status === 'running') void submitMessage('append');
    else $('composer').requestSubmit();
    return;
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    $('composer').requestSubmit();
  }
});

$('target').addEventListener('change', async () => {
  if (!state.currentSessionId) return;
  const sessionId = state.currentSessionId;
  const target = $('target').value.trim();
  const previous = preferredTarget(sessionId);
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ target }),
    });
    state.currentSession = data.session;
    state.targetBySession.delete(sessionId);
    persistTargets();
    renderTargetOptions(state.capabilities);
    $('target').value = preferredTarget(sessionId);
    syncMobileAgentList();
    syncTargetPicker();
  } catch (error) {
    $('target').value = previous;
    syncMobileAgentList();
    syncTargetPicker();
    toast(error.message);
  }
});

window.addEventListener('storage', (event) => {
  if (event.key === 'x-token') {
    const next = event.newValue || '';
    if (!next) {
      if (!state.redirecting) {
        state.manualClose = true;
        state.token = '';
        location.replace('/');
      }
      return;
    }
    if (next !== state.token) location.reload();
    return;
  }
  if (event.key === 'x-token-expires') {
    scheduleWebExpiry();
  }
});

let webExpiryTimer = null;
function scheduleWebExpiry() {
  if (webExpiryTimer) clearTimeout(webExpiryTimer);
  const expiresAt = Number(storageGet('x-token-expires') || 0);
  if (!expiresAt) return;
  const delay = expiresAt - Date.now();
  if (delay <= 0) {
    expireWebSession();
    return;
  }
  webExpiryTimer = setTimeout(scheduleWebExpiry, Math.min(delay, 2_147_000_000));
  webExpiryTimer.unref?.();
}

$('sessionMoreBtn').onclick = openSessionSheet;
$('closeSessionSheet').onclick = closeSessionSheet;
$('sessionSheetBackdrop').onclick = closeSessionSheet;
window.addEventListener('resize', updateSessionMoreButton);

async function checkWebSession() {
  if (state.redirecting || !state.token) return;
  if (webTokenExpired()) {
    expireWebSession();
    return;
  }
  try {
    const response = await fetch('/api/auth/session', {
      headers: { authorization: `Bearer ${state.token}` },
    });
    if (response.status === 401) {
      expireWebSession();
      return;
    }
    if (!response.ok) return;
    const data = await response.json().catch(() => ({}));
    if (data.expiresAt) storageSet('x-token-expires', String(data.expiresAt));
    else storageRemove('x-token-expires');
    scheduleWebExpiry();
  } catch {
    // Network errors are handled by the WebSocket reconnect loop.
  }
}

async function boot() {
  if (!state.token) {
    location.replace('/');
    return;
  }
  if (webTokenExpired()) {
    expireWebSession();
    return;
  }
  try {
    await verifyToken(state.token);
  } catch {
    expireWebSession();
    return;
  }
  scheduleWebExpiry();
  // 先建立 WebSocket/加载会话，再后台读取目标配置；避免配置请求慢时
  // 阻塞 connect，导致移动端会话列表迟迟不出现。
  connect();
  void loadGoalOptions();
  setInterval(() => { void checkWebSession(); }, 60_000);
}

updateComposerAction();

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void checkWebSession();
});
window.addEventListener('focus', () => { void checkWebSession(); });

void boot();
