(function () {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const FLOW_COLOR = '#7c8cff';
  const MAX_ACTIVE = 18;
  const AMOUNT_WINDOW_MS = 15000;
  const HIT_TTL_MS = 2600;
  const reduceMotion = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;

  function svgElement(name, attrs = {}) {
    const element = document.createElementNS(SVG_NS, name);
    for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, String(value));
    return element;
  }

  function formatBytes(value) {
    const bytes = Number(value) || 0;
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
  }

  class TopologyFlow {
    constructor() {
      this.container = null;
      this.overlay = null;
      this.nodes = new Map();
      this.hits = new Map();
      this.samples = [];
      this.tooltip = null;
      this.width = 0;
      this.height = 0;
      this.active = 0;
      this.enabled = true;
    }

    attach(container) {
      this.container = container || null;
      this.nodes.clear();
      this.width = 0;
      this.height = 0;
      this.active = 0;
      this.clearHits();
      this.hideTooltip();
      this.overlay?.remove();
      this.overlay = null;
      if (!this.container) return;
      const overlay = svgElement('svg', { class: 'flow-overlay', 'aria-hidden': 'true' });
      this.container.appendChild(overlay);
      this.overlay = overlay;
      this.resize();
    }

    setEnabled(enabled) {
      this.enabled = Boolean(enabled);
    }

    resize() {
      if (!this.container || !this.overlay) return;
      const width = Math.max(this.container.scrollWidth, this.container.clientWidth);
      const height = Math.max(this.container.scrollHeight, this.container.clientHeight);
      if (width === this.width && height === this.height) return;
      this.width = width;
      this.height = height;
      this.overlay.setAttribute('viewBox', `0 0 ${width} ${height}`);
      this.overlay.style.width = `${width}px`;
      this.overlay.style.height = `${height}px`;
    }

    resolve(nodeId) {
      if (!this.container) return null;
      this.resize();
      const cached = this.nodes.get(nodeId);
      if (cached?.isConnected) return cached.point;
      const nodes = this.container.querySelectorAll('g.node');
      let target = null;
      for (const node of nodes) {
        if (
          node.id === `flowchart-${nodeId}-0`
          || node.id.endsWith(`-${nodeId}-0`)
          || node.getAttribute('data-id') === nodeId
          || node.id.includes(`-${nodeId}-`)
        ) {
          target = node;
          break;
        }
      }
      if (!target) return null;
      const containerRect = this.container.getBoundingClientRect();
      const rect = target.getBoundingClientRect();
      const point = {
        x: rect.left - containerRect.left + this.container.scrollLeft + rect.width / 2,
        y: rect.top - containerRect.top + this.container.scrollTop + rect.height / 2,
      };
      this.nodes.set(nodeId, { point, isConnected: true });
      return point;
    }

    pulse(event) {
      if (!this.enabled || !this.overlay || document.hidden || reduceMotion?.matches) return;
      if (this.active >= MAX_ACTIVE) return;
      const bounds = this.container?.getBoundingClientRect();
      if (!bounds || bounds.bottom < 0 || bounds.top > window.innerHeight) return;
      const from = this.resolve(event.source);
      const to = this.resolve(event.target);
      if (!from || !to || (from.x === to.x && from.y === to.y)) return;

      const dx = to.x - from.x;
      const dy = to.y - from.y;
      const length = Math.hypot(dx, dy);
      if (!Number.isFinite(length) || length < 2) return;
      const curve = Math.min(76, length * 0.12);
      const normalX = -dy / length;
      const normalY = dx / length;
      const controlX = (from.x + to.x) / 2 + normalX * curve;
      const controlY = (from.y + to.y) / 2 + normalY * curve;
      const pathData = `M ${from.x.toFixed(2)} ${from.y.toFixed(2)} Q ${controlX.toFixed(2)} ${controlY.toFixed(2)} ${to.x.toFixed(2)} ${to.y.toFixed(2)}`;
      const count = Math.max(1, Number(event.count) || 1);
      const bytes = Math.max(0, Number(event.bytes) || 0);
      const amount = Math.max(1, bytes || count);
      const percent = this.trafficPercent(amount);
      const weight = percent / 100;
      const width = 0.8 + weight * 4.2;
      const radius = 2 + weight * 3.2;
      const color = FLOW_COLOR;

      const trail = svgElement('path', {
        d: pathData,
        class: 'flow-trail',
        stroke: color,
        'stroke-width': width.toFixed(2),
        'stroke-linecap': 'round',
        fill: 'none',
      });
      trail.style.stroke = color;
      trail.style.strokeWidth = width.toFixed(2);
      trail.style.filter = `drop-shadow(0 0 5px ${color})`;

      const dot = svgElement('circle', {
        r: radius.toFixed(2),
        fill: color,
      });
      dot.style.filter = `drop-shadow(0 0 7px ${color})`;
      const motion = svgElement('animateMotion', {
        path: pathData,
        dur: '0.78s',
        begin: '0s',
        fill: 'freeze',
      });
      dot.appendChild(motion);

      this.overlay.append(trail, dot);
      this.active += 1;
      this.updateHit(event, pathData, width, percent, count, bytes);
      const cleanup = () => {
        trail.remove();
        dot.remove();
        this.active = Math.max(0, this.active - 1);
      };
      window.setTimeout(cleanup, 920);
    }

    trafficPercent(amount) {
      const now = Date.now();
      this.samples = this.samples.filter((sample) => now - sample.at <= AMOUNT_WINDOW_MS);
      this.samples.push({ at: now, amount });
      const max = this.samples.reduce((value, sample) => Math.max(value, sample.amount), 1);
      return Math.max(6, Math.min(100, Math.round((amount / max) * 100)));
    }

    updateHit(event, pathData, width, percent, count, bytes) {
      const key = `${event.source}->${event.target}`;
      let hit = this.hits.get(key);
      if (!hit) {
        const path = svgElement('path', {
          d: pathData,
          class: 'flow-hit',
          fill: 'none',
          stroke: 'transparent',
          'stroke-width': Math.max(16, width * 3).toFixed(1),
          'stroke-linecap': 'round',
        });
        path.style.pointerEvents = 'stroke';
        hit = { path, timer: null, event, percent, count, bytes, hovered: false };
        path.addEventListener('mouseenter', (mouseEvent) => {
          hit.hovered = true;
          this.showTooltip(mouseEvent, hit);
        });
        path.addEventListener('mousemove', (mouseEvent) => {
          this.showTooltip(mouseEvent, hit);
        });
        path.addEventListener('mouseleave', () => {
          hit.hovered = false;
          this.hideTooltip();
        });
        this.overlay.appendChild(path);
        this.hits.set(key, hit);
      } else {
        hit.path.setAttribute('d', pathData);
        hit.event = event;
        hit.percent = percent;
        hit.count = count;
        hit.bytes = bytes;
      }
      if (hit.timer) clearTimeout(hit.timer);
      hit.timer = window.setTimeout(() => {
        this.hits.delete(key);
        hit.path.remove();
        if (hit.hovered) this.hideTooltip();
      }, HIT_TTL_MS);
    }

    showTooltip(mouseEvent, hit) {
      if (!this.tooltip) {
        this.tooltip = document.createElement('div');
        this.tooltip.className = 'flow-tooltip';
        document.body.appendChild(this.tooltip);
      }
      this.tooltip.textContent = '';
      const title = document.createElement('div');
      title.className = 'flow-tooltip-title';
      title.textContent = `${hit.event.source} → ${hit.event.target}`;
      const line = document.createElement('div');
      line.className = 'flow-tooltip-line';
      line.textContent = `流量 ${hit.percent}% · ${hit.count} 条 · ${formatBytes(hit.bytes)}`;
      this.tooltip.append(title, line);
      const left = Math.min(window.innerWidth - 210, mouseEvent.clientX + 14);
      const top = Math.min(window.innerHeight - 70, mouseEvent.clientY + 14);
      this.tooltip.style.left = `${Math.max(8, left)}px`;
      this.tooltip.style.top = `${Math.max(8, top)}px`;
      this.tooltip.classList.add('visible');
    }

    hideTooltip() {
      this.tooltip?.classList.remove('visible');
    }

    clearHits() {
      for (const hit of this.hits.values()) {
        if (hit.timer) clearTimeout(hit.timer);
        hit.path.remove();
      }
      this.hits.clear();
    }
  }

  window.topologyFlow = new TopologyFlow();
})();
