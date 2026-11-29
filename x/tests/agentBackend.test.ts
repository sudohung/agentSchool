import { describe, expect, it } from 'vitest';
import type { AgentProfileConfig } from '../src/config/config';
import type { AgentBackend } from '../src/agent/backend';
import { AgentBackendRegistry } from '../src/agent/registry';
import { AgentPool, type AgentClient } from '../src/pool/pool';
import { OpenCodeProtocolRegistry } from '../src/providers/opencode/registry';
import { V1Protocol } from '../src/providers/opencode/v1/protocol';
import { V2Protocol } from '../src/providers/opencode/v2/protocol';
import { silentLogger } from '../src/logger';
import { TEST_AGENT_CAPABILITIES } from './helpers/agentCapabilities';

class BackendClient implements AgentClient {
  readonly provider = 'custom';
  readonly capabilities = TEST_AGENT_CAPABILITIES;
  async health() { return true; }
  async createSession() { return { id: 'custom-session' }; }
  async prompt() { return {}; }
  async abort() {}
  async replyPermission() {}
  async answerQuestion() {}
  onEvent() { return () => {}; }
  startEvents() {}
  stopEvents() {}
}

const profile: AgentProfileConfig = {
  id: 'custom-1',
  instanceId: 'custom-1',
  provider: 'custom',
  baseUrl: 'http://custom',
  tags: [],
  maxConcurrency: 1,
  enabled: true,
};

describe('AgentBackendRegistry', () => {
  it('creates the default opencode client', () => {
    const registry = new AgentBackendRegistry();
    const client = registry.create({ ...profile, provider: undefined }, { logger: silentLogger });
    expect(client.provider).toBe('opencode');
  });

  it('creates a registered provider without touching opencode', () => {
    const backend: AgentBackend = {
      provider: 'custom',
      transport: 'http-sse',
      validate() {},
      create: () => new BackendClient(),
    };
    const registry = new AgentBackendRegistry([backend]);
    const client = registry.create(profile, { logger: silentLogger });
    expect(client).toBeInstanceOf(BackendClient);
    expect(client.provider).toBe('custom');
  });

  it('lets the pool use the backend registry', () => {
    const backend: AgentBackend = {
      provider: 'custom',
      transport: 'http-sse',
      validate() {},
      create: () => new BackendClient(),
    };
    const pool = new AgentPool({
      profiles: [profile],
      backendRegistry: new AgentBackendRegistry([backend]),
      logger: silentLogger,
      healthIntervalMs: 60000,
    });
    expect(pool.getClientForProfile('custom-1')).toBeInstanceOf(BackendClient);
  });
});

describe('opencode protocol registry', () => {
  const credentials = {};
  const probe = (status: number, version?: string) => async () => ({ status, body: { version } });

  it('resolves configured versions directly', async () => {
    const registry = new OpenCodeProtocolRegistry();
    await expect(registry.resolve('v1', credentials, probe(404))).resolves.toMatchObject({
      protocol: expect.any(V1Protocol),
    });
    await expect(registry.resolve('v2', credentials, probe(404))).resolves.toMatchObject({
      protocol: expect.any(V2Protocol),
    });
  });

  it('detects v2 and falls back to v1', async () => {
    const registry = new OpenCodeProtocolRegistry();
    await expect(registry.resolve('auto', credentials, probe(200, '2.1.0'))).resolves.toMatchObject({
      protocol: expect.any(V2Protocol),
    });
    await expect(registry.resolve('auto', credentials, probe(404))).resolves.toMatchObject({
      protocol: expect.any(V1Protocol),
    });
  });

  it('supports a future major version without changing v1/v2', async () => {
    const registry = new OpenCodeProtocolRegistry();
    registry.register({ id: 'v3', major: 3, create: () => new V2Protocol() });
    await expect(registry.resolve('auto', credentials, probe(200, '3.0.0'))).resolves.toMatchObject({
      protocol: expect.any(V2Protocol),
    });
  });
});

describe('v1 protocol event normalization', () => {
  it('normalizes message.updated info and status idle', () => {
    const protocol = new V1Protocol();
    expect(protocol.decodeEvent({
      type: 'message.updated',
      properties: {
        info: { id: 'm1', sessionID: 's1', finish: 'stop', time: { completed: 1 } },
      },
    })).toMatchObject({
      type: 'message.updated',
      properties: { sessionID: 's1', messageID: 'm1', finish: 'stop' },
    });
    expect(protocol.decodeEvent({
      type: 'session.status',
      properties: { sessionID: 's1', status: { type: 'idle' } },
    })).toMatchObject({
      type: 'session.idle',
      properties: { sessionID: 's1' },
    });
  });
});
