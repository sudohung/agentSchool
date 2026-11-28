const tokenInput = document.getElementById('token');
const loginButton = document.getElementById('loginBtn');
const errorBox = document.getElementById('loginError');

function showError(message) {
  errorBox.textContent = message;
  errorBox.classList.remove('hidden');
}

function setLoading(loading) {
  loginButton.disabled = loading;
  loginButton.textContent = loading ? '验证中…' : '验证并进入';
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

async function enter(token) {
  errorBox.classList.add('hidden');
  setLoading(true);
  try {
    await verifyToken(token);
    localStorage.setItem('x-token', token);
    location.replace('/index.html');
  } catch (error) {
    localStorage.removeItem('x-token');
    showError(error.message);
    setLoading(false);
    tokenInput.focus();
  }
}

document.getElementById('loginForm').onsubmit = async (event) => {
  event.preventDefault();
  const token = tokenInput.value.trim();
  if (!token) return showError('请输入访问 Token');
  await enter(token);
};

async function boot() {
  const token = localStorage.getItem('x-token') || '';
  if (!token) return;
  tokenInput.value = token;
  try {
    await verifyToken(token);
    location.replace('/index.html');
  } catch {
    localStorage.removeItem('x-token');
    tokenInput.value = '';
  }
}

void boot();
