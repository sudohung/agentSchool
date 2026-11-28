const state = {
  token: localStorage.getItem('x-token') || '',
  ws: null,
  currentSessionId: null,
  currentSession: null,
  sessionScope: 'local',
  sessions: [],
  assistantEl: null,
  assistantText: '',
  permission: null,
  reconnectTimer: null,
  manualClose: false,
};

const $ = (id) => document.getElementById(id);
const messagesEl = $('messages');
const sessionListEl = $('sessionList');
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

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...(state.token ? { authorization: `Bearer ${state.token}` } : {}),
      ...(options.headers || {}),
    },
  });
  const data = await response.json().catch(() => ({}));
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
  state.manualClose = false;
  if (state.ws) {
    try { state.ws.close(); } catch {}
  }
  const ws = new WebSocket(wsUrl());
  state.ws = ws;
  $('connectBtn').textContent = '连接中…';
  ws.onopen = () => {
    $('connectBtn').textContent = '已连接';
    setChatSub('connected');
    refreshSessions();
  };
  ws.onclose = () => {
    $('connectBtn').textContent = '连接';
    $('nodeInfo').textContent = '未连接';
    if (!state.manualClose) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = setTimeout(connect, 3000);
    }
  };
  ws.onerror = () => {};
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

async function refreshSessions() {
  try {
    const data = await api(`/api/sessions?scope=${encodeURIComponent(state.sessionScope)}`);
    state.sessions = data.sessions || [];
    renderSessions();
  } catch (error) {
    toast(error.message);
  }
}

function renderSessions() {
  sessionListEl.innerHTML = '';
  if (state.sessions.length === 0) {
    sessionListEl.innerHTML = '<div class="session-item"><div class="s-meta">暂无会话</div></div>';
    return;
  }
  for (const session of state.sessions) {
    const el = document.createElement('div');
    el.className = `session-item${session.id === state.currentSessionId ? ' active' : ''}`;
    const source = session.channel === 'peer' ? 'peer:' + escapeHtml(session.peerId || '') : 'local';
    el.innerHTML = `
      <div class="s-title">${escapeHtml(session.title || session.id)}</div>
      <div class="s-meta"><span>${escapeHtml(session.status)}</span><span>${source}</span></div>
      <button type="button" class="session-delete" title="删除会话">×</button>`;
    el.onclick = () => selectSession(session.id);
    el.querySelector('.session-delete').onclick = (event) => {
      event.stopPropagation();
      deleteSession(session.id);
    };
    sessionListEl.appendChild(el);
  }
}

function setChatSub(text) {
  $('chatStatus').textContent = text || '';
}

function applySessionMode() {
  const remote = state.currentSession?.channel === 'peer';
  $('target').classList.toggle('hidden', remote);
  $('target').disabled = remote;
  $('remoteSessionBadge').classList.toggle('hidden', !remote);
  $('newSession').classList.toggle('hidden', state.sessionScope === 'remote');
  $('input').placeholder = remote
    ? `向 peer:${state.currentSession?.peerId || ''} 发送人工回复`
    : '输入任务，Enter 发送，Shift+Enter 换行';
}

