import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkerPersistence } from '../src/persistence/worker';
import { openDatabase, closeDatabase } from '../src/store/db';
import { Store } from '../src/store/dao';
import { DEFAULT_TRANSPORT } from '../src/config/config';
import { waitFor, sleep } from './helpers/testNode';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'x-persist-'));
  dirs.push(dir);
  const dbPath = join(dir, 'x.db');
  const db = openDatabase(dbPath);
  const store = new Store(db);
  const persistence = new WorkerPersistence({
    store,
    dbPath,
    config: {
      ...DEFAULT_TRANSPORT.persistence,
      workerTickMs: 50,
      flushEveryTicks: 1,
      ackedCleanupEveryTicks: 2,
      ackedRetentionMs: 1,
      cleanupLimit: 100,
      walCheckpointEveryTicks: 2,
    },
  });
  return { dir, db, store, persistence };
}

describe('persistence worker', () => {
  it('batches outbox writes, watermarks, inbound seq and cleans acked rows', async () => {
    const { db, store, persistence } = setup();
    try {
      await waitFor(() => persistence.isReady(), 5000, 'worker ready');
      persistence.append({ peerId: 'p', sessionId: 's', turnId: 't', seq: 1, type: 'chunk', payload: { a: 1 } });
      expect(persistence.listPending().map((row) => row.seq)).toEqual([1]);
      persistence.ack('p', 's', 't', 1);
      expect(persistence.listPending()).toEqual([]);
      persistence.acceptInbound('p', 's', 't', 7);
      expect(persistence.acceptInbound('p', 's', 't', 7)).toBe(false);

      await waitFor(() => store.ackWatermark.get('p', 's', 't') === 1, 3000, 'ack watermark persisted');
      await waitFor(() => store.inboundSeq.lastSeq('p', 's', 't') === 7, 3000, 'inbound persisted');
      expect(persistence.lastInbound('p', 's', 't')).toBe(7);

      await sleep(250);
      expect(store.outbox.listBySession('p', 's')).toHaveLength(0);
    } finally {
      await persistence.close();
      closeDatabase(db);
    }
  });

  it('delays, verifies and clears turn output parts in the persistence worker', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'x-turn-output-'));
    dirs.push(dir);
    const dbPath = join(dir, 'x.db');
    const db = openDatabase(dbPath);
    const store = new Store(db);
    const persistence = new WorkerPersistence({
      store,
      dbPath,
      config: {
        ...DEFAULT_TRANSPORT.persistence,
        workerTickMs: 50,
        turnOutputCleanup: {
          enabled: true,
          cleanupEveryTicks: 2,
          delayMs: 0,
          batchSize: 10,
          hardDeleteAfterMs: 0,
          verifyHash: true,
        },
      },
    });
    try {
      store.turnOutputs.upsertPart({
        sessionId: 's',
        turnId: 't',
        messageId: 'turn',
        partId: 'aggregate',
        kind: 'text',
        ordinal: 1,
        text: 'hello',
        status: 'done',
      });
      store.turnOutputs.finalize({ sessionId: 's', turnId: 't', text: 'hello', status: 'done' });
      await waitFor(() => persistence.isReady(), 5000, 'worker ready');
      await waitFor(() => store.turnOutputs.get('t')?.partsClearedAt !== undefined, 3000, 'parts cleared');
      const parts = store.turnOutputs.listParts('t');
      expect(parts).toHaveLength(1);
      expect(parts[0].text).toBeUndefined();
      expect(parts[0].textClearedAt).toBeTruthy();
      expect(parts[0].partId).toBe('aggregate');
    } finally {
      await persistence.close();
      closeDatabase(db);
    }
  });

  it('writes critical done events through the main connection immediately', async () => {
    const { db, store, persistence } = setup();
    try {
      await waitFor(() => persistence.isReady(), 5000, 'worker ready');
      persistence.append({
        peerId: 'p',
        sessionId: 's',
        turnId: 't',
        seq: 9,
        type: 'done',
        payload: { text: 'ok' },
        critical: true,
      });
      expect(store.outbox.listBySession('p', 's')).toHaveLength(1);
      persistence.ack('p', 's', 't', 9);
      await waitFor(() => store.ackWatermark.get('p', 's', 't') === 9, 3000, 'critical acked');
      await sleep(200);
      expect(store.outbox.listBySession('p', 's')).toHaveLength(0);
    } finally {
      await persistence.close();
      closeDatabase(db);
    }
  });
});
