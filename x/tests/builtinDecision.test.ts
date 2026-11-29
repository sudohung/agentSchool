import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig, BUILTIN_DECISION_INSTANCE_ID, BUILTIN_DECISION_TAGS } from '../src/config/config';
import { AgentPool } from '../src/pool/pool';
import { silentLogger } from '../src/logger';
import { TEST_AGENT_CAPABILITIES } from './helpers/agentCapabilities';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function configDir(decisionBaseUrl?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'x-builtin-'));
  dirs.push(dir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'x.json'), JSON.stringify({
    nodeId: 'x-test',
    routing: {
      peerSelection: {
        provider: 'agent-pool',
        decisionProfile: 'custom-router',
        ...(decisionBaseUrl ? { decisionBaseUrl } : {}),
      },
    },
  }));
  return dir;
}

describe('built-in decision profile', () => {
  it('is created with fixed id/instance/tags and the user-provided base URL', () => {
    const dir = configDir('http://router:4097');
    writeFileSync(join(dir, 'agents.json'), JSON.stringify({
      instances: [{ id: 'oc-1', baseUrl: 'http://opencode:4097', tags: ['java'], maxConcurrency: 1 }],
    }));
    const config = loadConfig({ configDir: dir, requireIdentity: false });
    const profile = config.profiles.find((item) => item.id === 'x-router');
    expect(profile).toMatchObject({
      id: 'x-router',
      instanceId: BUILTIN_DECISION_INSTANCE_ID,
      baseUrl: 'http://router:4097',
      tags: BUILTIN_DECISION_TAGS,
      maxConcurrency: 1,
      internal: true,
      readOnly: true,
      enabled: true,
    });
    expect(config.routing?.peerSelection.decisionProfile).toBe('x-router');
  });

  it('allows more than one primary opencode profile', () => {
    const dir = configDir('http://router:4097');
    writeFileSync(join(dir, 'agents.json'), JSON.stringify({
      instances: [
        { id: 'oc-1', baseUrl: 'http://opencode:4097', tags: ['java'], maxConcurrency: 1 },
        { id: 'oc-2', baseUrl: 'http://opencode:4098', tags: ['gpu'], maxConcurrency: 1 },
      ],
    }));
    const config = loadConfig({ configDir: dir, requireIdentity: false });
    expect(config.profiles.map((profile) => profile.id).sort()).toEqual(['oc-1', 'oc-2', 'x-router']);
  });

  it('rejects startup without an explicit base URL', () => {
    const dir = configDir();
    writeFileSync(join(dir, 'agents.json'), JSON.stringify({
      instances: [{ id: 'oc-1', baseUrl: 'http://opencode:4097', tags: ['java'], maxConcurrency: 1 }],
    }));
    expect(() => loadConfig({ configDir: dir, requireIdentity: false })).toThrow(/decisionBaseUrl/);
  });

  it('keeps only id/instance fixed and preserves editable settings', () => {
    const dir = configDir();
    writeFileSync(join(dir, 'profiles.json'), JSON.stringify({
      profiles: [{
        id: 'x-router',
        instanceId: 'oc-1',
        baseUrl: 'http://custom-router:4097',
        tags: ['old'],
        maxConcurrency: 9,
        internal: false,
        readOnly: false,
        enabled: false,
      }],
    }));
    const config = loadConfig({ configDir: dir, requireIdentity: false });
    expect(config.profiles[0]).toMatchObject({
      id: 'x-router',
      instanceId: BUILTIN_DECISION_INSTANCE_ID,
      baseUrl: 'http://custom-router:4097',
      tags: ['old'],
      maxConcurrency: 9,
      internal: false,
      readOnly: false,
      enabled: false,
    });
  });

  it('cannot be removed from the pool', () => {
    const pool = new AgentPool({
      profiles: [{
        id: 'x-router',
        instanceId: BUILTIN_DECISION_INSTANCE_ID,
        baseUrl: 'http://router:4097',
        tags: BUILTIN_DECISION_TAGS,
        maxConcurrency: 1,
        internal: true,
        enabled: true,
      }],
      logger: silentLogger,
      clientFactory: () => new (class {
        readonly provider = 'fake';
        readonly capabilities = TEST_AGENT_CAPABILITIES;
        async health() { return true; }
        async createSession() { return { id: 's' }; }
        async prompt() { return {}; }
        async abort() {}
        async replyPermission() {}
        async answerQuestion() {}
        onEvent() { return () => {}; }
        startEvents() {}
        stopEvents() {}
      })(),
    });
    expect(() => pool.removeProfile('x-router')).toThrow(/built-in/);
  });
});
