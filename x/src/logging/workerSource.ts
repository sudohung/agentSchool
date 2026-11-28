/**
 * File sink worker source. It owns the on-disk file handle and the flush queue.
 * The main thread only posts log lines, so it never writes the log file itself.
 */
export const LOG_WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');
const cfg = workerData;
const dir = cfg.dir;
const maxFileBytes = cfg.maxFileBytes;
const maxBufferBytes = cfg.maxBufferBytes;
const flushEveryTicks = cfg.flushEveryTicks;
const tickMs = cfg.tickMs;
const retentionMs = cfg.retentionMs;
const flushThreshold = Math.floor(maxBufferBytes * 0.8);
fs.mkdirSync(dir, { recursive: true });
let buffer = [];
let bufferBytes = 0;
let queue = [];
let currentFile = '';
let currentBytes = 0;
let ticks = 0;
let sequence = 0;
let retryAt = 0;
let retryCount = 0;

function nextFile() {
  do {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    currentFile = path.join(dir, 'log-' + stamp + '-' + sequence++ + '.log');
  } while (fs.existsSync(currentFile));
  currentBytes = 0;
}

function fitLine(line) {
  if (Buffer.byteLength(line) <= maxFileBytes) return line;
  const marker = '\n...[truncated]\n';
  const budget = Math.max(0, maxFileBytes - Buffer.byteLength(marker));
  let output = '';
  let used = 0;
  for (const char of line) {
    const size = Buffer.byteLength(char);
    if (used + size > budget) break;
    output += char;
    used += size;
  }
  return output + marker;
}

function writeLines(lines) {
  let index = 0;
  try {
    for (; index < lines.length; index += 1) {
      const line = fitLine(lines[index]);
      const size = Buffer.byteLength(line);
      if (!currentFile || (currentBytes + size > maxFileBytes && currentBytes > 0)) nextFile();
      fs.appendFileSync(currentFile, line);
      currentBytes += size;
    }
  } catch (error) {
    error.remainingLines = lines.slice(index);
    throw error;
  }
}

function flush(force = false) {
  if (!force && Date.now() < retryAt) return;
  if (buffer.length === 0 && queue.length === 0) return;
  const lines = buffer.splice(0).concat(queue.splice(0));
  bufferBytes = 0;
  try {
    writeLines(lines);
    retryCount = 0;
    retryAt = 0;
  } catch (error) {
    const remaining = Array.isArray(error && error.remainingLines) ? error.remainingLines : lines;
    queue = remaining.concat(queue);
    retryCount += 1;
    retryAt = Date.now() + Math.min(30000, 1000 * (2 ** Math.min(retryCount, 5)));
    parentPort.postMessage({ type: 'error', error: String(error && error.message || error), retryAt });
  }
}

function append(line, size) {
  if (queue.length > 0 || bufferBytes + size > maxBufferBytes) {
    queue.push(line);
    flush();
    return;
  }
  buffer.push(line);
  bufferBytes += size;
  if (bufferBytes >= flushThreshold) flush();
}

function cleanup() {
  const cutoff = Date.now() - retentionMs;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!/^log-.*\.log$/.test(name)) continue;
      const file = path.join(dir, name);
      if (file === currentFile) continue;
      try {
        if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file);
      } catch (_) {
        // another process may have removed it
      }
    }
  } catch (_) {
    // directory may not be readable temporarily
  }
}

const ticker = setInterval(() => {
  ticks += 1;
  if (ticks % flushEveryTicks === 0) flush();
  cleanup();
}, tickMs);
ticker.unref?.();

parentPort.on('message', (message) => {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'log' && typeof message.line === 'string') {
    append(message.line, Number(message.bytes) || Buffer.byteLength(message.line));
    return;
  }
  if (message.type === 'flush') {
    flush(true);
    if (message.requestId !== undefined) parentPort.postMessage({ type: 'flushed', requestId: message.requestId });
    return;
  }
  if (message.type === 'shutdown') {
    flush(true);
    clearInterval(ticker);
    try { parentPort.close(); } catch (_) {}
  }
});
`;
