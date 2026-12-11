#!/usr/bin/env node
/**
 * agentBot <-> X peer 联调 smoke test。
 *
 * 不依赖飞书、不依赖真实 opencode：
 *   1. 启动一个 X-A 节点（inbound，只负责 accept）；
 *   2. 启动 agentBot 内嵌 X Core（outbound，主动拨 X-A）；
 *   3. 等待握手 + capability 同步；
 *   4. 检查 X-A 能看到 agentBot 的 role；
 *   5. 清理。
 *
 * 运行：
 *   cd agentBot
 *   ./scripts/prepare-x-package.sh
 *   npm install ./vendor/x-agent-net.tgz
 *   node scripts/smoke-peer.mjs
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startXPeer } from '../src/x/host.js';

process.env.X_PEER_ENABLED = '1';
const lib = await import('x-agent-net/lib');

const dir = mkdtempSync(join(tmpdir(), 'agentbot-peer-smoke-'));
const botDir = join(dir, 'bot');
const xDir = join(dir, 'x');
mkdirSync(botDir, { recursive: true });
mkdirSync(xDir, { recursive: true });

const botIdentity = lib.generateIdentity(1024);
const xIdentity = lib.generateIdentity(1024);
writeIdentity(join(botDir, 'keys', 'identity.json'), botIdentity);
writeIdentity(join(xDir, 'keys', 'identity.json'), xIdentity);

const port = 19000 + (process.pid % 1000);

writeJson(join(botDir, 'x.json'), {
  nodeId: 'agentbot-smoke',
  host: '127.0.0.1',
  port,
  adminPort: port + 1,
  dataDir: 'data',
  maxGlobalConcurrency: 2,
  contextBudgetTokens: 8000,
  agentFile: 'xagent.md',
  routing: { peerSelection: { provider: 'none' } },
  bindings: { enabled: true, multi: true },
});
writeJson(join(botDir, 'peers.json'), {
  peers: [
    {
      id: 'x-smoke',
      url: `ws://127.0.0.1:${port + 2}/peer`,
      publicKey: xIdentity.publicKey,
      direction: 'outbound',
      enabled: true,
      policy: { canServe: true, canCall: false, allowedAgentIds: ['troubleshooter'] },
    },
  ],
});

writeJson(join(xDir, 'x.json'), {
  nodeId: 'x-smoke',
  host: '127.0.0.1',
  port: port + 2,
  adminPort: port + 3,
  dataDir: 'data',
  maxGlobalConcurrency: 2,
  contextBudgetTokens: 8000,
  agentFile: 'xagent.md',
  routing: { peerSelection: { provider: 'none' } },
  bindings: { enabled: true, multi: true },
});
writeJson(join(xDir, 'peers.json'), {
  peers: [
    {
      id: 'agentbot-smoke',
      url: 'ws://127.0.0.1:1/peer',
      publicKey: botIdentity.publicKey,
      direction: 'inbound',
      enabled: true,
      policy: { canCall: true, canServe: false, allowedAgentIds: ['troubleshooter'] },
    },
  ],
});

const roleRegistry = {
  getConfig: () => ({
    instances: { smoke: { baseUrl: 'http://127.0.0.1:1', directory: '' } },
    roles: [
      {
        key: 'troubleshooter',
        name: '问题排查',
        desc: 'smoke role',
        instance: 'smoke',
        model: 'smoke/model',
        readOnly: true,
      },
    ],
    session: { maxConcurrent: 1 },
  }),
};

let bot;
let xNode;
let xDb;
let xServer;
try {
  console.log('>>> start X-A peer server (inbound)');
  const xConfig = lib.loadConfig({ configDir: xDir });
  mkdirSync(xConfig.dataDir, { recursive: true });
  xDb = lib.openDatabase(join(xConfig.dataDir, 'x.db'));
  const store = new lib.Store(xDb);
  xNode = lib.createXNode(xConfig, { store, kind: 'x' });
  xNode.start();
  xServer = lib.startPeerServer({ host: '127.0.0.1', port: port + 2, peers: xNode.peers });
  await xServer.ready;

  console.log('>>> start agentBot peer client (outbound)');
  bot = await startXPeer({ roleRegistry, configDir: botDir });
  if (!bot) throw new Error('startXPeer returned undefined (X_PEER_ENABLED=1?)');

  await waitFor(() => xNode.peers.isReady('agentbot-smoke'), 8000, 'peer ready');
  const findCapability = () => xNode.registry
    .snapshot()
    .find((entry) => entry.peerId === 'agentbot-smoke' && entry.agentId === 'troubleshooter');
  await waitFor(() => Boolean(findCapability()), 8000, 'capability sync');
  const capability = findCapability();
  if (!capability) throw new Error('agentBot role capability not visible on X');
  console.log('✅ peer ready, capability:', capability.agentId, capability.tags.join(','));
  console.log('✅ smoke test passed');
} finally {
  await bot?.stop().catch(() => undefined);
  xServer?.close();
  await xNode?.stop().catch(() => undefined);
  if (xDb) lib.closeDatabase(xDb);
  rmSync(dir, { recursive: true, force: true });
}

function writeIdentity(path, identity) {
  writeJson(path, identity);
}

function writeJson(path, data) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

async function waitFor(check, timeoutMs, label) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
