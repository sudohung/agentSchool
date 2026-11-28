import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PeerConfigStore } from '../src/config/peerConfigStore';
import { generateIdentity } from '../src/connection/crypto';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function store(): { store: PeerConfigStore; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'x-peer-config-'));
  dirs.push(dir);
  const file = join(dir, 'peers.json');
  return { store: new PeerConfigStore(file), file };
}

describe('peer config store', () => {
  it('returns an empty list when the file is missing', () => {
    const { store: configs } = store();
    expect(configs.load()).toEqual([]);
  });

  it('writes peers with restrictive permissions and updates by id', () => {
    const { store: configs, file } = store();
    const { publicKey } = generateIdentity(1024);
    configs.upsert({ id: 'x-b', url: 'ws://b/peer', publicKey, direction: 'outbound', enabled: true });
    expect(configs.load()).toHaveLength(1);
    expect(statSync(file).mode & 0o777).toBe(0o600);

    configs.upsert({ id: 'x-b', url: 'ws://b2/peer', publicKey, direction: 'both', enabled: true });
    const loaded = configs.load();
    expect(loaded).toHaveLength(1);
    expect(loaded[0].url).toBe('ws://b2/peer');

    configs.upsert({ id: 'x-c', url: 'ws://c/peer', publicKey, direction: 'inbound', enabled: true });
    expect(configs.load().map((p) => p.id)).toEqual(['x-b', 'x-c']);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ peers: [{ id: 'x-b' }, { id: 'x-c' }] });
  });

  it('removes peers and keeps the file valid', () => {
    const { store: configs, file } = store();
    const { publicKey } = generateIdentity(1024);
    configs.upsert({ id: 'x-b', url: 'ws://b/peer', publicKey, direction: 'outbound', enabled: true });
    configs.remove('x-b');
    expect(configs.load()).toEqual([]);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ peers: [] });
  });

  it('rejects malformed files', () => {
    const { store: configs, file } = store();
    configs.save([]);
    writeFileSync(file, JSON.stringify({ peers: [{ id: 'x' }] }));
    expect(() => configs.load()).toThrow();
  });
});
