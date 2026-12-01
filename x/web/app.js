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

const state = {
  token: storageGet('x-token'),
  redirecting: false,
  interactions: new Map(),
  targetBySession: loadTargetBySession(),
  seenBySession: loadSeenBySession(),
  seenInitialized: false,
  ws: null,
  nodeId: '',
  currentSessionId: null,
  currentSession: null,
  sessionLoadToken: 0,
  sessionLoadingId: null,
  lastSessionLoadId: null,
  lastSessionLoadAt: 0,
  sessionAbortController: null,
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
  assistantTurnId: null,
  assistantEl: null,
  assistantText: '',
  stickToBottom: true,
  userMessageEls: new Map(),
  quote: null,
  reconnectTimer: null,
  manualClose: false,
};

const $ = (id) => document.getElementById(id);
const messagesEl = $('messages');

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

function inlineMarkdown(raw) {
  const code = [];
  const links = [];
  let text = escapeHtml(raw);
  text = text.replace(/`([^`\n]+)`/g, (_, value) => {
    const token = `\u0000${code.length}\u0000`;
    code.push(`<code>${value}</code>`);
    return token;
  });
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (match, label, url) => {
    const normalized = url.replace(/&amp;/g, '&');
    if (!/^(https?:\/\/|mailto:|\/|#)/i.test(normalized)) return match;
    const token = `\u0001${links.length}\u0001`;
    links.push(`<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`);
    return token;
  });
  text = text.replace(/(^|[\s(（])((?:https?:\/\/|www\.)[^\s<（()）]+)/gi, (_, prefix, rawUrl) => {
    let url = rawUrl;
    let trailing = '';
    while (/[.,;:!?，。；：！？）)]$/.test(url)) {
      trailing = url.slice(-1) + trailing;
      url = url.slice(0, -1);
    }
    if (!url) return _;
    const href = /^www\./i.test(url) ? `http://${url}` : url;
    return `${prefix}<a href="${href}" target="_blank" rel="noopener noreferrer">${url}</a>${trailing}`;
  });
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  text = text.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  text = text.replace(/\u0000(\d+)\u0000/g, (_, index) => code[Number(index)]);
  text = text.replace(/\u0001(\d+)\u0001/g, (_, index) => links[Number(index)] || '');
  return text;
}

function splitTableRow(line) {
  let text = String(line ?? '').trim();
  if (text.startsWith('|')) text = text.slice(1);
  if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1);
  const cells = [];
  let cell = '';
  let inCode = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '`') {
      inCode = !inCode;
      cell += ch;
      continue;
    }
    if (ch === '\\' && text[i + 1] === '|') {
      cell += '|';
      i += 1;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(cell.trim());
      cell = '';
      continue;
    }
    cell += ch;
  }
  cells.push(cell.trim());
  return cells;
}

function tableAlignments(line) {
  const cells = splitTableRow(line);
  if (cells.length === 0) return null;
  if (!cells.every((cell) => /^:?-{3,}:?$/.test(cell))) return null;
  return cells.map((cell) => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    return 'left';
  });
}

