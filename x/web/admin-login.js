const tokenInput = document.getElementById('token');
const codeInput = document.getElementById('code');
const codeGroup = document.getElementById('codeGroup');
const loginButton = document.getElementById('loginBtn');
const errorBox = document.getElementById('loginError');
let totpRequired = false;
function showError(message) { errorBox.textContent = message; errorBox.classList.remove('hidden'); }
function setLoading(loading) { loginButton.disabled = loading; loginButton.textContent = loading ? '验证中…' : '验证并进入'; }
async function loadGateConfig() {
  try {
    const response = await fetch('/api/admin/auth/config');
    const data = await response.json().catch(() => ({}));
    totpRequired = data.totpRequired === true;
    codeGroup.classList.toggle('hidden', !totpRequired);
    if (totpRequired) codeInput.required = true;
  } catch { codeGroup.classList.add('hidden'); }
}
async function verify(token, code) {
  errorBox.classList.add('hidden'); setLoading(true);
  try {
    const response = await fetch('/api/admin/auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, code }) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || (response.status === 401 ? 'Token 或验证码错误' : `验证失败（HTTP ${response.status}）`));
    if (!data.adminToken) throw new Error('服务端未返回管理会话');
    try {
      localStorage.setItem('x-admin-token', data.adminToken);
      if (data.expiresAt) localStorage.setItem('x-admin-token-expires', String(data.expiresAt));
      else localStorage.removeItem('x-admin-token-expires');
    } catch { /* storage unavailable */ }
    location.replace('/admin.html');
  } catch (error) {
    try { localStorage.removeItem('x-admin-token'); } catch { /* ignore */ }
    showError(error.message); setLoading(false); tokenInput.focus();
  }
}
document.getElementById('loginForm').onsubmit = async (event) => {
  event.preventDefault();
  const token = tokenInput.value.trim();
  const code = codeInput.value.replace(/\s+/g, '');
  if (!token) return showError('请输入管理 Token');
  if (totpRequired && !/^\d{6}$/.test(code)) return showError('请输入 6 位验证码');
  await verify(token, code);
};
async function boot() {
  await loadGateConfig();
  if (new URLSearchParams(location.search).get('expired') === '1') {
    showError('管理会话已过期，请重新登录');
  }
  let adminToken = '';
  try { adminToken = localStorage.getItem('x-admin-token') || ''; } catch { /* ignore */ }
  if (!adminToken) return;
  try {
    const response = await fetch('/api/admin/identity', { headers: { authorization: `Bearer ${adminToken}` } });
    if (response.ok) { location.replace('/admin.html'); return; }
  } catch {}
  localStorage.removeItem('x-admin-token');
  localStorage.removeItem('x-admin-token-expires');
}
void boot();
