(function () {
  const KEY = 'x-theme';
  const VALID = new Set(['default', 'spring', 'tech']);

  function normalize(theme) {
    return VALID.has(theme) ? theme : 'default';
  }

  function read() {
    try {
      return normalize(localStorage.getItem(KEY) || 'default');
    } catch {
      return 'default';
    }
  }

  function persist(theme) {
    try {
      localStorage.setItem(KEY, theme);
    } catch {
      /* storage unavailable */
    }
  }

  function sync(theme) {
    for (const button of document.querySelectorAll('[data-theme-choice]')) {
      const active = button.dataset.themeChoice === theme;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  function apply(theme, save = false) {
    const next = normalize(theme);
    document.documentElement.dataset.theme = next;
    if (save) persist(next);
    sync(next);
    window.dispatchEvent(new CustomEvent('x-theme-change', { detail: { theme: next } }));
    return next;
  }

  document.addEventListener('click', (event) => {
    const button = event.target.closest('[data-theme-choice]');
    if (!button) return;
    event.preventDefault();
    apply(button.dataset.themeChoice, true);
  });

  window.addEventListener('storage', (event) => {
    if (event.key === KEY) apply(normalize(event.newValue || 'default'));
  });

  document.addEventListener('DOMContentLoaded', () => sync(document.documentElement.dataset.theme || read()));
  apply(read());
  window.xTheme = { apply: (theme) => apply(theme, true) };
})();
