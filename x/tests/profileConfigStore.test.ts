import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ProfileConfigStore } from '../src/config/profileConfigStore';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function store(): { store: ProfileConfigStore; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'x-profile-config-'));
  dirs.push(dir);
  const file = join(dir, 'profiles.json');
  return { store: new ProfileConfigStore(file), file };
}

describe('profile config store', () => {
  it('returns an empty list when the file is missing', () => {
    expect(store().store.load()).toEqual([]);
  });

  it('saves profiles with restrictive permissions and defaults', () => {
    const { store: configs, file } = store();
    configs.save([
      { id: 'oc-1', instanceId: 'oc-1', baseUrl: 'http://127.0.0.1:4096', tags: ['java'], maxConcurrency: 2, enabled: true },
    ]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(configs.load()).toMatchObject([{ id: 'oc-1', instanceId: 'oc-1', maxConcurrency: 2 }]);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ profiles: [{ id: 'oc-1' }] });
  });

  it('ensures a file only once and removes profiles', () => {
    const { store: configs, file } = store();
    const initial = [
      { id: 'oc-1', instanceId: 'oc-1', baseUrl: 'http://127.0.0.1:4096', tags: [], maxConcurrency: 1, enabled: true },
    ];
    configs.ensure(initial);
    configs.save([
      ...initial,
      { id: 'oc-2', instanceId: 'oc-2', baseUrl: 'http://127.0.0.1:4097', tags: [], maxConcurrency: 1, enabled: true },
    ]);
    configs.ensure([{ id: 'ignored', instanceId: 'ignored', baseUrl: 'http://x', tags: [], maxConcurrency: 1, enabled: true }]);
    expect(configs.load().map((profile) => profile.id)).toEqual(['oc-1', 'oc-2']);
    configs.remove('oc-1');
    expect(configs.load().map((profile) => profile.id)).toEqual(['oc-2']);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ profiles: [{ id: 'oc-2' }] });
  });
});
