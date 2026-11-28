const state = {
  token: localStorage.getItem('x-token') || '',
  ws: null,
  currentSessionId: null,
  sessions: [],
  assistantEl: null,
  assistantText: '',
  permission: null,
  reconnectTimer: null,
  manualClose: false,
  editingAgentId: null,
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
    const data = await api('/api/sessions');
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
    el.innerHTML = `
      <div class="s-title">${escapeHtml(session.title || session.id)}</div>
      <div class="s-meta"><span>${escapeHtml(session.status)}</span><span>${session.peerId ? 'peer:' + escapeHtml(session.peerId) : 'local'}</span></div>`;
    el.onclick = () => selectSession(session.id);
    sessionListEl.appendChild(el);
  }
}

function setChatSub(text) {
  $('chatStatus').textContent = text || '';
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
    $('chatTitle').textContent = data.session.title || sessionId;
    setChatSub(`${data.session.status}${data.session.peerId ? ' · peer:' + data.session.peerId : ''}`);
    messagesEl.innerHTML = '';
    for (const message of data.messages || []) {
      appendMessage(message.role === 'assistant' ? 'assistant' : 'user', message.content);
    }
    if (!data.messages || data.messages.length === 0) {
      messagesEl.innerHTML = '<div class="empty">发第一条消息开始</div>';
    }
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
  if (role === 'assistant') {
    el.innerHTML = '<div class="msg-meta">assistant</div>';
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
    if (message.type === 'status' || message.type === 'done' || message.type === 'session') {
      refreshSessions();
    }
    return;
  }
  switch (message.type) {
    case 'status':
      setChatSub(message.data.status);
      if (message.data.status === 'done' || message.data.status === 'error') refreshSessions();
      break;
    case 'route':
      showRoute(message.data);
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

function renderCapabilities(entries) {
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
  try {
    const data = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ title: '新会话' }) });
    await selectSession(data.session.id);
    refreshSessions();
  } catch (error) {
    toast(error.message);
  }
}

$('connectBtn').onclick = () => {
  state.token = $('token').value.trim();
  localStorage.setItem('x-token', state.token);
  connect();
};

$('newSession').onclick = createSession;

$('cancelBtn').onclick = () => {
  if (state.currentSessionId) send({ type: 'cancel', sessionId: state.currentSessionId });
};

