function adminStorageGet(key) {
  try { return localStorage.getItem(key) || ''; } catch { return ''; }
}

function adminStorageSet(key, value) {
  try { localStorage.setItem(key, value); } catch { /* storage unavailable */ }
}

function adminStorageRemove(key) {
  try { localStorage.removeItem(key); } catch { /* storage unavailable */ }
}

const state = {
  token: adminStorageGet('x-admin-token'),
  editingAgentId: null,
  expired: false,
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

function setButtonBusy(button, busy) {
  if (!button) return;
  button.disabled = busy;
  button.classList.toggle('is-busy', busy);
  if (busy) button.setAttribute('aria-busy', 'true');
  else button.removeAttribute('aria-busy');
}

async function withButtonBusy(button, task) {
  if (button?.disabled) return;
  setButtonBusy(button, true);
  try {
    await task();
  } finally {
    setButtonBusy(button, false);
  }
}

function bindRefresh(id, loader) {
  const button = $(id);
  if (!button) return;
  button.onclick = () => withButtonBusy(button, () => loader().catch((error) => toast(error.message)));
}

function forceAdminLogout() {
  if (state.expired) return;
  state.expired = true;
  state.token = '';
  adminStorageRemove('x-admin-token');
  adminStorageRemove('x-admin-token-expires');
  document.body.classList.add('admin-expired');
  const content = $('adminContent');
  if (content) content.classList.add('hidden');
  location.replace('/?expired=1');
}

async function api(path, options = {}) {
  if (state.expired) throw new Error('管理会话已过期');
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
    forceAdminLogout();
    const error = new Error(data.error || '管理会话已过期，请重新登录');
    error.status = 401;
    throw error;
  }
  if (!response.ok) {
    const error = new Error(data.error || `HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return data;
}

async function loadAll() {
  const results = await Promise.allSettled([
    loadAdmin(), loadAgents(), loadTopology(), loadSecurity(), loadResources(), loadGoalConfig(), loadGoals(),
  ]);
  const failures = results.filter((item) => item.status === 'rejected');
  if (failures.length > 0) {
    // 单个面板失败（4xx/5xx）不应把整个管理端踢回登录页，仅提示
    const first = failures[0].reason;
    if (!first || first.status !== 401) toast(`部分面板加载失败：${first?.message || first}`);
    if (failures.length === results.length) throw first;
  }
}

let totpSetupId = '';

async function loadSecurity() {
  const data = await api('/api/admin/auth/config');
  const required = data.totpRequired === true;
  const managed = data.totpManagedByEnv === true;
  const configured = data.totpConfigured === true;
  $('totpStatus').textContent = required
    ? (managed ? '双因素已开启，当前由 X_ADMIN_TOTP_SECRET 环境变量管理。' : '双因素已开启。')
    : configured ? '双因素已关闭，TOTP 密钥已保留。' : '双因素未开启。';
  $('enableTotp').classList.toggle('hidden', required || managed);
  $('disableTotp').classList.toggle('hidden', !required || managed);
  if (required || managed) $('totpSetup').classList.add('hidden');
}


async function startTotpSetup() {
  $('enableTotp').disabled = true;
  try {
    const data = await api('/api/admin/auth/totp/begin', { method: 'POST' });
    totpSetupId = data.setupId;
    $('totpSecret').textContent = data.secret;
    $('totpUri').value = data.uri;
    $('totpQr').innerHTML = data.qrSvg || '';
    $('totpExpires').textContent = new Date(data.expiresAt).toLocaleString();
    $('totpCode').value = '';
    $('totpSetup').classList.remove('hidden');
    $('enableTotp').classList.add('hidden');
  } catch (error) {
    toast(error.message);
  } finally {
    $('enableTotp').disabled = false;
  }
}

async function confirmTotp() {
  const code = $('totpCode').value.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(code)) return toast('请输入 6 位验证码');
  $('confirmTotp').disabled = true;
  try {
    const data = await api('/api/admin/auth/totp/confirm', {
      method: 'POST',
      body: JSON.stringify({ setupId: totpSetupId, code }),
    });
    if (data.adminToken) {
      state.token = data.adminToken;
      adminStorageSet('x-admin-token', data.adminToken);
    }
    totpSetupId = '';
    $('totpSetup').classList.add('hidden');
    $('totpCode').value = '';
    toast('双因素认证已开启');
    await loadSecurity();
  } catch (error) {
    toast(error.message);
  } finally {
    $('confirmTotp').disabled = false;
  }
}

async function disableTotp() {
  if (!confirm('关闭双因素认证？关闭后管理端和 Web 登录只校验 authToken。')) return;
  $('disableTotp').disabled = true;
  try {
    await api('/api/admin/auth/totp/disable', { method: 'POST' });
    toast('双因素认证已关闭');
    await loadSecurity();
  } catch (error) {
    toast(error.message);
  } finally {
    $('disableTotp').disabled = false;
  }
}

$('disableTotp').onclick = disableTotp;

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${label}已复制`);
  } catch {
    toast('复制失败，请手动选择文本');
  }
}

