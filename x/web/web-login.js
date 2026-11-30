const tokenInput = document.getElementById('token');
const codeInput = document.getElementById('code');
const codeGroup = document.getElementById('codeGroup');
const loginButton = document.getElementById('loginBtn');
const errorBox = document.getElementById('loginError');
let totpRequired = false;

function showError(message) {
  errorBox.textContent = message;
  errorBox.classList.remove('hidden');
}

function setLoading(loading) {
  loginButton.disabled = loading;
  loginButton.textContent = loading ? '验证中…' : '验证并进入';
}

async function loadGateConfig() {
  try {
    const response = await fetch('/api/auth/config');
    const data = await response.json().catch(() => ({}));
    totpRequired = data.totpRequired === true;
    codeGroup.classList.toggle('hidden', !totpRequired);
    if (totpRequired) codeInput.required = true;
  } catch {
    codeGroup.classList.add('hidden');
  }
}

async function verifySession(token) {
  const response = await fetch('/api/auth/session', {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || (response.status === 401 ? '登录已失效' : `验证失败（HTTP ${response.status}）`));
  }
  return response.json().catch(() => ({}));
}

async function enter(token, code) {
  errorBox.classList.add('hidden');
  setLoading(true);
  try {
    const response = await fetch('/api/auth/web', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, code }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.error || (response.status === 401 ? 'Token 或验证码错误' : `验证失败（HTTP ${response.status}）`));
    }
    if (!data.webToken) throw new Error('服务端未返回 Web 会话');
    const session = await verifySession(data.webToken);
    try { localStorage.setItem('x-token', data.webToken); } catch { /* storage unavailable */ }
    try {
      const expiresAt = data.expiresAt || session.expiresAt;
      if (expiresAt) localStorage.setItem('x-token-expires', String(expiresAt));
      else localStorage.removeItem('x-token-expires');
    } catch { /* storage unavailable */ }
    location.replace('/chat.html');
  } catch (error) {
    try { localStorage.removeItem('x-token'); localStorage.removeItem('x-token-expires'); } catch { /* ignore */ }
    showError(error.message);
    setLoading(false);
    tokenInput.focus();
  }
}

document.getElementById('loginForm').onsubmit = async (event) => {
  event.preventDefault();
  const token = tokenInput.value.trim();
  const code = codeInput.value.replace(/\s+/g, '');
  if (!token) return showError('请输入访问 Token');
  if (totpRequired && !/^\d{6}$/.test(code)) return showError('请输入 6 位验证码');
  await enter(token, code);
};

async function boot() {
  await loadGateConfig();
  if (new URLSearchParams(location.search).get('expired') === '1') {
    showError('登录已过期，请重新输入 Token');
  }
  let token = '';
  try { token = localStorage.getItem('x-token') || ''; } catch { /* storage unavailable */ }
  if (!token) return;
  try {
    await verifySession(token);
    location.replace('/chat.html');
  } catch {
    try {
      localStorage.removeItem('x-token');
      localStorage.removeItem('x-token-expires');
    } catch { /* ignore */ }
    tokenInput.value = '';
  }
}

void boot();