function renderTable(header, alignments, rows) {
  const align = (index) => alignments[index] ? ` style="text-align:${alignments[index]}"` : '';
  const head = header.map((cell, index) => `<th${align(index)}>${inlineMarkdown(cell)}</th>`).join('');
  const body = rows.map((row) => {
    const cells = [];
    for (let index = 0; index < header.length; index += 1) {
      cells.push(`<td${align(index)}>${inlineMarkdown(row[index] ?? '')}</td>`);
    }
    return `<tr>${cells.join('')}</tr>`;
  }).join('');
  return `<div class="md-table-wrap"><table class="md-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function renderMarkdown(raw) {
  const lines = String(raw ?? '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let listType = '';
  let code = null;
  let codeLang = '';
  const closeList = () => {
    if (listType) {
      out.push(`</${listType}>`);
      listType = '';
    }
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (code !== null) {
      if (line.startsWith('```')) {
        out.push(`<pre class="md-code${codeLang ? ` language-${escapeHtml(codeLang)}` : ''}"><code>${escapeHtml(code.join('\n'))}</code></pre>`);
        code = null;
        codeLang = '';
      } else {
        code.push(line);
      }
      continue;
    }
    if (line.startsWith('```')) {
      closeList();
      code = [];
      codeLang = line.slice(3).trim();
      continue;
    }
    if (!line.trim()) {
      closeList();
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length) {
      const alignments = tableAlignments(lines[i + 1]);
      if (alignments) {
        closeList();
        const header = splitTableRow(line);
        const rows = [];
        let cursor = i + 2;
        while (cursor < lines.length && lines[cursor].includes('|') && lines[cursor].trim()) {
          rows.push(splitTableRow(lines[cursor]));
          cursor += 1;
        }
        out.push(renderTable(header, alignments, rows));
        i = cursor - 1;
        continue;
      }
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      closeList();
      const level = heading[1].length;
      out.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`);
      continue;
    }
    if (/^\s*(---+|___+|\*\*\*+)\s*$/.test(line)) {
      closeList();
      out.push('<hr>');
      continue;
    }
    const quote = line.match(/^>\s?(.*)$/);
    if (quote) {
      closeList();
      out.push(`<blockquote>${inlineMarkdown(quote[1])}</blockquote>`);
      continue;
    }
    const bullet = line.match(/^\s*[-*+]\s+(.*)$/);
    if (bullet) {
      if (listType !== 'ul') {
        closeList();
        out.push('<ul>');
        listType = 'ul';
      }
      out.push(`<li>${inlineMarkdown(bullet[1])}</li>`);
      continue;
    }
    const ordered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ordered) {
      if (listType !== 'ol') {
        closeList();
        out.push('<ol>');
        listType = 'ol';
      }
      out.push(`<li>${inlineMarkdown(ordered[1])}</li>`);
      continue;
    }
    closeList();
    out.push(`<p>${inlineMarkdown(line)}</p>`);
  }
  if (code !== null) {
    out.push(`<pre class="md-code${codeLang ? ` language-${escapeHtml(codeLang)}` : ''}"><code>${escapeHtml(code.join('\n'))}</code></pre>`);
  }
  closeList();
  return out.join('');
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

function scheduleAssistantRender(el) {
  pendingMarkdown = { el, text: state.assistantText };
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

function flushAssistantRender(el) {
  const text = state.assistantText;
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
    if (state.currentSessionId) void selectSession(state.currentSessionId);
  };
  ws.onclose = (event) => {
    if (state.ws !== ws) return;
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
  list.innerHTML = '';
  if (state.sessions.length === 0) {
    list.innerHTML = '<div class="muted" style="padding:16px">暂无会话</div>';
    return;
  }
  for (const session of state.sessions) list.appendChild(buildSessionItem(session, 'sheet'));
  const meta = $('sessionSheetMeta');
  if (meta) meta.textContent = `${state.sessionScope === 'remote' ? '远端接入' : '本机会话'} · ${state.sessions.length} 个`;
}

function openSessionSheet() {
  renderSessionSheet();
  $('sessionSheet').classList.remove('hidden');
}

function closeSessionSheet() {
  $('sessionSheet')?.classList.add('hidden');
}

function renderSessions() {
  if (state.sessions.length === 0) {
    sessionItemEls.clear();
    sessionListEl.innerHTML = '<div class="session-item"><div class="s-meta">暂无会话</div></div>';
    updateSessionMoreButton();
    if (!$('sessionSheet').classList.contains('hidden')) renderSessionSheet();
    return;
  }
  const alive = new Set();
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
  requestAnimationFrame(updateSessionMoreButton);
  if (!$('sessionSheet').classList.contains('hidden')) renderSessionSheet();
}

function setChatSub(text) {
  $('chatStatus').textContent = text || '';
}

function applySessionMode() {
  const remote = state.currentSession?.channel === 'peer';
  const frozen = state.currentSession?.status === 'frozen';
  const running = ['running', 'queued', 'waiting'].includes(state.currentSession?.status);
  $('target').classList.toggle('hidden', remote);
  $('target').disabled = remote || frozen || running;
  syncTargetPickerState();
  $('target').title = running ? '当前会话有进行中的内容，结束后可切换执行者' : '选择执行者';
  $('remoteSessionBadge').classList.toggle('hidden', !remote);
  $('remoteSessionBadge').textContent = frozen ? '远端已删除 · 已冻结' : '远端会话';
  $('newSession').classList.toggle('hidden', state.sessionScope === 'remote');
  $('abortBtn').disabled = frozen;
  $('cancelBtn').disabled = frozen;
  const canAppend = !remote && !frozen && state.currentSession?.status === 'running';
  $('appendBtn').disabled = !canAppend;
  $('input').disabled = frozen;
  const sendButton = document.querySelector('#composer button[type="submit"]');
  if (sendButton) sendButton.disabled = frozen;
  $('input').placeholder = frozen
    ? '远端已删除，本会话已冻结；仅可删除本地副本'
    : remote
      ? `向 peer:${state.currentSession?.peerId || ''} 发送人工回复`
      : '输入任务，Enter 发送，Shift+Enter 换行';
}

function setSidebarOpen(open) {
  document.body.classList.toggle('sidebar-open', open);
  const backdrop = $('sidebarBackdrop');
  if (backdrop) backdrop.classList.toggle('hidden', !open);
  const toggle = $('sidebarToggle');
  if (toggle) toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
}

function shouldPreloadOlder() {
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
  const sessionId = state.currentSessionId;
  if (!sessionId || !state.messageHasMore || state.loadingOlder || state.oldestMessageSeq === undefined) return;
  state.loadingOlder = true;
  const beforeSeq = state.oldestMessageSeq;
  const previousHeight = messagesEl.scrollHeight;
  const previousTop = messagesEl.scrollTop;
  const containerTop = messagesEl.getBoundingClientRect().top;
  const anchor = [...messagesEl.querySelectorAll('.msg')].find(
    (item) => item.getBoundingClientRect().bottom > containerTop + 1,
  );
  const anchorTop = anchor?.getBoundingClientRect().top;
  const previousBehavior = messagesEl.style.scrollBehavior;
  try {
    const page = await api(
      `/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=${OLDER_MESSAGE_LIMIT}&beforeSeq=${encodeURIComponent(beforeSeq)}`,
      { signal: state.sessionAbortController?.signal },
    );
    if (state.currentSessionId !== sessionId) return;
    const older = page.messages || [];
    if (older.length === 0) {
      state.messageHasMore = false;
      return;
    }
    const fragment = document.createDocumentFragment();
    for (const message of older) {
      appendMessage(message.role || 'user', message.content, {
        agent: message.agent,
        createdAt: message.createdAt,
        status: message.status,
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
    state.sessionMessages = [...older, ...state.sessionMessages];
    state.oldestMessageSeq = page.oldestSeq;
    state.messageHasMore = Boolean(page.hasMore);
    rememberSessionMessages(sessionId, state.sessionMessages, state.messageHasMore, state.oldestMessageSeq);
    state.stickToBottom = false;
    updateScrollBottomButton();
  } catch (error) {
    if (error.name !== 'AbortError') toast(error.message);
  } finally {
    state.loadingOlder = false;
    requestAnimationFrame(() => {
      messagesEl.style.scrollBehavior = previousBehavior;
    });
  }
}

async function selectSession(sessionId) {
  const now = Date.now();
  if (state.sessionLoadingId === sessionId) return;
  if (state.lastSessionLoadId === sessionId && now - state.lastSessionLoadAt < 500) return;
  state.sessionLoadingId = sessionId;
  let succeeded = false;
  closeSessionSheet();
  closeMobileAgentSheet();
  setSidebarOpen(false);
  state.currentSessionId = sessionId;
  const loadToken = ++state.sessionLoadToken;
  state.sessionAbortController?.abort();
  const controller = new AbortController();
  state.sessionAbortController = controller;
  state.loadingOlder = false;
  state.messageHasMore = false;
  state.oldestMessageSeq = undefined;
  cancelAssistantRender();
  state.assistantEl = null;
  state.assistantText = '';
  state.assistantTurnId = null;
  state.routeByTurn.clear();
  $('routeInfo').classList.add('hidden');
  clearQuote();
  renderSessions();
  try {
    const [data, page, agentData] = await Promise.all([
      api(`/api/sessions/${encodeURIComponent(sessionId)}?messages=0`, { signal: controller.signal }),
      api(`/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=${INITIAL_MESSAGE_LIMIT}`, { signal: controller.signal }),
      api(`/api/sessions/${encodeURIComponent(sessionId)}/agents`, { signal: controller.signal }),
    ]);
    if (loadToken !== state.sessionLoadToken) return;
    state.currentSession = data.session;
    markSessionSeen(data.session);
    applySessionMode();
    $('target').value = preferredTarget(sessionId);
    $('chatTitle').textContent = data.session.title || sessionId;
    resetSessionTitleEditor();
    $('chatSessionId').textContent = data.session.id || sessionId;
    $('chatSessionId').title = data.session.id || sessionId;
    const remote = data.session.channel === 'peer';
    setChatSub(`${data.session.status}${data.session.status === 'frozen' ? ' · 远端已删除，仅可删除本地副本' : ''}${remote ? ' · 远端接入 peer:' + (data.session.peerId || '') : data.session.peerId ? ' · peer:' + data.session.peerId : ''}`);
    const cachedPage = mergeCachedMessages(sessionId, page);
    state.sessionMessages = cachedPage.messages;
    state.messageHasMore = cachedPage.hasMore;
    state.oldestMessageSeq = cachedPage.oldestSeq;
    rememberSessionMessages(sessionId, state.sessionMessages, state.messageHasMore, state.oldestMessageSeq);
    state.sessionAgentSummaries = new Map(
      (agentData.agents || [])
        .filter((item) => item.agent?.key)
        .map((item) => [item.agent.key, { identity: item.agent, count: Number(item.count) || 0 }]),
    );
    state.sessionAgents = new Map(
      state.sessionMessages
        .filter((message) => message.role === 'assistant' && message.agent?.key)
        .map((message) => [message.agent.key, message.agent]),
    );
    messagesEl.innerHTML = '';
    const messages = state.sessionMessages;
    if (messages.length === 0) {
      messagesEl.innerHTML = '<div class="empty">发第一条消息开始</div>';
    } else {
      const fragment = document.createDocumentFragment();
      for (const message of messages) {
        appendMessage(message.role || 'user', message.content, {
          agent: message.agent,
          createdAt: message.createdAt,
          status: message.status,
          fragment,
          history: true,
        });
      }
      messagesEl.appendChild(fragment);
    }
    scrollMessagesToBottom(true);
    lastScrollTop = messagesEl.scrollTop;
    for (const interaction of data.interactions || []) upsertInteraction(interaction, false);
    renderInteractions();
    renderSessions();
    succeeded = true;
  } catch (error) {
    if (error.name !== 'AbortError') toast(error.message);
  } finally {
    if (state.sessionLoadingId === sessionId) state.sessionLoadingId = null;
    if (succeeded) {
      state.lastSessionLoadId = sessionId;
      state.lastSessionLoadAt = Date.now();
    }
  }
}

function clearChat() {
  state.sessionLoadToken += 1;
  state.sessionAbortController?.abort();
  state.sessionAbortController = null;
  state.messageHasMore = false;
  state.oldestMessageSeq = undefined;
  state.currentSessionId = null;
  state.currentSession = null;
  cancelAssistantRender();
  state.assistantEl = null;
  state.assistantText = '';
  state.assistantTurnId = null;
  state.routeByTurn.clear();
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
    state.targetBySession.delete(sessionId);
    state.messageCache.delete(sessionId);
    persistTargets();
    if (state.currentSessionId === sessionId) clearChat();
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

function mergeMessageLists(base, incoming) {
  if (base.length === 0) return [...incoming];
  const incomingById = new Map(incoming.map((message) => [message.id, message]));
  const baseIds = new Set(base.map((message) => message.id));
  const merged = base.map((message) => incomingById.get(message.id) || message);
  for (const message of incoming) {
    if (!baseIds.has(message.id)) merged.push(message);
  }
  return merged;
}

function mergeCachedMessages(sessionId, page) {
  const cached = state.messageCache.get(sessionId);
  const latest = page.messages || [];
  const hasGap = Boolean(
    cached
      && cached.newestSeq
      && page.oldestSeq
      && cached.newestSeq < page.oldestSeq,
  );
  if (!cached || cached.messages.length === 0 || hasGap) {
    return {
      messages: latest,
      hasMore: Boolean(page.hasMore),
      oldestSeq: page.oldestSeq,
    };
  }
  return {
    messages: mergeMessageLists(cached.messages, latest),
    hasMore: Boolean(cached.hasMore),
    oldestSeq: cached.oldestSeq ?? page.oldestSeq,
  };
}

function rememberSessionMessages(sessionId, messages, hasMore, oldestSeq) {
  if (!sessionId) return;
  state.messageCache.set(sessionId, {
    messages: [...messages],
    hasMore: Boolean(hasMore),
    oldestSeq,
    newestSeq: newestMessageSeq(messages),
  });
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

function agentForTurn(turnId) {
  if (turnId) {
    const route = state.routeByTurn.get(turnId);
    const fromRoute = agentFromRoute(route);
    if (fromRoute) return fromRoute;
  }
  const session = state.currentSession;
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
  const el = document.createElement('div');
  el.className = `msg ${role}${options.history ? ' history' : ''}${role === 'assistant' && options.status === 'streaming' ? ' streaming' : ''}`;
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
    if (options.turnId) state.userMessageEls.set(options.turnId, el);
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
  if (options.fragment) {
    options.fragment.appendChild(el);
  } else {
    messagesEl.appendChild(el);
    scrollMessagesToBottom();
  }
  return el;
}

function setUserMessageStatus(turnId, text, tone = '') {
  if (!turnId) return;
  const el = state.userMessageEls.get(turnId);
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

function ensureAssistant() {
  if (state.assistantEl) return state.assistantEl;
  clearEmpty();
  const el = document.createElement('div');
  el.className = 'msg assistant streaming';
  el.innerHTML = '<div class="msg-meta">assistant</div>' +
    '<div class="msg-process hidden"><details class="process"><summary>思考过程</summary><div class="process-body"><div class="process-reasoning"></div><div class="process-tools"></div></div></details></div>' +
    '<div class="msg-body"></div>';
  el.querySelector('details')?.addEventListener('toggle', (event) => {
    if (event.target.open) scrollProcessToBottom(el);
  });
  applyAgentColor(el, agentForTurn(state.assistantTurnId));
  appendMessageTime(el, Date.now());
  messagesEl.appendChild(el);
  state.assistantEl = el;
  state.assistantText = '';
  return el;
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

function appendChunk(kind, text) {
  const el = ensureAssistant();
  if (kind === 'reasoning') {
    const blocks = processBlocks(el);
    if (blocks.reasoning) {
      blocks.reasoning.textContent += text;
      scrollProcessToBottom(el);
    }
    updateProcessSummary(el);
  } else {
    state.assistantText += text;
    scheduleAssistantRender(el);
  }
  scrollMessagesToBottom();
}

function appendTool(data) {
  const el = ensureAssistant();
  const blocks = processBlocks(el);
  if (!blocks.tools) return;
  appendToolRow(blocks.tools, data);
  updateProcessSummary(el);
  scrollProcessToBottom(el);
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
  document.title = `${total ? `(${total}) ` : ''}X · Agent 协作节点`;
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

function legacyInteraction(kind, data) {
  const sessionId = state.currentSessionId;
  if (!sessionId) return;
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
    if (!state.currentSessionId) {
      selectSession(message.session.id);
    }
    scheduleSessionsRefresh();
    return;
  }
  if (message.type === 'pong') return;
  if (message.type === 'error' && !message.sessionId) {
    toast(message.error || 'error');
    return;
  }
  if (!message.sessionId || message.sessionId !== state.currentSessionId) {
    if (message.type === 'status' || message.type === 'done' || message.type === 'session' || message.type === 'message') {
      scheduleSessionsRefresh();
    }
    return;
  }
  switch (message.type) {
    case 'status': {
      const status = message.data?.status;
      if (state.currentSession && status) {
        state.currentSession.status = status;
        applySessionMode();
      }
      setChatSub(status);
      if (status === 'queued') {
        setUserMessageStatus(message.turnId, '已排队，等待当前轮结束', 'muted');
      } else if (status === 'running') {
        if (message.data?.stage === 'agent-recovered') {
          toast('Agent 会话已恢复，已重新关联当前 X 会话');
        }
        setUserMessageStatus(
          message.turnId,
          message.data?.stage === 'appended' ? '已追加到当前轮' : '已发送，Agent 处理中',
          'active',
        );
      } else if (status === 'waiting') {
        setUserMessageStatus(message.turnId, '等待你的操作', 'warn');
      } else if (status === 'done') {
        setUserMessageStatus(message.turnId, '已完成', 'ok');
      } else if (status === 'error') {
        setUserMessageStatus(message.turnId, '执行失败', 'error');
      }
      if (status === 'done' || status === 'error' || status === 'frozen') scheduleSessionsRefresh();
      break;
    }
    case 'session':
      if (message.data?.deleted) {
        if (state.currentSessionId === message.sessionId) clearChat();
        scheduleSessionsRefresh();
      } else if (state.currentSessionId === message.sessionId) {
        state.currentSession = { ...(state.currentSession || {}), ...message.data };
        if (message.data?.title) $('chatTitle').textContent = message.data.title;
        if (typeof message.data?.target === 'string') {
          renderTargetOptions(state.capabilities);
          $('target').value = preferredTarget(message.sessionId);
        }
        scheduleSessionsRefresh();
      }
      break;
    case 'route': {
      if (message.turnId) state.routeByTurn.set(message.turnId, message.data);
      showRoute(message.data);
      const kind = message.data?.kind;
      setUserMessageStatus(
        message.turnId,
        kind === 'peer' ? '已路由到对端，等待 Agent 接收' : kind === 'local' ? '已路由到本机 Agent' : '路由失败',
        kind === 'user' ? 'error' : 'active',
      );
      break;
    }
    case 'message':
      if (message.data.role === 'peer') {
        appendMessage('peer', message.data.content || '', { createdAt: message.at });
      }
      scheduleSessionsRefresh();
      break;
    case 'chunk': {
      if (message.turnId) state.assistantTurnId = message.turnId;
      const assistant = ensureAssistant();
      applyAgentColor(assistant, agentForTurn(state.assistantTurnId));
      appendChunk(message.data.kind, message.data.text);
      break;
    }
    case 'tool': {
      if (message.turnId) state.assistantTurnId = message.turnId;
      const assistant = ensureAssistant();
      applyAgentColor(assistant, agentForTurn(state.assistantTurnId));
      appendTool(message.data);
      break;
    }
    case 'question':
      if (message.data?.questionId === 'route') {
        appendMessage('system', `需要指定执行者：${message.data.text || ''}`);
      } else {
        legacyInteraction('question', message.data);
      }
      break;
    case 'permission':
      legacyInteraction('permission', message.data);
      break;
    case 'done': {
      setUserMessageStatus(message.turnId, '已完成', 'ok');
      if (message.turnId) state.assistantTurnId = message.turnId;
      const el = ensureAssistant();
      applyAgentColor(el, agentForTurn(state.assistantTurnId));
      const serverText = message.data?.text || '';
      if (serverText && serverText.length >= state.assistantText.length) {
        state.assistantText = serverText;
      }
      flushAssistantRender(el);
      updateProcessSummary(el, true);
      el.classList.remove('streaming');
      const doneAgent = agentForTurn(message.turnId) || message.data?.agent || null;
      const doneText = message.data?.text || state.assistantText;
      let added = false;
      if (message.turnId && doneText && !state.sessionMessages.some((item) => item.role === 'assistant' && item.turnId === message.turnId)) {
        state.sessionMessages.push({
          role: 'assistant',
          content: doneText,
          agent: doneAgent,
          turnId: message.turnId,
          createdAt: Date.now(),
        });
        added = true;
      }
      if (doneAgent?.key) {
        state.sessionAgents.set(doneAgent.key, doneAgent);
        const summary = state.sessionAgentSummaries.get(doneAgent.key);
        state.sessionAgentSummaries.set(doneAgent.key, {
          identity: doneAgent,
          count: (summary?.count || 0) + (added ? 1 : 0),
        });
      }
      // Keep the final assistant bubble at the bottom to match updated_at order.
      messagesEl.appendChild(el);
      scrollMessagesToBottom();
      state.assistantEl = null;
      state.assistantText = '';
      state.assistantTurnId = null;
      scheduleSessionsRefresh();
      break;
    }
    case 'error':
      if (state.assistantEl) state.assistantEl.classList.remove('streaming');
      setUserMessageStatus(message.turnId, `失败：${message.data.message || 'error'}`, 'error');
      appendMessage('error', message.data.message || 'error');
      scheduleSessionsRefresh();
      break;
    default:
      break;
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

$('newSession').onclick = createSession;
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
$('sidebarBackdrop').onclick = () => setSidebarOpen(false);
window.addEventListener('resize', () => {
  if (window.innerWidth > 860) setSidebarOpen(false);
});

for (const button of document.querySelectorAll('.session-scope-tabs button')) {
  button.onclick = () => {
    state.sessionScope = button.dataset.scope;
    for (const item of document.querySelectorAll('.session-scope-tabs button')) {
      item.classList.toggle('active', item === button);
    }
    applySessionMode();
    scheduleSessionsRefresh(0);
  };
}

$('abortBtn').onclick = () => {
  if (!state.currentSessionId || state.currentSession?.status === 'frozen') return;
  send({ type: 'command', command: 'abort', sessionId: state.currentSessionId });
};

$('cancelBtn').onclick = () => {
  if (!state.currentSessionId || state.currentSession?.status === 'frozen') return;
  send({ type: 'cancel', sessionId: state.currentSessionId });
};

async function submitMessage(mode = 'queue') {
  if (state.currentSession?.status === 'frozen') return toast('远端会话已删除，仅可删除本地副本');
  const input = $('input');
  const text = input.value.trim();
  if (!text) return;
  let sessionId = state.currentSessionId;
  if (state.currentSession?.channel === 'peer') {
    if (state.currentSession?.status === 'frozen') return toast('远端会话已删除，仅可删除本地副本');
    send({ type: 'manual_reply', sessionId, text });
    input.value = '';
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
  // While a turn is running, a normal follow-up should reach the same
  // execution immediately instead of being silently queued behind it.
  const effectiveMode = mode === 'append' ||
    (mode === 'queue' && state.currentSession?.status === 'running')
    ? 'append'
    : mode;
  if (effectiveMode === 'append' && state.currentSession?.status !== 'running') {
    return toast('当前没有执行中的轮次');
  }
  const turnId = effectiveMode === 'append'
    ? state.currentSession?.turnId || randomId()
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
  appendMessage('user', outgoingText, {
    turnId,
    createdAt: Date.now(),
    status: effectiveMode === 'append' ? '已追加到当前轮' : '已提交',
  });
  scrollMessagesToBottom(true);
  if (effectiveMode !== 'append') {
    state.assistantEl = null;
    state.assistantText = '';
  }
  $('routeInfo').classList.add('hidden');
  clearQuote();
  input.value = '';
}

$('composer').onsubmit = async (event) => {
  event.preventDefault();
  await submitMessage('queue');
};

$('cancelQuote').onclick = clearQuote;
$('appendBtn').onclick = () => {
  if ($('appendBtn').disabled) return;
  void submitMessage('append');
};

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
    const data = await api(
      `/api/sessions/${encodeURIComponent(sessionId)}/agent-messages?agentKey=${encodeURIComponent(identity.key)}&limit=100`,
      { signal: state.sessionAbortController?.signal },
    );
    messages = data.messages || [];
  } catch (error) {
    if (error.name === 'AbortError' || state.currentSessionId !== sessionId) return;
    messages = state.sessionMessages.filter((message) => message.role === 'assistant' && message.agent?.key === identity.key);
  }
  if (state.currentSessionId !== sessionId) return;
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


$('input').addEventListener('keydown', (event) => {
  if (mentionKeydown(event)) return;
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    if (!$('appendBtn').disabled) void submitMessage('append');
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
  connect();
  setInterval(() => { void checkWebSession(); }, 60_000);
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void checkWebSession();
});
window.addEventListener('focus', () => { void checkWebSession(); });

void boot();