function formatBytes(value) {
  const bytes = Number(value) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function formatDuration(ms) {
  const value = Math.max(0, Math.round(Number(ms) || 0));
  const seconds = Math.floor(value / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

function formatTime(value) {
  if (!value) return '-';
  return new Date(value).toLocaleTimeString();
}

async function loadResources() {
  const data = await api('/api/admin/resources');
  const processInfo = data.process || {};
  const ws = data.ws || {};
  const sessions = data.sessions || {};
  const interactions = data.interactions || {};
  const outbox = data.outbox || {};
  const pool = data.pool || {};
  const peers = data.peers || {};
  const storage = data.storage || {};
  const bindings = data.bindings || {};
  const bindingSummary = bindings.summary || {};
  const bindingCounters = bindings.counters || {};
  $('resCpu').textContent = `${processInfo.cpuPercent ?? 0}%`;
  $('resRss').textContent = formatBytes(processInfo.rss);
  $('resHeap').textContent = `${formatBytes(processInfo.heapUsed)} / ${formatBytes(processInfo.heapTotal)}`;
  $('resLoop').textContent = `${processInfo.eventLoop?.p99Ms ?? 0} ms`;
  $('resUptime').textContent = formatDuration((processInfo.uptimeSec || 0) * 1000);
  $('resWs').textContent = String(ws.active ?? 0);
  $('resWsSummary').textContent = `当前 ${ws.active ?? 0} · 累计 ${ws.total ?? 0} · 收 ${ws.messagesIn ?? 0} 条 / ${formatBytes(ws.bytesIn)} · 发 ${ws.messagesOut ?? 0} 条 / ${formatBytes(ws.bytesOut)}`;
  const rows = (ws.clients || []).map((client) => `
    <tr>
      <td class="mono">${escapeHtml(client.id || '-')}</td>
      <td class="mono">${escapeHtml(client.remoteAddress || '-')}</td>
      <td>${formatDuration(Date.now() - Number(client.connectedAt || Date.now()))}</td>
      <td>${client.messagesIn ?? 0} / ${client.messagesOut ?? 0}</td>
      <td>${formatBytes(client.bytesIn)} / ${formatBytes(client.bytesOut)}</td>
      <td>${formatBytes(client.bufferedAmount)}</td>
      <td>${formatTime(client.lastSeenAt)}</td>
    </tr>`).join('');
  $('resWsRows').innerHTML = rows || '<tr><td colspan="7" class="muted">暂无连接</td></tr>';
  $('resSessions').textContent = String(sessions.total ?? 0);
  $('resStatuses').textContent = Object.entries(sessions.statuses || {}).map(([key, value]) => `${key}:${value}`).join(' · ') || '-';
  $('resInteractions').textContent = `${interactions.active ?? 0}（pending ${interactions.pending ?? 0}）`;
  $('resOutbox').textContent = `${outbox.pending ?? 0}（max attempts ${outbox.maxAttempts ?? 0}）`;
  $('resPool').textContent = `${pool.active ?? 0} active / ${pool.queued ?? 0} queued`;
  $('resPeers').textContent = `${peers.active?.length ?? 0} active / ${peers.configured ?? 0} configured`;
  $('resStorage').textContent = `DB ${formatBytes(storage.dbBytes)} · WAL ${formatBytes(storage.walBytes)}`;
  $('resBindingsActive').textContent = String(bindingSummary.active ?? 0);
  $('resBindingsTotal').textContent = `总计 ${bindingSummary.total ?? 0} · enabled=${bindings.enabled ? 'yes' : 'no'} · multi=${bindings.multi ? 'yes' : 'no'}`;
  $('resBindingsParked').textContent = String(bindingSummary.parked ?? 0);
  $('resBindingsOldest').textContent = bindingSummary.oldestParkedAt
    ? `最久 ${formatDuration(Date.now() - Number(bindingSummary.oldestParkedAt))}`
    : '暂无 parked';
  $('resBindingsStale').textContent = String(bindingSummary.stale ?? 0);
  $('resBindingsProviders').textContent = Object.entries(bindingSummary.byProvider || {})
    .map(([key, value]) => `${key}:${value}`)
    .join(' · ') || '-';
  $('resBindingsResume').textContent = `${bindingCounters.resumed ?? 0} / ${bindingCounters.rebuilt ?? 0}`;
  $('resBindingsReaped').textContent = `reaped ${bindingCounters.reaped ?? 0} · closed ${bindingCounters.closed ?? 0}`;
  const bindingStates = Object.entries(bindingSummary.byState || {})
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const bindingHints = {
    active: '当前正在使用',
    idle: '最近一轮已完成，仍保留句柄',
    parked: '切走后保留，切回可复用',
    stale: '对端断线/重启，等待 resume',
    provisioning: '正在建立',
    closing: '正在关闭',
    closed: '已释放',
    failed: '建立/恢复失败',
  };
  $('resBindingRows').innerHTML = bindingStates.length
    ? bindingStates.map(([state, count]) => `
      <tr>
        <td class="mono">${escapeHtml(state)}</td>
        <td>${count ?? 0}</td>
        <td class="muted">${escapeHtml(bindingHints[state] || '-')}</td>
      </tr>`).join('')
    : '<tr><td colspan="3" class="muted">暂无绑定</td></tr>';
}

let mermaidPromise;
let mermaidThemeKey = '';

function mermaidThemeVariables(theme) {
  if (theme === 'spring') {
    return {
      background: '#f7fbff',
      primaryColor: '#ffffff',
      primaryTextColor: '#213247',
      primaryBorderColor: '#9cc6f5',
      lineColor: '#6da9df',
      fontSize: '13px',
      clusterBkg: '#eef7ff',
      clusterBorder: '#b9d7f0',
      edgeLabelBackground: '#f7fbff',
    };
  }
  if (theme === 'tech') {
    return {
      background: '#08111c',
      primaryColor: '#102235',
      primaryTextColor: '#e7f5ff',
      primaryBorderColor: '#36c8e8',
      lineColor: '#4e9dba',
      fontSize: '13px',
      clusterBkg: '#0b1a29',
      clusterBorder: '#23445f',
      edgeLabelBackground: '#08111c',
    };
  }
  return {
    background: '#0f1220',
    primaryColor: '#242a45',
    primaryTextColor: '#e8ecff',
    primaryBorderColor: '#4c5bd4',
    lineColor: '#7d86c9',
    fontSize: '13px',
    clusterBkg: '#141830',
    clusterBorder: '#39406b',
    edgeLabelBackground: '#0f1220',
  };
}

async function getMermaid() {
  const theme = document.documentElement.dataset.theme || 'default';
  if (!mermaidPromise || mermaidThemeKey !== theme) {
    mermaidThemeKey = theme;
    mermaidPromise = import('https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs').then((module) => {
      const mermaid = module.default;
      mermaid.initialize({
        startOnLoad: false,
        theme: 'base',
        fontFamily: 'Roboto, "PingFang SC", sans-serif',
        themeVariables: mermaidThemeVariables(theme),
      });
      return mermaid;
    });
  }
  return mermaidPromise;
}

let topologyBusy = false;
let topologyQueued = false;
let topologySignature = '';

async function loadTopology() {
  if (topologyBusy) {
    topologyQueued = true;
    return;
  }
  topologyBusy = true;
  try {
    const data = await api('/api/admin/topology');
    await renderTopology(data);
  } finally {
    topologyBusy = false;
    if (topologyQueued) {
      topologyQueued = false;
      void loadTopology().catch(() => {});
    }
  }
}

async function renderTopology(data) {
  const mermaid = await getMermaid();
  const safe = (value) => String(value ?? '').replace(/[^a-zA-Z0-9_]/g, '_');
  const label = (value) => String(value ?? '').replace(/["\\\n<>]/g, ' ').trim();
  const node = data.node || {};
  const access = data.access || {};
  const pool = data.pool || {};
  const localAgents = data.localAgents || [];
  const localInstances = data.localInstances || [];
  const endpoints = data.endpoints || [];
  const useEndpoints = endpoints.length > 0;
  const peers = data.peers || [];
  const meta = `接入端 ${access.websocketClients ?? 0} WS · 本地 Profile ${localAgents.length} 个 · Endpoint ${endpoints.length || localInstances.length} 个 · Peer ${peers.length} 个 · 远端 Agent ${peers.reduce((sum, peer) => sum + (peer.agents || []).length, 0)} 个`;
  const signature = JSON.stringify({ node, access, pool, localAgents, localInstances, endpoints, peers });
  if (signature === topologySignature) {
    $('topologyMeta').textContent = meta;
    return;
  }
  const lines = ['flowchart LR'];

  lines.push('  subgraph ACCESS["接入端"]');
  lines.push(`    WEB["Web 接入 :${label(access.webPort ?? node.webPort)}<br/>WS clients: ${label(access.websocketClients ?? 0)}"]`);
  lines.push(`    ADMIN["管理端 :${label(access.adminPort ?? node.adminPort)}<br/>HTTP / Admin API"]`);
  lines.push('  end');
  lines.push(`  X["X · ${label(node.id)}<br/>${label(node.fingerprint || '')}"]`);
  lines.push('  WEB -->|"HTTP / WS"| X');
  lines.push('  ADMIN -.->|"HTTP"| X');

  lines.push(`  POOL["Agent 池<br/>profiles ${label(pool.profiles ?? localAgents.length)}<br/>healthy ${label(pool.healthy ?? 0)} · active ${label(pool.active ?? 0)} · queued ${label(pool.queued ?? 0)}"]`);
  lines.push('  X --> POOL');

  const instances = useEndpoints
    ? endpoints.map((endpoint) => ({
        instanceId: endpoint.endpointId,
        endpointId: endpoint.endpointId,
        baseUrl: endpoint.baseUrl,
        healthy: endpoint.healthy,
        streamHealthy: endpoint.streamHealthy,
        active: endpoint.active,
        queued: endpoint.queued,
        maxConcurrency: endpoint.maxConcurrency,
        profiles: endpoint.profiles || [],
      }))
    : localInstances.length > 0
      ? localInstances
      : Object.values(localAgents.reduce((acc, agent) => {
          const key = agent.instanceId || agent.id;
          acc[key] ||= { instanceId: key, baseUrl: agent.baseUrl, healthy: agent.healthy, active: 0, queued: 0, profiles: [] };
          acc[key].profiles.push(agent);
          acc[key].active += agent.active ?? 0;
          acc[key].queued += agent.queued ?? 0;
          return acc;
        }, {}));
  if (instances.length > 0) lines.push('  subgraph INSTANCES["本机上游 Endpoint"]');
  for (const instance of instances) {
    const id = safe(`instance_${instance.instanceId}`);
    const health = instance.healthy === false ? 'down' : instance.healthy === true ? 'healthy' : 'unknown';
    const stream = instance.streamHealthy === true ? 'stream healthy' : instance.streamHealthy === false ? 'stream down' : '';
    const profileCount = Array.isArray(instance.profiles) ? instance.profiles.length : 0;
    lines.push(`    ${id}["${label(instance.instanceId)}<br/>${label(instance.baseUrl)}<br/>${label(health)}${stream ? ' · ' + label(stream) : ''}<br/>profiles ${label(profileCount)} · active ${label(instance.active ?? 0)} · queued ${label(instance.queued ?? 0)}"]`);
  }
  if (instances.length > 0) lines.push('  end');
  for (const instance of instances) {
    const id = safe(`instance_${instance.instanceId}`);
    lines.push(`  POOL --> ${id}`);
  }

  if (localAgents.length > 0) lines.push('  subgraph LOCAL["本机 Agent Profile"]');
  for (const agent of localAgents) {
    const id = safe(`local_${agent.id}`);
    const status = agent.enabled === false ? 'disabled' : agent.healthy === false ? 'down' : agent.healthy === true ? 'healthy' : 'unknown';
    const flags = [agent.builtin ? 'built-in' : '', agent.internal ? 'internal' : '', agent.readOnly ? 'readOnly' : ''].filter(Boolean).join(' · ');
    const tags = (agent.tags || []).join(' · ') || 'no tags';
    lines.push(`    ${id}["${label(agent.id)}<br/>${label(tags)}<br/>${label(status)}${flags ? '<br/>' + label(flags) : ''}"]`);
  }
  if (localAgents.length > 0) lines.push('  end');
  for (const agent of localAgents) {
    const profileId = safe(`local_${agent.id}`);
    const instanceKey = useEndpoints ? (agent.endpointId || agent.instanceId || agent.id) : (agent.instanceId || agent.id);
    const instanceId = safe(`instance_${instanceKey}`);
    lines.push(`  ${instanceId} --> ${profileId}`);
  }

  for (const peer of peers) {
    const peerId = safe(`peer_${peer.id}`);
    const status = peer.active ? (peer.ready ? 'ready' : 'connected / describing') : (peer.manualDisconnected ? 'manual disconnected' : peer.state || 'offline');
    lines.push(`  ${peerId}["远端 X · ${label(peer.id)}<br/>${label(status)}<br/>${label(peer.url)}"]`);
    lines.push(`  X ${peer.active ? '-->' : '-.->'}|"WSS /peer"| ${peerId}`);
    const agents = peer.agents || [];
    if (agents.length === 0) continue;
    lines.push(`  subgraph REMOTE_${peerId}["${label(peer.id)} · 远端 Agent"]`);
    for (const agent of agents) {
      const id = safe(`remote_${peer.id}_${agent.agentId}`);
      lines.push(`    ${id}["${label(agent.agentId)}<br/>${label(agent.instanceId)}<br/>${label((agent.tags || []).join(' · ') || 'no tags')}<br/>${label(agent.status)}"]`);
    }
    lines.push('  end');
    for (const agent of agents) {
      const id = safe(`remote_${peer.id}_${agent.agentId}`);
      lines.push(`  ${peerId} --> ${id}`);
    }
  }

  lines.push('  classDef internal fill:#2a2140,stroke:#7a5cf0,color:#e8ecff;');
  lines.push('  classDef builtin fill:#163a32,stroke:#22c3a6,color:#e8ecff;');
  for (const agent of localAgents) {
    if (agent.internal) lines.push(`  class ${safe(`local_${agent.id}`)} internal;`);
    if (agent.builtin) lines.push(`  class ${safe(`local_${agent.id}`)} builtin;`);
  }

  const code = lines.join('\n');
  try {
    const { svg } = await mermaid.render('xroute-topology-svg', code);
    const diagram = $('topologyDiagram');
    const pageTop = window.scrollY;
    const diagramTop = diagram.scrollTop;
    diagram.innerHTML = svg;
    diagram.scrollTop = diagramTop;
    window.scrollTo(0, pageTop);
    window.topologyFlow?.attach(diagram);
    $('topologyMeta').textContent = meta;
    topologySignature = signature;
  } catch (error) {
    $('topologyDiagram').innerHTML = `<pre class="mono">${escapeHtml(code)}</pre>`;
    $('topologyMeta').textContent = `拓扑渲染失败：${error.message}`;
  }
}

async function loadAdmin() {
  const data = await api('/api/admin/peers');
  $('adminNodeId').textContent = data.nodeId || '-';
  $('adminFingerprint').textContent = data.identity?.fingerprint || '-';
  $('adminPublicKey').value = data.identity?.publicKey || '';
  const peers = data.peers || [];
  const activePeers = peers.filter((peer) => peer.active).length;
  $('nodeInfo').textContent = `${data.nodeId || 'X'} 管理端 · ${peers.length} peers`;
  const status = $('adminStatus');
  if (status) {
    status.textContent = activePeers > 0 ? `${activePeers} 条链路在线` : '管理端在线';
    status.className = `status-pill ${activePeers > 0 ? 'ok' : 'idle'}`;
  }
  renderPeers(peers);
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
    const error = peer.lastError;
    const statusText = peer.active ? '已连接' : error ? '连接异常' : peer.manualDisconnected ? '已断开' : peer.state;
    const badgeClass = peer.active ? 'ok' : error || peer.manualDisconnected ? 'off' : 'idle';
    const errorHtml = error
      ? `<div class="peer-error" title="${escapeHtml(new Date(error.at).toLocaleString())}">${escapeHtml(error.source || 'error')} · ${escapeHtml(error.message || '')}${error.code ? ` [${escapeHtml(error.code)}]` : ''}<span>${escapeHtml(formatTime(error.at))}</span></div>`
      : '';
    row.innerHTML = `
      <td class="mono">${escapeHtml(peer.id)}</td>
      <td class="mono">${escapeHtml(peer.url)}</td>
      <td>${escapeHtml(peer.direction)}</td>
      <td><span class="badge ${badgeClass}">${escapeHtml(statusText)}</span>${errorHtml}</td>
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
  const button = event.submitter || $('peerForm').querySelector('button[type="submit"]');
  const payload = {
    id: $('peerId').value.trim(),
    url: $('peerUrl').value.trim(),
    publicKey: $('peerPublicKey').value.trim(),
    direction: $('peerDirection').value,
  };
  setButtonBusy(button, true);
  try {
    await api('/api/admin/peers', { method: 'POST', body: JSON.stringify(payload) });
    toast(`已保存 ${payload.id}`);
    $('peerForm').reset();
    await loadAdmin();
  } catch (error) {
    toast(error.message);
  } finally {
    setButtonBusy(button, false);
  }
};

bindRefresh('refreshPeers', loadAdmin);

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


// ==================== 目标验收（Goal Loop） ====================

let goalConfigState = null;

const GOAL_STATUS_TEXT = {
  pending: '准备中',
  running: '执行中',
  waiting_input: '等待输入',
  judging: '评审中',
  passed: '已达成',
  exhausted: '未达线',
  cancelled: '已取消',
  interrupted: '已中断',
  failed: '失败',
};

function goalIsActive(status) {
  return ['pending', 'running', 'waiting_input', 'judging'].includes(status);
}

const MODEL_DEFAULT_OPTION = '留空沿用 profile/实例默认模型';

/**
 * 评审/拆解模型下拉：候选来自所选 profile 对应 opencode 实例的模型列表。
 *
 * 先同步渲染「默认 + 当前值」，再异步补全候选，避免实例不可达时阻塞页面
 * 或把用户已保存的模型值清空。
 */
async function loadModelOptions({ selectId, hintId, profileId, current = '' }) {
  const select = $(selectId);
  if (!select) return;
  const hint = hintId ? $(hintId) : null;
  select.innerHTML = '';
  const fallback = document.createElement('option');
  fallback.value = '';
  fallback.textContent = MODEL_DEFAULT_OPTION;
  select.appendChild(fallback);
  if (current) {
    const option = document.createElement('option');
    option.value = current;
    option.textContent = `${current}（当前配置）`;
    select.appendChild(option);
  }
  select.value = current || '';
  if (hint) hint.textContent = '';
  if (!profileId) return;

  try {
    const data = await api('/api/admin/agents/catalog', {
      method: 'POST',
      body: JSON.stringify({ profileId }),
    });
    const models = data.models || [];
    for (const model of models) {
      const value = String(model.value || '');
      if (!value || value === current) continue;
      const option = document.createElement('option');
      option.value = value;
      option.textContent = String(model.label || value);
      select.appendChild(option);
    }
    select.value = current || '';
    if (hint) {
      hint.textContent = data.warning
        ? `⚠️ ${data.warning}`
        : `已加载 ${models.length} 个可选模型`;
    }
  } catch (error) {
    const message = String(error.message || '');
    if (hint) {
      hint.textContent = /baseUrl/i.test(message)
        ? '该 Agent 未配置实例地址，无法列出模型；可留空使用默认模型'
        : `模型列表加载失败：${message}（保留当前配置值）`;
    }
  }
}

async function loadGoalConfig() {
  const data = await api('/api/admin/goal/config');
  goalConfigState = data;
  const config = data.config || {};
  const judge = config.judge || {};
  $('goalEnabled').checked = config.enabled !== false;
  const profileSelect = $('goalJudgeProfile');
  profileSelect.innerHTML = '';
  for (const profile of data.profiles || []) {
    const option = document.createElement('option');
    option.value = profile.id;
    option.textContent = `${profile.id}${profile.internal ? '（内置）' : ''}${profile.model ? ` · ${profile.model}` : ''}`;
    profileSelect.appendChild(option);
  }
  if (judge.profileId && ![...profileSelect.options].some((option) => option.value === judge.profileId)) {
    const option = document.createElement('option');
    option.value = judge.profileId;
    option.textContent = `${judge.profileId}（未在 Agent 池中）`;
    profileSelect.appendChild(option);
  }
  profileSelect.value = judge.profileId || 'x-router';
  // 先同步设置当前值，候选异步补齐（实例不可达时不阻塞表单）
  void loadModelOptions({ selectId: 'goalJudgeModel', hintId: 'goalJudgeModelHint', profileId: judge.profileId || 'x-router', current: judge.model || '' });
  $('goalJudgeTimeout').value = judge.timeoutMs || 120000;
  const subgoals = config.subgoals || {};
  const planner = subgoals.planner || {};
  const plannerSelect = $('goalPlannerProfile');
  plannerSelect.innerHTML = '';
  for (const profile of data.profiles || []) {
    const option = document.createElement('option');
    option.value = profile.id;
    option.textContent = `${profile.id}${profile.internal ? '（内置）' : ''}${profile.model ? ` · ${profile.model}` : ''}`;
    plannerSelect.appendChild(option);
  }
  if (planner.profileId && ![...plannerSelect.options].some((option) => option.value === planner.profileId)) {
    const option = document.createElement('option');
    option.value = planner.profileId;
    option.textContent = `${planner.profileId}（未在 Agent 池中）`;
    plannerSelect.appendChild(option);
  }
  plannerSelect.value = planner.profileId || 'x-router';
  void loadModelOptions({ selectId: 'goalPlannerModel', hintId: 'goalPlannerModelHint', profileId: planner.profileId || 'x-router', current: planner.model || '' });
  $('goalPlannerTimeout').value = planner.timeoutMs || 3600000;
  $('goalSubgoalsEnabled').checked = subgoals.enabled !== false;
  $('goalSubgoalsDefault').checked = subgoals.defaultEnabled === true;
  $('goalMaxSubgoals').value = subgoals.maxSubgoals || 8;
  $('goalQuestionsPerSubgoal').value = subgoals.questionsPerSubgoal ?? 2;
  $('goalMaxRoundsPerSubgoal').value = subgoals.maxRoundsPerSubgoal || 3;
  $('goalOnPlannerError').value = subgoals.onPlannerError || 'fallback_direct';
  $('goalAllowSkip').checked = subgoals.allowSkip === true;
  $('goalAllowEdit').checked = subgoals.allowEdit !== false;
  $('goalFinalOverallCheck').checked = subgoals.finalOverallCheck === true;
  $('goalStrictness').value = String(config.strictness || 3);
  $('goalPassScore').value = config.passScore === null || config.passScore === undefined ? '' : config.passScore;
  $('goalMaxRounds').value = config.maxRounds || 5;
  $('goalRoundTimeoutMin').value = Math.round((config.roundTimeoutMs || 1800000) / 60000);
  $('goalMaxDurationMin').value = Math.round((config.maxDurationMs || 7200000) / 60000);
  $('goalNoProgressRounds').value = config.noProgressRounds || 2;
  $('goalMinScoreDelta').value = config.minScoreDelta ?? 2;
  $('goalOnExhausted').value = config.onExhausted || 'deliver_best';
  $('goalOnJudgeError').value = config.onJudgeError || 'retry_then_deliver_best';
  $('goalMaxConcurrent').value = config.maxConcurrentGoals || 2;
  $('goalPinWorker').checked = config.pinWorker !== false;

  const inspection = config.inspection || {};
  $('goalInspectionEnabled').checked = inspection.enabled !== false;
  $('goalInspectionMaxMembers').value = inspection.maxMembers || 5;
  $('goalInspectionMaxParallel').value = inspection.maxParallel || 3;
  $('goalInspectionMemberTimeout').value = Math.round((inspection.memberTimeoutMs || 90000) / 1000);
  $('goalInspectionTotalTimeout').value = Math.round((inspection.totalTimeoutMs || 180000) / 1000);
  $('goalInspectionOnMemberError').value = inspection.onMemberError || 'skip';
  $('goalInspectionIncludeEvidence').checked = inspection.includeEvidence !== false;
  const leadSelect = $('goalInspectionLeadProfile');
  leadSelect.innerHTML = '<option value="">沿用评审 Agent</option>';
  for (const profile of data.profiles || []) {
    const option = document.createElement('option');
    option.value = profile.id;
    option.textContent = `${profile.id}${profile.internal ? '（内置）' : ''}`;
    leadSelect.appendChild(option);
  }
  leadSelect.value = inspection.lead?.profileId || '';
  void loadModelOptions({
    selectId: 'goalInspectionLeadModel',
    hintId: null,
    profileId: inspection.lead?.profileId || judge.profileId || 'x-router',
    current: inspection.lead?.model || '',
  });
  await loadInspectorsAdmin().catch(() => undefined);

  updateGoalThreshold();
  await loadGoalTemplate().catch((error) => {
    const status = $('goalTemplateStatus');
    if (status) status.textContent = `模板加载失败：${error.message}`;
  });
}

/** 读取评审模板（自定义 / 内置）与可用占位符。 */
async function loadGoalTemplate() {
  const data = await api('/api/admin/goal/judge-template');
  const template = data.template || '';
  const custom = template.length > 0;
  $('goalTemplateCustom').checked = custom;
  // 未启用自定义时展示内置模板，方便用户在此基础上修改。
  $('goalTemplateText').value = custom ? template : (data.defaultTemplate || '');
  const placeholders = (data.placeholders || []).map((name) => `{{${name}}}`).join(' ');
  const required = (data.requiredPlaceholders || []).map((name) => `{{${name}}}`).join(' ');
  $('goalTemplatePlaceholders').textContent = `可用占位符：${placeholders}；必需：${required}`;
  $('goalTemplateStatus').textContent = custom ? '当前使用自定义模板' : '当前使用内置模板';
}

async function saveGoalTemplate() {
  const button = $('goalTemplateSaveBtn');
  await withButtonBusy(button, async () => {
    const custom = $('goalTemplateCustom').checked;
    const template = custom ? $('goalTemplateText').value : '';
    try {
      await api('/api/admin/goal/judge-template', {
        method: 'POST',
        body: JSON.stringify({ template }),
      });
      $('goalTemplateStatus').textContent = template ? '已保存自定义模板，下一个目标生效' : '已恢复内置模板，下一个目标生效';
      toast('评审模板已保存');
      await loadGoalConfig();
    } catch (error) {
      $('goalTemplateStatus').textContent = `保存失败：${error.message}`;
      toast(error.message);
    }
  });
}

/** 让 agent 生成一版模板草稿；仅填入编辑框，不自动保存。 */
async function generateGoalTemplate() {
  const button = $('goalTemplateAgenticBtn');
  await withButtonBusy(button, async () => {
    $('goalTemplateStatus').textContent = 'Agentic 生成中，请稍候…';
    try {
      const data = await api('/api/admin/goal/judge-template/generate', {
        method: 'POST',
        body: JSON.stringify({
          hint: $('goalTemplateHint').value.trim(),
          current: $('goalTemplateCustom').checked ? $('goalTemplateText').value : '',
        }),
      });
      $('goalTemplateText').value = data.template || '';
      $('goalTemplateCustom').checked = true;
      $('goalTemplateStatus').textContent = '已生成草稿：确认后点「保存」才会生效';
    } catch (error) {
      $('goalTemplateStatus').textContent = `生成失败：${error.message}`;
      toast(error.message);
    }
  });
}

function updateGoalThreshold() {
  const levels = goalConfigState?.strictnessLevels || [];
  const level = Number($('goalStrictness').value) || 3;
  const custom = $('goalPassScore').value.trim();
  const threshold = custom === ''
    ? (levels.find((item) => Number(item.value) === level)?.threshold ?? 80)
    : Number(custom);
  $('goalEffectiveThreshold').value = Number.isFinite(threshold) ? `${Math.round(threshold)} 分` : '';
}

async function saveGoalConfig(event) {  event.preventDefault();
  const button = $('goalSaveBtn');
  await withButtonBusy(button, async () => {
    try {
      const payload = {
        config: {
          enabled: $('goalEnabled').checked,
          judge: {
            profileId: $('goalJudgeProfile').value,
            model: $('goalJudgeModel').value.trim(),
            timeoutMs: Number($('goalJudgeTimeout').value) || 120000,
          },
          subgoals: {
            enabled: $('goalSubgoalsEnabled').checked,
            defaultEnabled: $('goalSubgoalsDefault').checked,
            planner: {
              profileId: $('goalPlannerProfile').value,
              model: $('goalPlannerModel').value.trim(),
              timeoutMs: Number($('goalPlannerTimeout').value) || 3600000,
            },
            maxSubgoals: Number($('goalMaxSubgoals').value) || 8,
            questionsPerSubgoal: Number($('goalQuestionsPerSubgoal').value) || 0,
            maxRoundsPerSubgoal: Number($('goalMaxRoundsPerSubgoal').value) || 3,
            requireConfirm: true,
            allowEdit: $('goalAllowEdit').checked,
            allowSkip: $('goalAllowSkip').checked,
            finalOverallCheck: $('goalFinalOverallCheck').checked,
            onPlannerError: $('goalOnPlannerError').value,
            newWorkerSessionPerSubgoal: false,
          },
          strictness: Number($('goalStrictness').value) || 3,
          passScore: $('goalPassScore').value.trim() === '' ? null : Number($('goalPassScore').value),
          maxRounds: Number($('goalMaxRounds').value) || 5,
          roundTimeoutMs: Math.max(1, Number($('goalRoundTimeoutMin').value) || 30) * 60000,
          maxDurationMs: Math.max(1, Number($('goalMaxDurationMin').value) || 120) * 60000,
          noProgressRounds: Number($('goalNoProgressRounds').value) || 2,
          minScoreDelta: Number($('goalMinScoreDelta').value) || 0,
          onExhausted: $('goalOnExhausted').value,
          onJudgeError: $('goalOnJudgeError').value,
          pinWorker: $('goalPinWorker').checked,
          maxConcurrentGoals: Number($('goalMaxConcurrent').value) || 2,
          inspection: {
            enabled: $('goalInspectionEnabled').checked,
            maxMembers: Number($('goalInspectionMaxMembers').value) || 5,
            maxParallel: Number($('goalInspectionMaxParallel').value) || 3,
            memberTimeoutMs: Math.max(5, Number($('goalInspectionMemberTimeout').value) || 90) * 1000,
            totalTimeoutMs: Math.max(10, Number($('goalInspectionTotalTimeout').value) || 180) * 1000,
            onMemberError: $('goalInspectionOnMemberError').value,
            includeEvidence: $('goalInspectionIncludeEvidence').checked,
            defaultMemberIds: [...($('goalInspectionDefaults').selectedOptions || [])].map((option) => option.value),
            lead: {
              profileId: $('goalInspectionLeadProfile').value,
              model: $('goalInspectionLeadModel').value.trim(),
              timeoutMs: 120000,
            },
          },
        },
      };
      const data = await api('/api/admin/goal/config', { method: 'POST', body: JSON.stringify(payload) });
      goalConfigState = { ...goalConfigState, config: data.config, effectiveThreshold: data.effectiveThreshold };
      $('goalEffectiveThreshold').value = `${data.effectiveThreshold} 分`;
      $('goalFormStatus').textContent = `已保存，下一个目标生效（判别线 ${data.effectiveThreshold} 分）`;
      toast('目标验收策略已保存');
    } catch (error) {
      $('goalFormStatus').textContent = `保存失败：${error.message}`;
      toast(error.message);
    }
  });
}

async function loadGoals() {
  const data = await api('/api/admin/goals?limit=50');
  renderGoals(data.goals || []);
}

function renderGoals(goals) {
  const tbody = $('goalRows');
  if (!tbody) return;
  if (goals.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="muted">暂无目标</td></tr>';
    return;
  }
  tbody.innerHTML = goals.map((goal) => {
    const cancel = goalIsActive(goal.status)
      ? `<button class="ghost" data-goal-cancel="${escapeHtml(goal.id)}">取消</button>`
      : '';
    return `<tr>
      <td title="${escapeHtml(goal.goal || '')}">${escapeHtml((goal.goal || '').slice(0, 60))}</td>
      <td class="mono" title="${escapeHtml(goal.sessionId || '')}">${escapeHtml((goal.sessionId || '').slice(0, 12))}</td>
      <td>${escapeHtml(GOAL_STATUS_TEXT[goal.status] || goal.status)}</td>
      <td>${Number(goal.round) || 0}/${Number(goal.maxRounds) || 0}</td>
      <td>${Number(goal.bestScore) >= 0 ? Number(goal.bestScore) : '-'}</td>
      <td>${escapeHtml(formatTime(goal.createdAt))}</td>
      <td>${cancel}</td>
    </tr>`;
  }).join('');
  for (const button of tbody.querySelectorAll('[data-goal-cancel]')) {
    button.onclick = () => withButtonBusy(button, async () => {
      try {
        await api(`/api/admin/goals/${encodeURIComponent(button.dataset.goalCancel)}/cancel`, { method: 'POST' });
        toast('目标已取消');
        await loadGoals();
      } catch (error) {
        toast(error.message);
      }
    });
  }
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
      <td>${(profile.tags || []).map(escapeHtml).join(' · ') || '<span class="muted">no tags</span>'}${profile.model ? '<div class="muted mono">' + escapeHtml(profile.model) + '</div>' : ''}${profile.workdir ? '<div class="muted mono">cwd: ' + escapeHtml(profile.workdir) + '</div>' : ''}</td>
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
    remove.disabled = profile.internal || !!profile.builtin;
    remove.onclick = () => agentRemove(profile, remove);
    actions.append(test, edit, toggle, remove);
    tbody.appendChild(row);
  }
}

function setBuiltinFields(builtin) {
  $('agentInstanceId').disabled = builtin;
}

function clearCatalogOptions() {
  $('agentModelOptions').innerHTML = '';
  $('agentAgentOptions').innerHTML = '';
  $('agentWorkdirOptions').innerHTML = '';
  $('agentCatalogStatus').textContent = '';
}

function fillCatalogOptions(id, options) {
  const list = $(id);
  list.innerHTML = '';
  for (const option of options || []) {
    const el = document.createElement('option');
    el.value = String(option.value || '');
    el.label = String(option.label || option.value || '');
    list.appendChild(el);
  }
}

async function loadAgentCatalog(options = {}) {
  const baseUrl = $('agentBaseUrl').value.trim();
  if (!baseUrl) {
    if (!options.silent) toast('请先填写 Base URL');
    return;
  }
  const button = $('agentLoadCatalog');
  const status = $('agentCatalogStatus');
  if (button) button.disabled = true;
  if (status) status.textContent = '正在连接 opencode 并加载模型/Agent/工作目录…';
  try {
    const data = await api('/api/admin/agents/catalog', {
      method: 'POST',
      body: JSON.stringify({
        profileId: state.editingAgentId || undefined,
        baseUrl,
        token: $('agentToken').value.trim() || undefined,
        password: $('agentPassword').value.trim() || undefined,
        version: $('agentVersion').value,
      }),
    });
    fillCatalogOptions('agentModelOptions', data.models);
    fillCatalogOptions('agentAgentOptions', data.agents);
    fillCatalogOptions('agentWorkdirOptions', data.paths);
    if (status) {
      status.textContent = data.warning
        ? `⚠️ ${data.warning}`
        : `已加载 ${data.models?.length || 0} 个模型、${data.agents?.length || 0} 个 Agent、${data.paths?.length || 0} 个工作目录`;
    }
  } catch (error) {
    if (status) status.textContent = `加载失败：${error.message}`;
    if (!options.silent) toast(error.message);
  } finally {
    if (button) button.disabled = false;
  }
}

function editAgent(profile) {
  state.editingAgentId = profile.id;
  const builtin = !!profile.builtin;
  setBuiltinFields(builtin);
  $('agentFormTitle').textContent = builtin ? '编辑内置决策 Agent（ID / 实例 ID 固定）' : `编辑 ${profile.id}`;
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
  $('agentWorkdir').value = profile.workdir || '';
  $('agentTags').value = (profile.tags || []).join(', ');
  $('agentMaxConcurrency').value = profile.maxConcurrency || 1;
  $('agentEnabled').checked = profile.enabled !== false;
  $('agentInternal').checked = !!profile.internal;
  $('agentReadOnly').checked = !!profile.readOnly;
  $('agentBaseUrl').focus();
  void loadAgentCatalog({ silent: true });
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
  $('agentPassword').placeholder = 'OpenCode v1/v2 Basic Auth 密码';
  $('agentVersion').value = 'auto';
  clearCatalogOptions();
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
  const button = event.submitter || $('agentForm').querySelector('button[type="submit"]');
  const token = $('agentToken').value.trim();
  const password = $('agentPassword').value.trim();
  const payload = {
    id: $('agentId').value.trim(),
    mode: state.editingAgentId ? 'update' : 'create',
    instanceId: $('agentInstanceId').value.trim() || undefined,
    baseUrl: $('agentBaseUrl').value.trim(),
    version: $('agentVersion').value,
    model: $('agentModel').value.trim() || undefined,
    agent: $('agentName').value.trim() || undefined,
    workdir: $('agentWorkdir').value.trim() || undefined,
    tags: $('agentTags').value.split(',').map((tag) => tag.trim()).filter(Boolean),
    maxConcurrency: Number($('agentMaxConcurrency').value) || 1,
    enabled: $('agentEnabled').checked,
    internal: $('agentInternal').checked,
    readOnly: $('agentReadOnly').checked,
  };
  if (token) payload.token = token;
  if (password) payload.password = password;
  if (state.editingAgentId) payload.id = state.editingAgentId;
  setButtonBusy(button, true);
  try {
    await api('/api/admin/agents', { method: 'POST', body: JSON.stringify(payload) });
    toast(`已保存 ${payload.id}`);
    resetAgentForm();
    await loadAgents();
  } catch (error) {
    toast(error.message);
  } finally {
    setButtonBusy(button, false);
  }
};

$('agentCancelEdit').onclick = resetAgentForm;
$('agentLoadCatalog').onclick = () => loadAgentCatalog().catch((error) => toast(error.message));
$('agentBaseUrl').addEventListener('change', () => loadAgentCatalog({ silent: true }));
bindRefresh('refreshAgents', loadAgents);
bindRefresh('refreshGoals', async () => {
  await loadGoalConfig();
  await loadGoals();
});
$('goalForm').addEventListener('submit', saveGoalConfig);
$('goalJudgeProfile').addEventListener('change', () => {
  void loadModelOptions({
    selectId: 'goalJudgeModel',
    hintId: 'goalJudgeModelHint',
    profileId: $('goalJudgeProfile').value,
    current: $('goalJudgeModel').value,
  });
});
$('goalPlannerProfile').addEventListener('change', () => {
  void loadModelOptions({
    selectId: 'goalPlannerModel',
    hintId: 'goalPlannerModelHint',
    profileId: $('goalPlannerProfile').value,
    current: $('goalPlannerModel').value,
  });
});
$('inspectorAddBtn').addEventListener('click', () => startCreateInspector());
$('inspectorForm').addEventListener('submit', saveInspector);
$('inspectorPromptAgentic').addEventListener('click', () => {
  void generateInspectorFocusDraft();
});
$('inspectorTemplateAgentic').addEventListener('click', () => {
  void generateInspectorTemplateDraft();
});
$('inspectorTemplateFill').addEventListener('click', () => {
  if (!inspectorDefaultTemplate) {
    $('inspectorTemplateStatus').textContent = '内置模板尚未加载，请先刷新。';
    return;
  }
  $('inspectorTemplate').value = inspectorDefaultTemplate;
  $('inspectorTemplateStatus').textContent = '已填入内置模板，可直接修改后保存。';
});
$('inspectorResetBtn').addEventListener('click', resetInspectorForm);
$('inspectorProfile').addEventListener('change', () => {
  void loadModelOptions({
    selectId: 'inspectorModel',
    hintId: null,
    profileId: $('inspectorProfile').value,
    current: $('inspectorModel').value,
  });
});
$('goalInspectionLeadProfile').addEventListener('change', () => {
  void loadModelOptions({
    selectId: 'goalInspectionLeadModel',
    hintId: null,
    profileId: $('goalInspectionLeadProfile').value || $('goalJudgeProfile').value,
    current: $('goalInspectionLeadModel').value,
  });
});
bindRefresh('refreshInspectors', loadInspectorsAdmin);
$('goalTemplateAgenticBtn').addEventListener('click', generateGoalTemplate);
$('goalTemplateSaveBtn').addEventListener('click', saveGoalTemplate);
$('goalStrictness').addEventListener('change', updateGoalThreshold);
$('goalPassScore').addEventListener('input', updateGoalThreshold);
bindRefresh('refreshTopology', loadTopology);
bindRefresh('refreshResources', loadResources);
function setupAdminNav() {
  const root = $('adminContent');
  const nav = $('adminNav');
  if (!root || !nav) return;
  const buttons = [...nav.querySelectorAll('button[data-target]')];
  const activate = (id, updateHash = true) => {
    for (const button of buttons) {
      const active = button.dataset.target === id;
      button.classList.toggle('active', active);
      button.setAttribute('aria-current', active ? 'page' : 'false');
    }
    if (updateHash && id) history.replaceState(null, '', `#${id}`);
  };
  for (const button of buttons) {
    button.onclick = () => {
      const target = $(button.dataset.target);
      if (!target) return;
      activate(button.dataset.target);
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
  }
  const initial = location.hash.slice(1);
  if (buttons.some((button) => button.dataset.target === initial)) {
    requestAnimationFrame(() => $(initial)?.scrollIntoView({ block: 'start' }));
  }
  if (!('IntersectionObserver' in window)) return;
  const observer = new IntersectionObserver((entries) => {
    const visible = entries
      .filter((entry) => entry.isIntersecting)
      .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
    if (visible?.target?.id) activate(visible.target.id);
  }, { root: null, rootMargin: '-12% 0px -68% 0px', threshold: 0 });
  for (const button of buttons) {
    const target = $(button.dataset.target);
    if (target) observer.observe(target);
  }
}

let topologyFlowCursor = null;
let topologyFlowBusy = false;

async function loadTopologyFlows() {
  if (state.expired || topologyFlowBusy) return;
  if (document.hidden) {
    topologyFlowCursor = null;
    return;
  }
  const view = $('topologyView');
  if (!view) return;
  const rect = view.getBoundingClientRect();
  if (rect.bottom < 0 || rect.top > window.innerHeight) {
    topologyFlowCursor = null;
    return;
  }
  topologyFlowBusy = true;
  try {
    const query = topologyFlowCursor === null ? '' : `?since=${encodeURIComponent(topologyFlowCursor)}`;
    const data = await api(`/api/admin/topology/flows${query}`);
    for (const event of data.events || []) window.topologyFlow?.pulse(event);
    const latestId = Number(data.latestId);
    if (Number.isFinite(latestId)) topologyFlowCursor = latestId;
  } catch (error) {
    topologyFlowCursor = null;
    if (!state.expired) console.warn('topology flow poll failed', error);
  } finally {
    topologyFlowBusy = false;
  }
}

window.addEventListener('x-theme-change', () => {
  mermaidPromise = undefined;
  mermaidThemeKey = '';
  topologySignature = '';
  if (!$('adminContent')?.classList.contains('hidden')) {
    void loadTopology().catch(() => {});
  }
});

setInterval(() => { void loadTopologyFlows(); }, 1200);

bindRefresh('refreshSecurity', loadSecurity);
$('enableTotp').onclick = () => startTotpSetup();
$('confirmTotp').onclick = () => confirmTotp();
$('copyTotpSecret').onclick = () => copyText($('totpSecret').textContent.trim(), '密钥');
$('copyTotpUri').onclick = () => copyText($('totpUri').value.trim(), 'URI');

document.addEventListener('click', (event) => {
  if (!state.expired) return;
  event.preventDefault();
  event.stopPropagation();
}, true);

$('logoutBtn').onclick = () => {
  adminStorageRemove('x-admin-token');
  adminStorageRemove('x-admin-token-expires');
  state.token = '';
  location.replace('/');
};

let adminExpiryTimer = null;
function scheduleAdminExpiry() {
  if (adminExpiryTimer) clearTimeout(adminExpiryTimer);
  const expiresAt = Number(adminStorageGet('x-admin-token-expires') || 0);
  if (!expiresAt) return;
  const delay = expiresAt - Date.now();
  if (delay <= 0) {
    forceAdminLogout();
    return;
  }
  adminExpiryTimer = setTimeout(() => {
    adminExpiryTimer = null;
    const currentExpiry = Number(adminStorageGet('x-admin-token-expires') || 0);
    if (currentExpiry > Date.now()) {
      scheduleAdminExpiry();
      return;
    }
    forceAdminLogout();
  }, Math.min(delay, 2_147_000_000));
}

async function boot() {
  if (!state.token) {
    location.replace('/');
    return;
  }
  scheduleAdminExpiry();
  try {
    await api('/api/admin/identity');
  } catch (error) {
    // 只有真正的鉴权失败（401）才回登录页；其它错误保留会话并提示
    if (error?.status === 401) {
      adminStorageRemove('x-admin-token');
      state.token = '';
      location.replace('/');
      return;
    }
    toast(error?.message || '身份信息加载失败');
  }
  $('adminContent').classList.remove('hidden');
  setupAdminNav();
  // 首次进入检查员页时给出一个可修改的默认 id，用户直接填名称即可保存。
  if (!$('inspectorId').value) startCreateInspector({ silent: true });
  await loadAll().catch((error) => toast(error?.message || '面板加载失败'));
}

window.addEventListener('storage', (event) => {
  if (event.key === 'x-admin-token') {
    const next = event.newValue || '';
    if (!next) {
      forceAdminLogout();
      return;
    }
    if (next !== state.token) location.reload();
    return;
  }
  if (event.key === 'x-admin-token-expires') {
    scheduleAdminExpiry();
  }
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.token && !state.expired) loadAdmin().catch(() => {});
});
window.addEventListener('focus', () => {
  if (state.token && !state.expired) loadAdmin().catch(() => {});
});

void boot();

setInterval(() => {
  loadAdmin().catch(() => {});
  if (!state.editingAgentId) loadAgents().catch(() => {});
  loadGoals().catch(() => {});
}, 4000);

setInterval(() => {
  if (!document.hidden) loadTopology().catch(() => {});
}, 3000);

setInterval(() => {
  if (!document.hidden) loadResources().catch(() => {});
}, 3000);

// ==================== 检查员目录 ====================

let adminInspectors = [];
let editingInspectorId = null;
let inspectorDefaultTemplate = '';
let inspectorGenerating = false;

async function loadInspectorsAdmin() {
  const data = await api('/api/admin/inspectors');
  adminInspectors = Array.isArray(data.items) ? data.items : [];
  inspectorDefaultTemplate = data.defaultTemplate || '';
  renderInspectorRows();
  fillInspectorProfiles();
  fillInspectorDefaults();
}

function fillInspectorProfiles() {
  const select = $('inspectorProfile');
  if (!select) return;
  const current = select.value;
  select.innerHTML = '';
  for (const profile of goalConfigState?.profiles || []) {
    const option = document.createElement('option');
    option.value = profile.id;
    option.textContent = `${profile.id}${profile.internal ? '（内置）' : ''}`;
    select.appendChild(option);
  }
  if (current) select.value = current;
}

function fillInspectorDefaults() {
  const select = $('goalInspectionDefaults');
  if (!select) return;
  const wanted = new Set(goalConfigState?.config?.inspection?.defaultMemberIds || []);
  select.innerHTML = '';
  for (const item of adminInspectors) {
    if (!item.enabled) continue;
    const option = document.createElement('option');
    option.value = item.id;
    option.textContent = `${item.name}（${item.domain}）`;
    option.selected = wanted.has(item.id);
    select.appendChild(option);
  }
}

function renderInspectorRows() {
  const tbody = $('inspectorRows');
  if (!tbody) return;
  if (adminInspectors.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="muted">暂无检查员</td></tr>';
    return;
  }
  tbody.innerHTML = adminInspectors.map((item) => {
    const lock = item.builtin ? ' 🔒' : '';
    return `<tr>
      <td>${escapeHtml(item.name)}${lock}</td>
      <td>${escapeHtml(item.domain)}</td>
      <td class="mono">${escapeHtml(item.profileId)}</td>
      <td class="mono">${escapeHtml(item.model || '默认')}</td>
      <td>${item.enabled ? '启用' : '停用'}</td>
      <td>${Number(item.order) || 0}</td>
      <td>
        <button class="ghost" data-inspector-edit="${escapeHtml(item.id)}">编辑</button>
        ${item.builtin ? '' : `<button class="ghost" data-inspector-toggle="${escapeHtml(item.id)}">${item.enabled ? '停用' : '启用'}</button>
        <button class="ghost" data-inspector-remove="${escapeHtml(item.id)}">删除</button>`}
      </td>
    </tr>`;
  }).join('');
  for (const button of tbody.querySelectorAll('[data-inspector-edit]')) {
    button.onclick = () => editInspector(button.dataset.inspectorEdit);
  }
  for (const button of tbody.querySelectorAll('[data-inspector-toggle]')) {
    button.onclick = () => void toggleInspector(button.dataset.inspectorToggle);
  }
  for (const button of tbody.querySelectorAll('[data-inspector-remove]')) {
    button.onclick = () => void removeInspector(button.dataset.inspectorRemove);
  }
}

function editInspector(id) {
  const item = adminInspectors.find((entry) => entry.id === id);
  if (!item) return;
  editingInspectorId = item.id;
  $('inspectorFormTitle').textContent = `编辑检查员：${item.name}`;
  $('inspectorId').value = item.id;
  $('inspectorId').disabled = true;
  $('inspectorName').value = item.name;
  $('inspectorDomain').value = item.domain;
  $('inspectorOrder').value = item.order;
  $('inspectorDescription').value = item.description || '';
  $('inspectorPrompt').value = item.prompt;
  $('inspectorTemplate').value = item.template || '';
  $('inspectorPromptStatus').textContent = '';
  $('inspectorTemplateStatus').textContent = item.template
    ? '当前使用自定义模板；清空后回到代码内置模板。'
    : '当前使用代码内置模板（可点「填入内置模板」后修改）。';
  fillInspectorProfiles();
  $('inspectorProfile').value = item.profileId;
  void loadModelOptions({
    selectId: 'inspectorModel',
    hintId: null,
    profileId: item.profileId,
    current: item.model || '',
  });
  if (item.builtin) {
    // 内置评审员只允许改绑定与模型。
    for (const field of ['inspectorName', 'inspectorDomain', 'inspectorPrompt', 'inspectorDescription', 'inspectorOrder']) {
      $(field).disabled = true;
    }
  } else {
    for (const field of ['inspectorName', 'inspectorDomain', 'inspectorPrompt', 'inspectorDescription', 'inspectorOrder']) {
      $(field).disabled = false;
    }
  }
  $('inspectorFormStatus').textContent = item.builtin ? '内置评审员：仅可调整绑定 Agent 与模型' : '';
}

/** 生成一个可读且合法的默认 id（用户仍可修改）。 */
function generateInspectorId() {
  const suffix = Math.random().toString(36).slice(2, 8).padEnd(6, '0');
  return `ins_${suffix}`;
}

/** 进入「新增检查员」状态：清空表单、生成默认 id，并滚动到表单。 */
function startCreateInspector(options = {}) {
  resetInspectorForm();
  if (!options.silent) {
    $('inspectorId').focus();
    $('inspectorFormTitle').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

function resetInspectorForm() {
  editingInspectorId = null;
  $('inspectorFormTitle').textContent = '新增检查员';
  $('inspectorForm').reset();
  $('inspectorId').value = generateInspectorId();
  $('inspectorId').disabled = false;
  for (const field of ['inspectorName', 'inspectorDomain', 'inspectorPrompt', 'inspectorDescription', 'inspectorOrder']) {
    $(field).disabled = false;
  }
  $('inspectorTemplate').value = '';
  $('inspectorTemplateStatus').textContent = '';
  $('inspectorPromptStatus').textContent = '';
  $('inspectorFormStatus').textContent = '';
}

async function generateInspectorFocusDraft() {
  const button = $('inspectorPromptAgentic');
  const saveButton = $('inspectorSaveBtn');
  if (inspectorGenerating) return;

  const name = $('inspectorName').value.trim();
  const domain = $('inspectorDomain').value.trim();
  if (!name || !domain) {
    $('inspectorPromptStatus').textContent = '请先填写名称与领域，再让 Agent 生成检核要点';
    toast('请先填写名称与领域');
    return;
  }

  await withButtonBusy(button, async () => {
    inspectorGenerating = true;
    if (saveButton) saveButton.disabled = true;
    $('inspectorPromptStatus').textContent = 'Agentic 生成中（通常 5–30 秒），完成后请确认并点「保存」…';
    try {
      const data = await api('/api/admin/inspectors/generate-focus', {
        method: 'POST',
        body: JSON.stringify({
          name,
          domain,
          description: $('inspectorDescription').value.trim(),
          hint: $('inspectorGenerateHint').value.trim(),
          current: $('inspectorPrompt').value.trim(),
          profileId: $('inspectorProfile').value,
          model: $('inspectorModel').value.trim(),
        }),
      });
      $('inspectorPrompt').value = data.focus || '';
      $('inspectorPromptStatus').textContent = '检核要点已填入：点「保存」后才会生效';
      toast('检核要点已生成，记得保存');
    } catch (error) {
      $('inspectorPromptStatus').textContent = `生成失败：${error.message}`;
      toast(error.message);
    } finally {
      inspectorGenerating = false;
      if (saveButton) saveButton.disabled = false;
    }
  });
}

async function generateInspectorTemplateDraft() {
  const button = $('inspectorTemplateAgentic');
  const saveButton = $('inspectorSaveBtn');
  if (inspectorGenerating) return;

  const name = $('inspectorName').value.trim();
  const domain = $('inspectorDomain').value.trim();
  const prompt = $('inspectorPrompt').value.trim();
  if (!name || !domain || !prompt) {
    $('inspectorTemplateStatus').textContent = '请先填写名称、领域与检核要点，再让 Agent 生成模板';
    toast('请先填写名称、领域与检核要点');
    return;
  }

  await withButtonBusy(button, async () => {
    inspectorGenerating = true;
    // 生成期间禁用保存，避免用户在模板还没回来时保存了空模板。
    if (saveButton) saveButton.disabled = true;
    $('inspectorTemplateStatus').textContent = 'Agentic 生成中（通常 5–30 秒），完成后请确认并点「保存」…';
    try {
      const data = await api('/api/admin/inspectors/generate', {
        method: 'POST',
        body: JSON.stringify({
          name,
          domain,
          prompt,
          profileId: $('inspectorProfile').value,
          model: $('inspectorModel').value.trim(),
          hint: $('inspectorGenerateHint').value.trim(),
          current: $('inspectorTemplate').value.trim(),
        }),
      });
      $('inspectorTemplate').value = data.template || '';
      $('inspectorTemplateStatus').textContent = '草稿已填入模板框：点「保存」后才会生效';
      toast('模板草稿已生成，记得保存');
    } catch (error) {
      $('inspectorTemplateStatus').textContent = `生成失败：${error.message}`;
      toast(error.message);
    } finally {
      inspectorGenerating = false;
      if (saveButton) saveButton.disabled = false;
    }
  });
}

async function saveInspector(event) {
  event.preventDefault();
  if (inspectorGenerating) {
    toast('模板还在生成中，请稍候再保存');
    return;
  }
  const wasEditing = Boolean(editingInspectorId);
  const button = $('inspectorSaveBtn');
  await withButtonBusy(button, async () => {
    const payload = {
      mode: editingInspectorId ? 'update' : 'create',
      inspector: {
        id: $('inspectorId').value.trim(),
        name: $('inspectorName').value.trim(),
        domain: $('inspectorDomain').value.trim(),
        description: $('inspectorDescription').value.trim(),
        prompt: $('inspectorPrompt').value.trim(),
        template: $('inspectorTemplate').value.trim(),
        profileId: $('inspectorProfile').value,
        model: $('inspectorModel').value.trim(),
        enabled: true,
        order: Number($('inspectorOrder').value) || 100,
      },
    };
    try {
      const data = await api('/api/admin/inspectors', { method: 'POST', body: JSON.stringify(payload) });
      adminInspectors = data.items || [];
      renderInspectorRows();
      fillInspectorDefaults();
      toast(wasEditing ? '检查员已保存' : '已保存，记得把它加入检查组');
      resetInspectorForm();
      $('inspectorFormStatus').textContent = wasEditing
        ? '已保存'
        : '已保存；需在「目标验收 → 默认检查员」或对话端检查组中勾选后才会参与检核';
    } catch (error) {
      $('inspectorFormStatus').textContent = `保存失败：${error.message}`;
      toast(error.message);
    }
  });
}

async function toggleInspector(id) {
  const item = adminInspectors.find((entry) => entry.id === id);
  if (!item) return;
  try {
    const data = await api('/api/admin/inspectors', {
      method: 'POST',
      body: JSON.stringify({ mode: 'update', inspector: { ...item, enabled: !item.enabled } }),
    });
    adminInspectors = data.items || [];
    renderInspectorRows();
    fillInspectorDefaults();
  } catch (error) {
    toast(error.message);
  }
}

async function removeInspector(id) {
  if (!confirm(`删除检查员 ${id}？历史目标不受影响。`)) return;
  try {
    const data = await api(`/api/admin/inspectors/${encodeURIComponent(id)}`, { method: 'DELETE' });
    adminInspectors = data.items || [];
    renderInspectorRows();
    fillInspectorDefaults();
    toast('已删除');
  } catch (error) {
    toast(error.message);
  }
}
