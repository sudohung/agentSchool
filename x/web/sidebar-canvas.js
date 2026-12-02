(function () {
  'use strict';

  const canvas = document.getElementById('sidebarCanvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const hud = document.getElementById('canvasStats');
  const reduceMotion = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  const hoverCapable = window.matchMedia ? window.matchMedia('(hover: hover)') : { matches: false };

  const stats = { sessions: 0, agents: 0, peers: 0, running: 0 };
  let colors = readColors();
  let width = 0;
  let height = 0;
  let dpr = 1;
  let visible = true;
  let running = false;
  let rafId = 0;
  let time = 0;
  let lastFrame = 0;
  let lastSpawn = 0;
  let flux = 0;
  let nodes = [];
  let peerNodes = [];
  let particles = [];
  let bursts = [];
  const hover = { x: 0, y: 0, tx: 0, ty: 0 };

  function readColors() {
    const root = document.documentElement;
    const style = getComputedStyle(root);
    const pick = (name, fallback) => (style.getPropertyValue(name) || fallback).trim() || fallback;
    const theme = root.getAttribute('data-theme') || '';
    return {
      brand: pick('--brand', '#6b7cff'),
      brand2: pick('--brand2', '#22c3a6'),
      // 春风主题是浅色背景，核心 X 需要深色文字。
      ink: theme === 'spring' ? '#1f3147' : pick('--ink', '#e8ecf8'),
      line: pick('--line', '#2a2f40'),
    };
  }

  function withAlpha(color, alpha) {
    const value = String(color || '').trim();
    if (value.startsWith('#')) {
      const hex = value.slice(1);
      const full = hex.length === 3 ? hex.split('').map((ch) => ch + ch).join('') : hex;
      const number = parseInt(full, 16);
      if (!Number.isFinite(number)) return `rgba(107,124,255,${alpha})`;
      return `rgba(${(number >> 16) & 255},${(number >> 8) & 255},${number & 255},${alpha})`;
    }
    if (value.startsWith('rgb')) {
      const inner = value.replace(/^rgba?\(/, '').replace(/\)$/, '').split(',').slice(0, 3).join(',');
      return `rgba(${inner},${alpha})`;
    }
    return value;
  }

  function pickColor(node) {
    return node.color === 'brand2' ? colors.brand2 : colors.brand;
  }

  function rebuild() {
    const agentCount = Math.max(0, Math.min(7, Number(stats.agents) || 0));
    const displayCount = agentCount || 4;
    nodes = [];
    for (let i = 0; i < displayCount; i += 1) {
      nodes.push({
        angle: (Math.PI * 2 * i) / displayCount - Math.PI / 2 + Math.random() * 0.34,
        speed: (i % 2 ? 1 : -1) * (0.16 + Math.random() * 0.12),
        rf: 0.62 + (i % 3) * 0.13 + Math.random() * 0.05,
        size: 2.4 + Math.random() * 1.7,
        phase: Math.random() * Math.PI * 2,
        color: i % 3 === 0 ? 'brand2' : 'brand',
        depth: 0.35 + Math.random() * 0.6,
      });
    }
    const peerCount = Math.max(0, Math.min(4, Number(stats.peers) || 0));
    peerNodes = [];
    for (let i = 0; i < peerCount; i += 1) {
      peerNodes.push({
        angle: (Math.PI * 2 * i) / peerCount + 0.4,
        speed: (i % 2 ? -1 : 1) * (0.1 + Math.random() * 0.06),
        rf: 1.02 + (i % 2) * 0.09,
        size: 3 + Math.random() * 1.2,
        phase: Math.random() * Math.PI * 2,
        color: 'brand2',
        depth: 0.5 + Math.random() * 0.4,
      });
    }
  }

  function center() {
    return { x: width / 2, y: height * 0.43 };
  }

  function nodePosition(node, isPeer) {
    const cx = width / 2;
    const cy = height * 0.43;
    const speedScale = stats.running > 0 ? 1.22 : 1;
    const angle = node.angle + time * node.speed * speedScale;
    const rx = width * 0.36 * node.rf;
    const ry = height * (isPeer ? 0.31 : 0.29) * node.rf;
    const breathe = 1 + Math.sin(time * 0.7 + node.phase) * 0.035;
    return {
      x: cx + Math.cos(angle) * rx * breathe + hover.x * 8 * node.depth,
      y: cy + Math.sin(angle) * ry * breathe + hover.y * 7 * node.depth,
    };
  }

  function drawGrid() {
    const { x: cx, y: cy } = center();
    const radius = Math.min(width * 0.44, height * 0.5);
    ctx.save();
    ctx.lineWidth = 1;
    for (let i = 1; i <= 4; i += 1) {
      ctx.beginPath();
      ctx.strokeStyle = withAlpha(colors.line, i === 4 ? 0.1 : 0.055);
      ctx.arc(cx, cy, radius * (i / 4), 0, Math.PI * 2);
      ctx.stroke();
    }
    for (let i = 0; i < 12; i += 1) {
      const angle = (Math.PI * 2 * i) / 12;
      ctx.beginPath();
      ctx.strokeStyle = withAlpha(colors.line, 0.035);
      ctx.moveTo(cx + Math.cos(angle) * radius * 0.28, cy + Math.sin(angle) * radius * 0.28);
      ctx.lineTo(cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius);
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawWave() {
    const baseline = height - 24;
    const amplitude = 2.6 + flux * 5;
    const gradient = ctx.createLinearGradient(0, 0, width, 0);
    gradient.addColorStop(0, withAlpha(colors.brand, 0));
    gradient.addColorStop(0.25, withAlpha(colors.brand, 0.34));
    gradient.addColorStop(0.72, withAlpha(colors.brand2, 0.42));
    gradient.addColorStop(1, withAlpha(colors.brand2, 0));
    ctx.save();
    ctx.lineWidth = 1.2;
    ctx.strokeStyle = gradient;
    ctx.shadowColor = withAlpha(colors.brand2, 0.35);
    ctx.shadowBlur = 7;
    for (let layer = 0; layer < 2; layer += 1) {
      ctx.beginPath();
      for (let x = 0; x <= width; x += 3) {
        const y = baseline
          + Math.sin(x * 0.032 + time * (1.15 + layer * 0.35) + layer) * amplitude
          + Math.sin(x * 0.017 - time * 0.8 + layer * 1.7) * amplitude * 0.55;
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.globalAlpha = layer === 0 ? 1 : 0.55;
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawRadar() {
    const { x: cx, y: cy } = center();
    const radius = Math.min(width * 0.44, height * 0.5);
    const angle = time * 0.42;
    const gradient = ctx.createRadialGradient(cx, cy, radius * 0.1, cx, cy, radius);
    gradient.addColorStop(0, withAlpha(colors.brand, 0));
    gradient.addColorStop(0.65, withAlpha(colors.brand, 0.035));
    gradient.addColorStop(1, withAlpha(colors.brand, 0.14));
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, radius, angle - 0.62, angle);
    ctx.closePath();
    ctx.fillStyle = gradient;
    ctx.fill();
    ctx.beginPath();
    ctx.strokeStyle = withAlpha(colors.brand, 0.22);
    ctx.lineWidth = 1;
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius);
    ctx.stroke();
    ctx.restore();
  }

  function linkCurve(from, to, index, color) {
    const mx = (from.x + to.x) / 2 + Math.sin(time * 0.8 + index * 1.7) * 8;
    const my = (from.y + to.y) / 2 + Math.cos(time * 0.65 + index * 1.3) * 8;
    return { mx, my, color };
  }

  function drawLinks() {
    const core = center();
    const all = nodes.concat(peerNodes);
    ctx.save();
    all.forEach((node, index) => {
      const to = nodePosition(node, index >= nodes.length);
      const { mx, my, color } = linkCurve(core, to, index, pickColor(node));
      ctx.beginPath();
      ctx.strokeStyle = withAlpha(color, 0.1 + (index % 3) * 0.035 + flux * 0.12);
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 7]);
      ctx.lineDashOffset = -(time * 26 + index * 5) % 40;
      ctx.moveTo(core.x, core.y);
      ctx.quadraticCurveTo(mx, my, to.x, to.y);
      ctx.stroke();
    });
    ctx.restore();
  }

  function particleTarget(particle) {
    const index = particle.target % (nodes.length + peerNodes.length || 1);
    if (index < nodes.length) return nodePosition(nodes[index], false);
    return nodePosition(peerNodes[index - nodes.length], true);
  }

  function drawParticles(dt) {
    const core = center();
    for (let i = particles.length - 1; i >= 0; i -= 1) {
      const particle = particles[i];
      particle.progress += particle.speed * dt;
      if (particle.progress >= 1) {
        particles.splice(i, 1);
        if (bursts.length < 4) bursts.push({ life: 1 });
        continue;
      }
      const target = particleTarget(particle);
      const p = particle.progress;
      const curve = 1 - Math.pow(2 * p - 1, 2);
      const x = core.x + (target.x - core.x) * p + Math.sin(p * Math.PI) * particle.spread;
      const y = core.y + (target.y - core.y) * p + Math.cos(p * Math.PI) * particle.spread * 0.5;
      const radius = 1.2 + curve * 1.6;
      ctx.save();
      ctx.beginPath();
      ctx.fillStyle = withAlpha(colors.brand2, 0.2 + curve * 0.7);
      ctx.shadowColor = withAlpha(colors.brand2, 0.7);
      ctx.shadowBlur = 8;
      ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  function drawNodes() {
    const all = nodes.concat(peerNodes);
    all.forEach((node, index) => {
      const isPeer = index >= nodes.length;
      const { x, y } = nodePosition(node, isPeer);
      const color = pickColor(node);
      const pulse = 1 + Math.sin(time * 1.8 + node.phase) * 0.22;
      const radius = node.size * pulse;
      ctx.save();
      ctx.fillStyle = withAlpha(color, 0.9);
      ctx.shadowColor = withAlpha(color, 0.75);
      ctx.shadowBlur = 10;
      if (isPeer) {
        ctx.translate(x, y);
        ctx.rotate(Math.PI / 4);
        ctx.fillRect(-radius, -radius, radius * 2, radius * 2);
      } else {
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
      ctx.save();
      ctx.beginPath();
      ctx.strokeStyle = withAlpha(color, 0.22);
      ctx.lineWidth = 1;
      ctx.arc(x, y, radius + 3.5 + Math.sin(time * 1.4 + node.phase) * 1.2, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    });
  }

  function drawCore() {
    const { x: cx, y: cy } = center();
    ctx.save();
    for (let i = 0; i < 3; i += 1) {
      const progress = ((time * 0.5 + i / 3) % 1);
      ctx.beginPath();
      ctx.strokeStyle = withAlpha(i % 2 ? colors.brand2 : colors.brand, (1 - progress) * 0.28);
      ctx.lineWidth = 1;
      ctx.arc(cx, cy, 11 + progress * 24, 0, Math.PI * 2);
      ctx.stroke();
    }
    const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, 28);
    glow.addColorStop(0, withAlpha(colors.brand, 0.32));
    glow.addColorStop(0.55, withAlpha(colors.brand, 0.1));
    glow.addColorStop(1, withAlpha(colors.brand, 0));
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(cx, cy, 28, 0, Math.PI * 2);
    ctx.fill();

    ctx.translate(cx, cy);
    ctx.rotate(time * 0.35);
    ctx.beginPath();
    for (let i = 0; i < 6; i += 1) {
      const angle = (Math.PI * 2 * i) / 6;
      const radius = 15.5 + Math.sin(time * 1.5 + i) * 1.2;
      if (i === 0) ctx.moveTo(Math.cos(angle) * radius, Math.sin(angle) * radius);
      else ctx.lineTo(Math.cos(angle) * radius, Math.sin(angle) * radius);
    }
    ctx.closePath();
    ctx.strokeStyle = withAlpha(colors.brand2, 0.42);
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.rotate(-time * 0.35);

    ctx.font = '700 17px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = withAlpha(colors.ink, 0.95);
    ctx.shadowColor = withAlpha(colors.brand, 0.8);
    ctx.shadowBlur = 12;
    ctx.fillText('X', 0, 1);
    ctx.restore();

    bursts.forEach((burst) => {
      const progress = 1 - burst.life;
      ctx.save();
      ctx.beginPath();
      ctx.strokeStyle = withAlpha(colors.brand2, burst.life * 0.5);
      ctx.lineWidth = 1.4;
      ctx.arc(cx, cy, 16 + progress * 22, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    });
  }

  function draw(dt) {
    if (!width || !height) return;
    ctx.clearRect(0, 0, width, height);
    drawGrid();
    drawWave();
    drawRadar();
    drawLinks();
    drawParticles(dt);
    drawNodes();
    drawCore();
  }

  function loop(now) {
    if (!running) return;
    const dt = Math.min(0.05, Math.max(0.001, (now - lastFrame) / 1000 || 0.016));
    lastFrame = now;
    time += dt;
    flux = Math.max(0, flux - dt * 0.9);
    hover.x += (hover.tx - hover.x) * 0.08;
    hover.y += (hover.ty - hover.y) * 0.08;
    for (let i = bursts.length - 1; i >= 0; i -= 1) {
      bursts[i].life -= dt * 1.8;
      if (bursts[i].life <= 0) bursts.splice(i, 1);
    }
    draw(dt);
    rafId = requestAnimationFrame(loop);
  }

  function updateRunning() {
    if (reduceMotion.matches) {
      running = false;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
      draw(0);
      return;
    }
    const shouldRun = visible && !document.hidden && width > 0 && height > 0;
    if (shouldRun && !running) {
      running = true;
      lastFrame = performance.now();
      rafId = requestAnimationFrame(loop);
    } else if (!shouldRun && running) {
      running = false;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
    }
  }

  function resize() {
    const rect = canvas.getBoundingClientRect();
    width = Math.max(1, Math.round(rect.width));
    height = Math.max(1, Math.round(rect.height));
    dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (!running) draw(0);
    updateRunning();
  }

  function updateHud() {
    if (!hud) return;
    hud.textContent = `${stats.agents} agents · ${stats.peers} peers`;
  }

  function setStats(next = {}) {
    const previousAgents = stats.agents;
    const previousPeers = stats.peers;
    for (const key of ['sessions', 'agents', 'peers', 'running']) {
      if (next[key] !== undefined) stats[key] = Math.max(0, Number(next[key]) || 0);
    }
    if (stats.agents !== previousAgents || stats.peers !== previousPeers) rebuild();
    updateHud();
    if (!running) draw(0);
  }

  function pulse(kind = 'chunk') {
    if (reduceMotion.matches) return;
    const now = performance.now();
    const heavy = kind === 'done' || kind === 'route' || kind === 'error';
    if (!heavy && now - lastSpawn < 70) {
      flux = Math.min(1, flux + 0.012);
      return;
    }
    lastSpawn = now;
    flux = Math.min(1, flux + (heavy ? 0.34 : 0.1));
    const total = nodes.length + peerNodes.length;
    if (!total) return;
    const count = heavy ? 4 : 1;
    for (let i = 0; i < count && particles.length < 26; i += 1) {
      particles.push({
        target: Math.floor(Math.random() * total),
        progress: 0,
        speed: 0.85 + Math.random() * 0.8,
        spread: (Math.random() - 0.5) * 18,
      });
    }
    updateRunning();
  }

  if (hoverCapable.matches) {
    canvas.addEventListener('pointermove', (event) => {
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      hover.tx = (event.clientX - rect.left - rect.width / 2) / rect.width;
      hover.ty = (event.clientY - rect.top - rect.height / 2) / rect.height;
    });
    canvas.addEventListener('pointerleave', () => {
      hover.tx = 0;
      hover.ty = 0;
    });
  }

  if ('ResizeObserver' in window) {
    new ResizeObserver(resize).observe(canvas);
  } else {
    window.addEventListener('resize', resize);
  }
  if ('IntersectionObserver' in window) {
    new IntersectionObserver((entries) => {
      visible = entries.some((entry) => entry.isIntersecting);
      updateRunning();
    }, { threshold: 0.01 }).observe(canvas);
  }
  if ('MutationObserver' in window) {
    new MutationObserver(() => {
      colors = readColors();
      if (!running) draw(0);
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }
  document.addEventListener('visibilitychange', updateRunning);
  reduceMotion.addEventListener?.('change', updateRunning);

  window.xSidebarCanvas = { setStats, pulse };

  rebuild();
  resize();
  updateHud();
  updateRunning();
})();
