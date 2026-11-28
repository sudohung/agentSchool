/**
 * Plain CommonJS worker source (eval: true), so it works from tsx/vitest and dist
 * without needing a separate compiled entry file.
 */
export const PERSISTENCE_WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const cfg = workerData;
const db = new DatabaseSync(cfg.dbPath);
db.exec('PRAGMA journal_mode=WAL;');
db.exec('PRAGMA synchronous=' + cfg.synchronous + ';');
db.exec('PRAGMA busy_timeout=5000;');
const insertOutbox = db.prepare("INSERT OR IGNORE INTO peer_outbox (id,peer_id,session_id,turn_id,seq,type,payload,status,attempts,created_at) VALUES (?,?,?,?,?,?,?,'pending',0,?)");
const upsertAck = db.prepare("INSERT INTO peer_ack_watermark (peer_id,session_id,turn_id,last_acked_seq) VALUES (?,?,?,?) ON CONFLICT(peer_id,session_id,turn_id) DO UPDATE SET last_acked_seq=MAX(peer_ack_watermark.last_acked_seq, excluded.last_acked_seq)");
const updateAcked = db.prepare("UPDATE peer_outbox SET status='acked', acked_at=? WHERE peer_id=? AND session_id=? AND turn_id=? AND seq<=? AND status='pending'");
const upsertInbound = db.prepare("INSERT INTO peer_inbound_seq (peer_id,session_id,turn_id,last_seq) VALUES (?,?,?,?) ON CONFLICT(peer_id,session_id,turn_id) DO UPDATE SET last_seq=MAX(peer_inbound_seq.last_seq, excluded.last_seq)");
const bumpAttempt = db.prepare("UPDATE peer_outbox SET attempts=attempts+1 WHERE peer_id=? AND session_id=? AND turn_id=? AND seq=?");
const markFailed = db.prepare("UPDATE peer_outbox SET status='failed' WHERE peer_id=? AND session_id=? AND turn_id=? AND seq=? AND status='pending'");
// Reconcile rows that were acked in-memory before a crash but not marked on disk.
db.exec("UPDATE peer_outbox SET status='acked', acked_at=" + Date.now() + " WHERE status='pending' AND EXISTS (SELECT 1 FROM peer_ack_watermark w WHERE w.peer_id=peer_outbox.peer_id AND w.session_id=peer_outbox.session_id AND w.turn_id=peer_outbox.turn_id AND peer_outbox.seq<=w.last_acked_seq)");
const cleanup = db.prepare("DELETE FROM peer_outbox WHERE id IN (SELECT id FROM peer_outbox WHERE status='acked' AND acked_at IS NOT NULL AND acked_at < ? LIMIT ?)");
let appends = [];
let acks = [];
let inbounds = [];
let attempts = [];
let failures = [];
let waiters = [];
let ticks = 0;
let dirty = false;
const tick = () => {
  ticks += 1;
  if (ticks % cfg.flushEveryTicks === 0 && dirty) flush();
  if (ticks % cfg.cleanupEveryTicks === 0) {
    try {
      cleanup.run(Date.now() - cfg.ackedRetentionMs, cfg.cleanupLimit);
    } catch (error) {
      parentPort.postMessage({ type: 'error', error: String(error && error.message || error) });
    }
  }
  if (ticks % cfg.checkpointEveryTicks === 0) {
    try {
      db.exec('PRAGMA wal_checkpoint(PASSIVE);');
    } catch (error) {
      parentPort.postMessage({ type: 'error', error: String(error && error.message || error) });
    }
  }
};
const timer = setInterval(tick, cfg.tickMs);
function flush(requestId) {
  if (!dirty && requestId === undefined) return;
  const ackMax = new Map();
  try {
    db.exec('BEGIN IMMEDIATE');
    for (const row of appends) {
      insertOutbox.run(row.id, row.peerId, row.sessionId, row.turnId, row.seq, row.type, row.payload, row.createdAt);
    }
    for (const entry of acks) {
      const key = entry.peerId + '|' + entry.sessionId + '|' + entry.turnId;
      const current = ackMax.get(key);
      if (!current || entry.seq > current.seq) ackMax.set(key, entry);
    }
    for (const entry of ackMax.values()) {
      upsertAck.run(entry.peerId, entry.sessionId, entry.turnId, entry.seq);
      updateAcked.run(Date.now(), entry.peerId, entry.sessionId, entry.turnId, entry.seq);
    }
    for (const entry of inbounds) {
      upsertInbound.run(entry.peerId, entry.sessionId, entry.turnId, entry.lastSeq);
    }
    for (const entry of attempts) {
      bumpAttempt.run(entry.peerId, entry.sessionId, entry.turnId, entry.seq);
    }
    for (const entry of failures) {
      markFailed.run(entry.peerId, entry.sessionId, entry.turnId, entry.seq);
    }
    db.exec('COMMIT');
    appends = [];
    acks = [];
    inbounds = [];
    attempts = [];
    failures = [];
    dirty = false;
    if (requestId !== undefined) parentPort.postMessage({ type: 'flushed', requestId });
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    if (requestId !== undefined) parentPort.postMessage({ type: 'error', requestId, error: String(error && error.message || error) });
    else parentPort.postMessage({ type: 'error', error: String(error && error.message || error) });
  }
}
parentPort.on('message', (message) => {
  switch (message.type) {
    case 'append':
      appends.push(message.row);
      dirty = true;
      break;
    case 'ack':
      acks.push(message);
      dirty = true;
      break;
    case 'inbound':
      inbounds.push(message);
      dirty = true;
      break;
    case 'attempt':
      attempts.push(message);
      dirty = true;
      break;
    case 'fail':
      failures.push(message);
      dirty = true;
      break;
    case 'flush':
      flush(message.requestId);
      break;
    case 'shutdown':
      flush();
      clearInterval(timer);
      try { db.close(); } catch (_) {}
      parentPort.close();
      break;
    default:
      break;
  }
});
`;