$('composer').onsubmit = async (event) => {
  event.preventDefault();
  const input = $('input');
  const text = input.value.trim();
  if (!text) return;
  let sessionId = state.currentSessionId;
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

$('token').value = state.token;
if (state.token) {
  connect();
}


// ---------------- agent pool ----------------
async function loadAgents() {
  const data = await api('/api/admin/agents');
  renderAgents(data.profiles || []);
}

function renderAgents(profiles) {
  const tbody = $('agentRows');
  if (!profiles.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="muted">暂无 Agent 配置</td></tr>';
    return;
  }
  tbody.innerHTML = '';
  for (const profile of profiles) {
    const row = document.createElement('tr');
    const status = !profile.enabled ? '已禁用' : profile.healthy === false ? '异常' : profile.healthy === true ? '健康' : '待检测';
    const badgeClass = !profile.enabled ? 'idle' : profile.healthy === false ? 'off' : profile.healthy === true ? 'ok' : 'idle';
    const breaker = profile.breaker && profile.breaker !== 'closed' ? ` · ${escapeHtml(profile.breaker)}` : '';
    const labels = [profile.internal ? '<span class="badge idle">internal</span>' : '', profile.readOnly ? '<span class="badge idle">readOnly</span>' : ''].join(' ');
    row.innerHTML = `
      <td><div class="mono">${escapeHtml(profile.id)}</div><div class="muted mono">${escapeHtml(profile.instanceId)}</div>${labels}</td>
      <td class="mono">${escapeHtml(profile.baseUrl)}</td>
      <td>${(profile.tags || []).map(escapeHtml).join(' · ') || '<span class="muted">no tags</span>'}${profile.model ? '<div class="muted mono">' + escapeHtml(profile.model) + '</div>' : ''}</td>
      <td>${profile.active ?? 0} / ${profile.maxConcurrency}<div class="muted">排队 ${profile.queued ?? 0}</div></td>
      <td><span class="badge ${badgeClass}">${escapeHtml(status)}</span><div class="muted">${breaker}</div></td>
      <td class="peer-actions"></td>`;
    const actions = row.querySelector('.peer-actions');
    const test = document.createElement('button');
    test.className = 'primary';
    test.textContent = '测试';
    test.disabled = !profile.enabled;
    test.onclick = () => agentTest(profile.id, test);
    const edit = document.createElement('button');
    edit.className = 'ghost';
    edit.textContent = '编辑';
    edit.onclick = () => editAgent(profile);
    const toggle = document.createElement('button');
    toggle.className = 'ghost';
    toggle.textContent = profile.enabled ? '禁用' : '启用';
    toggle.onclick = () => agentToggle(profile, toggle);
    const remove = document.createElement('button');
    remove.className = 'ghost';
    remove.textContent = '删除';
    remove.disabled = profile.internal;
    remove.onclick = () => agentRemove(profile, remove);
    actions.append(test, edit, toggle, remove);
    tbody.appendChild(row);
  }
}

function editAgent(profile) {
  state.editingAgentId = profile.id;
  $('agentFormTitle').textContent = `编辑 ${profile.id}`;
  $('agentId').value = profile.id;
  $('agentId').readOnly = true;
  $('agentInstanceId').value = profile.instanceId || '';
  $('agentBaseUrl').value = profile.baseUrl || '';
  $('agentToken').value = '';
  $('agentToken').placeholder = '留空保持原有 Token 不变';
  $('agentModel').value = profile.model || '';
  $('agentName').value = profile.agent || '';
  $('agentTags').value = (profile.tags || []).join(', ');
  $('agentMaxConcurrency').value = profile.maxConcurrency || 1;
  $('agentEnabled').checked = profile.enabled !== false;
  $('agentInternal').checked = !!profile.internal;
  $('agentReadOnly').checked = !!profile.readOnly;
  $('agentBaseUrl').focus();
}

function resetAgentForm() {
  state.editingAgentId = null;
  $('agentFormTitle').textContent = '添加 opencode 实例';
  $('agentForm').reset();
  $('agentId').readOnly = false;
  $('agentMaxConcurrency').value = 1;
  $('agentEnabled').checked = true;
  $('agentToken').placeholder = '留空表示不修改 / 无 Token';
}

async function agentTest(id, button) {
  button.disabled = true;
  try {
    const data = await api(`/api/admin/agents/${encodeURIComponent(id)}/test`, { method: 'POST' });
    toast(`${id}: ${data.healthy ? '健康' : '不可达'}`);
    await loadAgents();
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
}

async function agentToggle(profile, button) {
  button.disabled = true;
  try {
    await api(`/api/admin/agents/${encodeURIComponent(profile.id)}/toggle`, {
      method: 'POST',
      body: JSON.stringify({ enabled: !profile.enabled }),
    });
    toast(`${profile.id} 已${profile.enabled ? '禁用' : '启用'}`);
    await loadAgents();
    await refreshCapabilities().catch(() => {});
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
}

async function agentRemove(profile, button) {
  if (!confirm(`删除 Agent ${profile.id}？`)) return;
  button.disabled = true;
  try {
    await api(`/api/admin/agents/${encodeURIComponent(profile.id)}`, { method: 'DELETE' });
    toast(`已删除 ${profile.id}`);
    if (state.editingAgentId === profile.id) resetAgentForm();
    await loadAgents();
    await refreshCapabilities().catch(() => {});
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
}

$('agentForm').onsubmit = async (event) => {
  event.preventDefault();
  state.token = $('token').value.trim() || state.token;
  const token = $('agentToken').value.trim();
  const payload = {
    id: $('agentId').value.trim(),
    instanceId: $('agentInstanceId').value.trim() || undefined,
    baseUrl: $('agentBaseUrl').value.trim(),
    model: $('agentModel').value.trim() || undefined,
    agent: $('agentName').value.trim() || undefined,
    tags: $('agentTags').value.split(',').map((tag) => tag.trim()).filter(Boolean),
    maxConcurrency: Number($('agentMaxConcurrency').value) || 1,
    enabled: $('agentEnabled').checked,
    internal: $('agentInternal').checked,
    readOnly: $('agentReadOnly').checked,
  };
  if (token) payload.token = token;
  if (state.editingAgentId) payload.id = state.editingAgentId;
  try {
    await api('/api/admin/agents', { method: 'POST', body: JSON.stringify(payload) });
    toast(`已保存 ${payload.id}`);
    resetAgentForm();
    await loadAgents();
    await refreshCapabilities().catch(() => {});
  } catch (error) {
    toast(error.message);
  }
};

$('agentCancelEdit').onclick = resetAgentForm;
$('refreshAgents').onclick = () => loadAgents().catch((error) => toast(error.message));

// ---------------- admin console ----------------
let currentView = 'chat';

function setView(view) {
  currentView = view;
  for (const button of document.querySelectorAll('.view-tabs button')) {
    button.classList.toggle('active', button.dataset.view === view);
  }
  $('chatView').classList.toggle('hidden', view !== 'chat');
  $('adminView').classList.toggle('hidden', view !== 'admin');
  $('agentsView').classList.toggle('hidden', view !== 'agents');
  if (view === 'admin') {
    state.token = $('token').value.trim() || state.token;
    loadAdmin().catch((error) => toast(error.message));
    refreshCapabilities().catch(() => {});
  }
  if (view === 'agents') {
    state.token = $('token').value.trim() || state.token;
    loadAgents().catch((error) => toast(error.message));
  }
}

for (const button of document.querySelectorAll('.view-tabs button')) {
  button.onclick = () => setView(button.dataset.view);
}

async function loadAdmin() {
  const data = await api('/api/admin/peers');
  $('adminNodeId').textContent = data.nodeId || '-';
  $('adminFingerprint').textContent = data.identity?.fingerprint || '-';
  $('adminPublicKey').value = data.identity?.publicKey || '';
  renderPeers(data.peers || []);
}

function renderPeers(peers) {
  const tbody = $('peerRows');
  if (!peers.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="muted">暂无连接配置</td></tr>';
    return;
  }
  tbody.innerHTML = '';
  for (const peer of peers) {
    const row = document.createElement('tr');
    const statusText = peer.active ? '已连接' : peer.manualDisconnected ? '已断开' : peer.state;
    const badgeClass = peer.active ? 'ok' : peer.manualDisconnected ? 'off' : 'idle';
    row.innerHTML = `
      <td class="mono">${escapeHtml(peer.id)}</td>
      <td class="mono">${escapeHtml(peer.url)}</td>
      <td>${escapeHtml(peer.direction)}</td>
      <td><span class="badge ${badgeClass}">${escapeHtml(statusText)}</span></td>
      <td>${peer.attempts}</td>
      <td class="peer-actions"></td>`;
    const actions = row.querySelector('.peer-actions');
    const connect = document.createElement('button');
    connect.className = 'primary';
    connect.textContent = peer.active ? '重连' : '连接';
    connect.onclick = () => peerAction(peer.id, 'connect', connect);
    const disconnect = document.createElement('button');
    disconnect.className = 'ghost';
    disconnect.textContent = '断开';
    disconnect.disabled = !peer.active && peer.manualDisconnected;
    disconnect.onclick = () => peerAction(peer.id, 'disconnect', disconnect);
    const remove = document.createElement('button');
    remove.className = 'ghost';
    remove.textContent = '删除';
    remove.onclick = () => peerAction(peer.id, 'delete', remove);
    actions.append(connect, disconnect, remove);
    tbody.appendChild(row);
  }
}

async function peerAction(id, action, button) {
  if (action === 'delete' && !confirm(`删除连接 ${id}？`)) {
    return;
  }
  button.disabled = true;
  try {
    if (action === 'delete') {
      await api(`/api/admin/peers/${encodeURIComponent(id)}`, { method: 'DELETE' });
      toast(`已删除 ${id}`);
    } else {
      const data = await api(`/api/admin/peers/${encodeURIComponent(id)}/${action}`, { method: 'POST' });
      toast(action === 'connect' ? `连接 ${id}: ${data.result || 'ok'}` : `已断开 ${id}`);
    }
    await loadAdmin();
    await refreshCapabilities().catch(() => {});
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
}

async function refreshCapabilities() {
  const data = await api('/api/capabilities');
  renderCapabilities(data.registry || []);
  if (data.local && data.peers && $('nodeInfo').textContent === '未连接') {
    $('nodeInfo').textContent = `${data.local.length} agents · ${data.peers.length} peers`;
  }
}

$('peerForm').onsubmit = async (event) => {
  event.preventDefault();
  state.token = $('token').value.trim() || state.token;
  const payload = {
    id: $('peerId').value.trim(),
    url: $('peerUrl').value.trim(),
    publicKey: $('peerPublicKey').value.trim(),
    direction: $('peerDirection').value,
  };
  try {
    await api('/api/admin/peers', { method: 'POST', body: JSON.stringify(payload) });
    toast(`已保存 ${payload.id}`);
    $('peerForm').reset();
    await loadAdmin();
    await refreshCapabilities().catch(() => {});
  } catch (error) {
    toast(error.message);
  }
};

$('refreshPeers').onclick = () => loadAdmin().catch((error) => toast(error.message));

$('copyPublicKey').onclick = async () => {
  const value = $('adminPublicKey').value;
  try {
    await navigator.clipboard.writeText(value);
    toast('公钥已复制');
  } catch {
    $('adminPublicKey').select();
    document.execCommand('copy');
    toast('公钥已复制');
  }
};

// keep the admin view fresh while it is open
setInterval(() => {
  if (currentView === 'admin' && !$('adminView').classList.contains('hidden')) {
    loadAdmin().catch(() => {});
    refreshCapabilities().catch(() => {});
  }
  if (currentView === 'agents' && !$('agentsView').classList.contains('hidden') && !state.editingAgentId) {
    loadAgents().catch(() => {});
  }
}, 4000);
