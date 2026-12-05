import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase, closeDatabase, type Database } from '../src/store/db';
import { Store } from '../src/store/dao';
import type { CapabilityEntry } from '../src/protocol/types';

const open: Database[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const db of open.splice(0)) closeDatabase(db);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function entry(peerId?: string): CapabilityEntry {
  return {
    agentId: 'oc-1',
    instanceId: 'oc-1',
    tags: ['java'],
    maxConcurrency: 1,
    status: 'healthy',
    source: peerId ? 'peer' : 'local',
    peerId,
    version: 1,
  };
}

describe('capability store', () => {
  it('keeps the same agent id for local and multiple peers', () => {
    const db = openDatabase(':memory:');
    open.push(db);
    const store = new Store(db);
    store.capabilities.replaceSource('local', [entry()]);
    store.capabilities.replaceSource(
      'peer',
      [{ ...entry('x-b'), endpointId: 'ep-1', nodeId: 'x-b' }],
      'x-b',
    );
    store.capabilities.replaceSource('peer', [entry('x-c')], 'x-c');
    expect(store.capabilities.list()).toHaveLength(3);
    expect(store.capabilities.list().find((item) => item.peerId === 'x-b')).toMatchObject({ endpointId: 'ep-1', nodeId: 'x-b' });
    expect(store.capabilities.list().map((item) => item.peerId ?? 'local').sort()).toEqual(['local', 'x-b', 'x-c']);
    store.capabilities.removePeer('x-b');
    expect(store.capabilities.list()).toHaveLength(2);
  });

  it('migrates the old agent_id primary key without losing rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'x-capability-'));
    dirs.push(dir);
    const path = join(dir, 'x.db');
    const old = openDatabase(path);
    old.exec(`
DROP TABLE capabilities;
CREATE TABLE capabilities (
  agent_id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  tags TEXT NOT NULL,
  model TEXT,
  max_concurrency INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,
  source TEXT NOT NULL,
  peer_id TEXT,
  version INTEGER NOT NULL
);
INSERT INTO capabilities VALUES ('oc-1', 'oc-1', '["java"]', NULL, 1, 'healthy', 'local', NULL, 1);
`);
    closeDatabase(old);

    const db = openDatabase(path);
    open.push(db);
    const rows = new Store(db).capabilities.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ agentId: 'oc-1', source: 'local', peerId: undefined });
  });
});