async function selectSession(sessionId) {
  state.currentSessionId = sessionId;
  state.assistantEl = null;
  state.assistantText = '';
  state.permission = null;
  $('approval').classList.add('hidden');
  $('routeCard').classList.add('hidden');
  renderSessions();
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(sessionId)}`);
    state.currentSession = data.session;
    applySessionMode();
    $('chatTitle').textContent = data.session.title || sessionId;
    const remote = data.session.channel === 'peer';
    setChatSub(`${data.session.status}${remote ? ' · 远端接入 peer:' + (data.session.peerId || '') : data.session.peerId ? ' · peer:' + data.session.peerId : ''}`);
    messagesEl.innerHTML = '';
    for (const message of data.messages || []) {
      appendMessage(message.role || 'user', message.content);
    }
    if (!data.messages || data.messages.length === 0) {
      messagesEl.innerHTML = '<div class="empty">发第一条消息开始</div>';
    }
  } catch (error) {
    toast(error.message);
  }
}

function clearChat() {
  state.currentSessionId = null;
  state.currentSession = null;
  state.assistantEl = null;
  state.assistantText = '';
  $('chatTitle').textContent = '未选择会话';
  setChatSub('');
  messagesEl.innerHTML = '<div class="empty">连接后新建会话开始</div>';
  $('approval').classList.add('hidden');
  $('routeCard').classList.add('hidden');
  applySessionMode();
  renderSessions();
}

async function deleteSession(sessionId) {
  if (!confirm('删除该会话及其本地消息？')) return;
  try {
    await api(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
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

function appendMessage(role, text) {
  clearEmpty();
  const el = document.createElement('div');
  el.className = `msg ${role}`;
  if (role === 'assistant' || role === 'peer') {
    el.innerHTML = `<div class="msg-meta">${role === 'peer' ? 'peer · 人工回复' : 'assistant'}</div>`;
    const body = document.createElement('div');
    body.className = 'msg-body';
    body.textContent = text;
    el.appendChild(body);
  } else {
    el.textContent = text;
  }
  messagesEl.appendChild(el);
  messagesEl.scrollTop = messagesEl.scrollHeight;
  return el;
}

function ensureAssistant() {
  if (state.assistantEl) return state.assistantEl;
  clearEmpty();
  const el = document.createElement('div');
  el.className = 'msg assistant';
  el.innerHTML = '<div class="msg-meta">assistant</div><div class="msg-body"></div>';
  messagesEl.appendChild(el);
  state.assistantEl = el;
  state.assistantText = '';
  return el;
}

function appendChunk(kind, text) {
  const el = ensureAssistant();
  if (kind === 'reasoning') {
    let reasoning = el.querySelector('.reasoning:last-of-type');
    if (!reasoning) {
      reasoning = document.createElement('div');
      reasoning.className = 'reasoning';
      el.appendChild(reasoning);
    }
    reasoning.textContent += text;
  } else {
    const body = el.querySelector('.msg-body');
    body.textContent += text;
    state.assistantText += text;
  }
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function appendTool(data) {
  const el = ensureAssistant();
  const chip = document.createElement('div');
  chip.className = 'tool-chip';
  chip.textContent = `🔧 ${data.name} · ${data.state}`;
  el.appendChild(chip);
}

function showRoute(decision) {
  const card = $('routeCard');
  card.classList.remove('hidden');
  const target = decision.kind === 'peer' ? `peer:${decision.peerId}` : decision.agentId || '-';
  card.innerHTML = `
    <div class="r-head">路由：${escapeHtml(decision.kind)} → ${escapeHtml(target)}${decision.decisionSource ? ` · ${escapeHtml(decision.decisionSource)}` : ''}${typeof decision.confidence === 'number' ? ` · confidence ${decision.confidence.toFixed(2)}` : ''}</div>
    <div class="r-reason">${escapeHtml(decision.reason)}</div>
    <div class="r-candidates">候选：${(decision.candidates || []).map((c) => `${escapeHtml(c.agentId)}${c.peerId ? '@' + escapeHtml(c.peerId) : ''}`).join('，') || '无'}</div>`;
}

function showApproval(data) {
  state.permission = data;
  const box = $('approval');
  box.classList.remove('hidden');
  box.innerHTML = `
    <div>权限请求：<strong>${escapeHtml(data.title)}</strong></div>
    <div class="a-actions">
      <button class="primary" data-resp="once">允许一次</button>
      <button class="ghost" data-resp="always">始终允许</button>
      <button class="ghost" data-resp="reject">拒绝</button>
    </div>`;
  for (const button of box.querySelectorAll('button[data-resp]')) {
    button.onclick = () => {
      send({ type: 'approve', sessionId: state.currentSessionId, permissionId: data.permissionId, response: button.dataset.resp });
      box.classList.add('hidden');
      state.permission = null;
    };
  }
}

function showQuestion(data) {
  if (data.questionId === 'route') {
    appendMessage('system', `需要指定执行者：${data.text}`);
    return;
  }
  const el = appendMessage('assistant', `❓ ${data.text}`);
  const box = document.createElement('div');
  box.className = 'msg assistant';
  box.innerHTML = '<input placeholder="输入回答" style="width:320px"><button class="primary" style="margin-left:8px">回答</button>';
  const input = box.querySelector('input');
  box.querySelector('button').onclick = () => {
    if (!input.value.trim()) return;
    send({ type: 'answer', sessionId: state.currentSessionId, questionId: data.questionId, text: input.value.trim() });
    box.remove();
  };
  messagesEl.appendChild(box);
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function handleMessage(message) {
  if (message.type === 'hello') {
    $('nodeInfo').textContent = `${message.nodeId} · ${(message.capabilities || []).filter((c) => c.source === 'local').length} agents · ${(message.peers || []).length} peers`;
    renderCapabilities(message.capabilities || []);
    return;
  }
  if (message.type === 'session_created') {
    if (!state.currentSessionId) {
      selectSession(message.session.id);
    }
    refreshSessions();
    return;
  }
  if (message.type === 'pong') return;
  if (message.type === 'error' && !message.sessionId) {
    toast(message.error || 'error');
    return;
  }
  if (!message.sessionId || message.sessionId !== state.currentSessionId) {
    if (message.type === 'status' || message.type === 'done' || message.type === 'session' || message.type === 'message') {
      refreshSessions();
    }
    return;
  }
  switch (message.type) {
    case 'status':
      setChatSub(message.data.status);
      if (message.data.status === 'done' || message.data.status === 'error') refreshSessions();
      break;
    case 'session':
      if (message.data?.deleted) {
        if (state.currentSessionId === message.sessionId) clearChat();
        refreshSessions();
      }
      break;
    case 'route':
      showRoute(message.data);
      break;
    case 'message':
      if (message.data.role === 'peer') {
        appendMessage('peer', message.data.content || '');
      }
      refreshSessions();
      break;
    case 'chunk':
      appendChunk(message.data.kind, message.data.text);
      break;
    case 'tool':
      appendTool(message.data);
      break;
    case 'question':
      showQuestion(message.data);
      break;
    case 'permission':
      showApproval(message.data);
      break;
    case 'done': {
      const el = ensureAssistant();
      if (!state.assistantText && message.data && message.data.text) {
        el.querySelector('.msg-body').textContent = message.data.text;
      }
      state.assistantEl = null;
      state.assistantText = '';
      refreshSessions();
      break;
    }
    case 'error':
      appendMessage('error', message.data.message || 'error');
      refreshSessions();
      break;
    default:
      break;
  }
}

function renderTargetOptions(entries) {
  const select = $('target');
  const current = select.value;
  select.innerHTML = '<option value="">自动路由</option>';
  const seen = new Set();
  for (const entry of entries) {
    const value = entry.source === 'local' ? `local:${entry.agentId}` : entry.peerId ? `peer:${entry.peerId}` : '';
    if (!value || seen.has(value)) continue;
    seen.add(value);
    const option = document.createElement('option');
    option.value = value;
    option.textContent = entry.source === 'local'
      ? `${entry.agentId} · ${(entry.tags || []).join(', ') || 'local'}`
      : `${entry.peerId} · ${(entry.tags || []).join(', ') || 'remote'}`;
    select.appendChild(option);
  }
  if (current && seen.has(current)) select.value = current;
}

function renderCapabilities(entries) {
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

async function createSession() {
  if (state.sessionScope === 'remote') {
    toast('远端接入会话不能手动新建');
    return;
  }
  try {
    const data = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ title: '新会话' }) });
    await selectSession(data.session.id);
    refreshSessions();
  } catch (error) {
    toast(error.message);
  }
}

async function verifyToken(token) {
  const response = await fetch('/api/sessions?scope=local', {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || (response.status === 401 ? 'Token 错误' : `验证失败（HTTP ${response.status}）`));
  }
}

$('connectBtn').onclick = async () => {
  const token = $('token').value.trim();
  if (!token) return toast('请输入访问 Token');
  try {
    await verifyToken(token);
    state.token = token;
    localStorage.setItem('x-token', token);
    connect();
  } catch (error) {
    toast(error.message);
  }
};

$('newSession').onclick = createSession;

for (const button of document.querySelectorAll('.session-scope-tabs button')) {
  button.onclick = () => {
    state.sessionScope = button.dataset.scope;
    for (const item of document.querySelectorAll('.session-scope-tabs button')) {
      item.classList.toggle('active', item === button);
    }
    applySessionMode();
    refreshSessions();
  };
}

$('abortBtn').onclick = () => {
  if (!state.currentSessionId) return;
  send({ type: 'command', command: 'abort', sessionId: state.currentSessionId });
};

$('cancelBtn').onclick = () => {
  if (state.currentSessionId) send({ type: 'cancel', sessionId: state.currentSessionId });
};

$('composer').onsubmit = async (event) => {
  event.preventDefault();
  const input = $('input');
  const text = input.value.trim();
  if (!text) return;
  let sessionId = state.currentSessionId;
  if (state.currentSession?.channel === 'peer') {
    send({ type: 'manual_reply', sessionId, text });
    input.value = '';
    return;
  }
  if (!sessionId) {
    try {
      const data = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ title: text.slice(0, 40) }) });
      sessionId = data.session.id;
      await selectSession(sessionId);
    } catch (error) {
      toast(error.message);
      return;
    }
  }
  appendMessage('user', text);
  state.assistantEl = null;
  state.assistantText = '';
  $('routeCard').classList.add('hidden');
  send({ type: 'message', sessionId, text, target: $('target').value.trim() || undefined });
  input.value = '';
};

$('input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    $('composer').requestSubmit();
  }
});

async function boot() {
  if (!state.token) {
    location.replace('/');
    return;
  }
  try {
    await verifyToken(state.token);
  } catch {
    localStorage.removeItem('x-token');
    state.token = '';
    location.replace('/');
    return;
  }
  $('token').value = state.token;
  connect();
}

void boot();
