(function () {
  'use strict';

  const canvas = document.getElementById('brandCanvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const reduceMotion = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  const hoverCapable = window.matchMedia ? window.matchMedia('(hover: hover)') : { matches: false };

  let width = 0;
  let height = 0;
  let dpr = 1;
  let running = false;
  let rafId = 0;
  let time = 0;
  let lastFrame = 0;
  let hovered = false;

  function resize() {
    const rect = canvas.getBoundingClientRect();
    width = Math.max(1, Math.round(rect.width));
    height = Math.max(1, Math.round(rect.height));
    dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (!running) draw();
  }

  function draw() {
    if (!width || !height) return;
    const scale = Math.min(width, height) / 40;
    const speed = hovered ? 2.1 : 1;
    ctx.clearRect(0, 0, width, height);
    ctx.save();
    ctx.translate(width / 2, height / 2);
    ctx.scale(scale, scale);

    // rotating hexagon halo
    ctx.save();
    ctx.rotate(time * 0.55 * speed);
    ctx.beginPath();
    for (let i = 0; i < 6; i += 1) {
      const angle = (Math.PI * 2 * i) / 6;
      const radius = 15 + Math.sin(time * 1.5 + i) * 0.7;
      if (i === 0) ctx.moveTo(Math.cos(angle) * radius, Math.sin(angle) * radius);
      else ctx.lineTo(Math.cos(angle) * radius, Math.sin(angle) * radius);
    }
    ctx.closePath();
    ctx.strokeStyle = 'rgba(11,13,19,.2)';
    ctx.lineWidth = 0.9;
    ctx.stroke();
    ctx.restore();

    // orbit node
    const orbitAngle = time * 1.25 * speed;
    const orbitX = Math.cos(orbitAngle) * 15;
    const orbitY = Math.sin(orbitAngle) * 15;
    ctx.beginPath();
    ctx.fillStyle = 'rgba(11,13,19,.42)';
    ctx.arc(orbitX, orbitY, 1.5, 0, Math.PI * 2);
    ctx.fill();

    // pulse ring
    const pulse = (Math.sin(time * 1.7 * speed) + 1) / 2;
    ctx.beginPath();
    ctx.strokeStyle = `rgba(11,13,19,${0.1 + (1 - pulse) * 0.1})`;
    ctx.lineWidth = 0.9;
    ctx.arc(0, 0, 10.5 + pulse * 2.6, 0, Math.PI * 2);
    ctx.stroke();

    // X body
    const gradient = ctx.createLinearGradient(-9.5, -9.5, 9.5, 9.5);
    gradient.addColorStop(0, '#0b1020');
    gradient.addColorStop(1, '#22356b');
    ctx.strokeStyle = gradient;
    ctx.lineWidth = hovered ? 4.5 : 4.2;
    ctx.lineCap = 'round';
    ctx.shadowColor = 'rgba(11,13,19,.22)';
    ctx.shadowBlur = hovered ? 5 : 3;
    ctx.beginPath();
    ctx.moveTo(-9.5, -9.5);
    ctx.lineTo(9.5, 9.5);
    ctx.moveTo(9.5, -9.5);
    ctx.lineTo(-9.5, 9.5);
    ctx.stroke();
    ctx.shadowBlur = 0;

    // endpoint nodes
    ctx.fillStyle = '#0b0d13';
    for (const [x, y] of [[-9.5, -9.5], [9.5, -9.5], [-9.5, 9.5], [9.5, 9.5]]) {
      const radius = hovered ? 2.6 : 2.4;
      ctx.beginPath();
      ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.fill();
    }

    // center node
    ctx.beginPath();
    ctx.fillStyle = 'rgba(11,13,19,.48)';
    ctx.arc(0, 0, 1.25, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function loop(now) {
    if (!running) return;
    const dt = Math.min(0.05, Math.max(0.001, (now - lastFrame) / 1000 || 0.016));
    lastFrame = now;
    time += dt;
    draw();
    rafId = requestAnimationFrame(loop);
  }

  function updateRunning() {
    if (reduceMotion.matches) {
      running = false;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
      draw();
      return;
    }
    const shouldRun = !document.hidden && width > 0 && height > 0;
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

  if (hoverCapable.matches) {
    canvas.addEventListener('pointerenter', () => { hovered = true; });
    canvas.addEventListener('pointerleave', () => { hovered = false; });
  }

  if ('ResizeObserver' in window) new ResizeObserver(resize).observe(canvas);
  else window.addEventListener('resize', resize);
  document.addEventListener('visibilitychange', updateRunning);
  reduceMotion.addEventListener?.('change', updateRunning);

  window.xBrandCanvas = { resize };
  resize();
  updateRunning();
})();
