const state = {
  token: localStorage.getItem('x-token') || '',
  editingAgentId: null,
};

const $ = (id) => document.getElementById(id);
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
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

async function loadAll() {
  await Promise.all([loadAdmin(), loadAgents()]);
}

async function loadAdmin() {
  const data = await api('/api/admin/peers');
  $('adminNodeId').textContent = data.nodeId || '-';
  $('adminFingerprint').textContent = data.identity?.fingerprint || '-';
  $('adminPublicKey').value = data.identity?.publicKey || '';
  $('nodeInfo').textContent = `${data.nodeId || 'X'} 管理端 · ${(data.peers || []).length} peers`;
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
  if (action === 'delete' && !confirm(`删除连接 ${id}？`)) return;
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
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
}

$('peerForm').onsubmit = async (event) => {
  event.preventDefault();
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
    const labels = [
      profile.builtin ? '<span class="badge ok">built-in</span>' : '',
      profile.internal ? '<span class="badge idle">internal</span>' : '',
      profile.readOnly ? '<span class="badge idle">readOnly</span>' : '',
    ].join(' ');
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
    toggle.disabled = !!profile.builtin;
    toggle.onclick = () => agentToggle(profile, toggle);
    const remove = document.createElement('button');
    remove.className = 'ghost';
    remove.textContent = '删除';
    remove.disabled = profile.internal || !!profile.builtin;
    remove.onclick = () => agentRemove(profile, remove);
    actions.append(test, edit, toggle, remove);
    tbody.appendChild(row);
  }
}

function setBuiltinFields(disabled) {
  for (const id of [
    'agentInstanceId', 'agentToken', 'agentPassword', 'agentVersion', 'agentModel',
    'agentName', 'agentTags', 'agentMaxConcurrency', 'agentEnabled', 'agentInternal', 'agentReadOnly',
  ]) {
    $(id).disabled = disabled;
  }
}

function editAgent(profile) {
  state.editingAgentId = profile.id;
  const builtin = !!profile.builtin;
  setBuiltinFields(builtin);
  $('agentFormTitle').textContent = builtin ? '编辑内置决策 Agent（仅 Base URL）' : `编辑 ${profile.id}`;
  $('agentId').value = profile.id;
  $('agentId').readOnly = true;
  $('agentInstanceId').value = profile.instanceId || '';
  $('agentBaseUrl').value = profile.baseUrl || '';
  $('agentToken').value = '';
  $('agentToken').placeholder = '留空保持原有 Token 不变';
  $('agentPassword').value = '';
  $('agentPassword').placeholder = '留空保持原有密码不变';
  $('agentVersion').value = profile.version || 'auto';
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
  setBuiltinFields(false);
  $('agentId').readOnly = false;
  $('agentMaxConcurrency').value = 1;
  $('agentEnabled').checked = true;
  $('agentToken').placeholder = '留空表示不修改 / 无 Token';
  $('agentPassword').value = '';
  $('agentPassword').placeholder = 'OpenCode 2.x 的 Basic Auth 密码';
  $('agentVersion').value = 'auto';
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
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
}

$('agentForm').onsubmit = async (event) => {
  event.preventDefault();
  const token = $('agentToken').value.trim();
  const password = $('agentPassword').value.trim();
  const payload = {
    id: $('agentId').value.trim(),
    instanceId: $('agentInstanceId').value.trim() || undefined,
    baseUrl: $('agentBaseUrl').value.trim(),
    version: $('agentVersion').value,
    model: $('agentModel').value.trim() || undefined,
    agent: $('agentName').value.trim() || undefined,
    tags: $('agentTags').value.split(',').map((tag) => tag.trim()).filter(Boolean),
    maxConcurrency: Number($('agentMaxConcurrency').value) || 1,
    enabled: $('agentEnabled').checked,
    internal: $('agentInternal').checked,
    readOnly: $('agentReadOnly').checked,
  };
  if (token) payload.token = token;
  if (password) payload.password = password;
  if (state.editingAgentId) payload.id = state.editingAgentId;
  try {
    await api('/api/admin/agents', { method: 'POST', body: JSON.stringify(payload) });
    toast(`已保存 ${payload.id}`);
    resetAgentForm();
    await loadAgents();
  } catch (error) {
    toast(error.message);
  }
};

$('agentCancelEdit').onclick = resetAgentForm;
$('refreshAgents').onclick = () => loadAgents().catch((error) => toast(error.message));

$('saveToken').onclick = async () => {
  state.token = $('token').value.trim();
  localStorage.setItem('x-token', state.token);
  try {
    await loadAll();
    toast('管理端已连接');
  } catch (error) {
    toast(error.message);
  }
};

$('token').value = state.token;
if (state.token) {
  loadAll().catch((error) => toast(error.message));
}

setInterval(() => {
  loadAdmin().catch(() => {});
  if (!state.editingAgentId) loadAgents().catch(() => {});
}, 4000);
