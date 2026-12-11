# agentBot 作为 X Peer（xpeer provider）

> 对应 X 侧设计：`docs/plans/2026-12-02-x-binding-provider-implementation-design.md`
> 目标：让 X 用 `peer:agentbot/<role>` 直接调用 agentBot 的职能（role），并复用 X 的绑定/流式/取消/问答能力。

## 1. 前提

- agentBot 镜像使用 `node:24`（内置 `node:sqlite`，X Core 依赖）。
- X 已执行 `npm run build`，`dist/` 可作为 `x-agent-net` 包被 agentBot 加载。
- 已生成 agentBot 的 X 身份密钥。

## 2. 初始化 X 配置

在 agentBot 仓库根目录执行（假设 X 在 `../x`）：

```bash
cd ../x
npm run build
npx tsx src/main.ts keygen --dir ../agentBot/config/x
```

创建 `agentBot/config/x/x.json`：

```json
{
  "nodeId": "agentbot-prod",
  "host": "0.0.0.0",
  "port": 8790,
  "adminPort": 8791,
  "peerFrameEncryption": "preferred",
  "dataDir": "data",
  "maxGlobalConcurrency": 4,
  "contextBudgetTokens": 32000,
  "executionTimeoutMs": 1800000,
  "heartbeatMs": 15000,
  "maxDepth": 3,
  "agentFile": "xagent.md",
  "routing": {
    "peerSelection": {
      "provider": "none"
    }
  },
  "bindings": {
    "enabled": true,
    "multi": true,
    "maxPerSession": 4,
    "maxParkedPerSession": 2,
    "maxParkedPerPeer": 32,
    "parkedTtlMs": 1800000
  }
}
```

> `host` / `port` 是 X Core 的 schema 保留字段；agentBot 只拨出不监听，容器内不需要映射 8790。
> `routing.peerSelection.provider` 必须是 `none`，否则 X 会尝试加载内置决策 profile（需要额外的 decisionBaseUrl）。

`agentBot/config/x/profiles.json` 由 `roles.json` 自动生成（启动时 `syncProfiles`），无需手写。生成结构：

```json
{
  "profiles": [
    {
      "id": "troubleshooter",
      "instanceId": "meme",
      "baseUrl": "http://172.17.0.1:4096",
      "provider": "opencode",
      "model": "qianwen-token-plan-personal/deepseek-v4.1-flash-1017",
      "workdir": "/workspace",
      "tags": ["agentbot", "troubleshooter", "readonly"],
      "maxConcurrency": 4,
      "prompt": "……",
      "readOnly": true,
      "enabled": true
    }
  ]
}
```

## 3. 登记对端 X

在 `agentBot/config/x/peers.json` 写入对端 X 的节点信息。agentBot 只做主动拨号的 client，不监听 peer 端口：

```json
{
  "peers": [
    {
      "id": "x-a",
      "url": "ws://8.138.107.44:8788/peer",
      "publicKey": "-----BEGIN PUBLIC KEY-----\n...X-A 公钥...\n-----END PUBLIC KEY-----",
      "direction": "outbound",
      "enabled": true,
      "policy": {
        "canServe": true,
        "canCall": false,
        "allowedAgentIds": ["troubleshooter"],
        "maxSessions": 4,
        "maxConcurrency": 2,
        "sessionTtlMs": 1800000
      }
    }
  ]
}
```

`url` 必须从 agentBot 容器可达；`direction=outbound` 时断线会按 1s~30s 指数退避自动重连。

X-A 的 `x.json` 需要打开绑定（否则仍走旧的单槽远端逻辑）：

```json
{
  "bindings": {
    "enabled": true,
    "multi": true
  }
}
```

在 X-A 的 `peers.json` 加入 agentBot（链路由 agentBot 拨入，X-A 只 accept；`url` 不参与拨号）：

```json
{
  "id": "agentbot",
  "url": "ws://agentbot-unused/peer",
  "publicKey": "-----BEGIN PUBLIC KEY-----\n...agentBot 公钥...\n-----END PUBLIC KEY-----",
  "direction": "inbound",
  "enabled": true,
  "policy": {
    "canCall": true,
    "canServe": false,
    "allowedAgentIds": ["troubleshooter"],
    "maxSessions": 4,
    "maxConcurrency": 2
  }
}
```

## 4. 启用

```bash
X_PEER_ENABLED=1 node src/index.js
```

启动后会：

1. 读取 `config/roles.json`，生成 `config/x/profiles.json` 与 `config/x/xagent.md`；
2. `createXNode({ kind: 'agentbot' })` 启动 X Core；
3. 按 `peers.json` 中 `direction=outbound` 的对端主动拨号，不启动 peer listener；
4. 把 `ownsAgentSession` 注册给 `OpencodeListener`，避免远端会话的 question/permission 误发到飞书默认群。

未启用或未加载到 X 时，`startXPeer` 返回 `undefined`，飞书链路不受影响。

## 5. 在 X 侧使用

```text
target = peer:agentbot/troubleshooter
```

切换角色：

```text
peer:agentbot/<other-role>
```

X 会为每个 role 建立独立 binding；切走为 `parked`，切回复用原远端会话。

## 6. 双入口注意事项

M0/M1 阶段 Feishu 老链路仍存在：

- 建议 X peer 使用独立 opencode 实例，避免两套 SSE 订阅互相干扰。
- 若共享实例，`OpencodeListener` 的 `sessionOwner` 短路必须开启（`startXPeer` 会自动注册）。
- 并发预算：`X maxGlobalConcurrency` + agentBot `session.maxConcurrent` 不应超过 opencode 实例承载能力。

## 7. 打包

agentBot 的 `startXPeer` 使用动态 `import('x-agent-net/lib')`，因此需要把 X 的构建产物装进 agentBot 的运行环境。

### 7.1 本地开发

```bash
cd agentSchool/agentBot
./scripts/prepare-x-package.sh
# 产物：vendor/x-agent-net.tgz
npm install ./vendor/x-agent-net.tgz
X_PEER_ENABLED=1 node src/index.js
```

`prepare-x-package.sh` 会：

1. 在 `../x` 执行 `npm run build`；
2. `npm pack` 并输出 `vendor/x-agent-net.tgz`。

### 7.2 Docker

`Dockerfile` 已支持可选的 `vendor/x-agent-net.tgz`：

```bash
cd agentSchool/agentBot
./deploy-peer.sh
```

`deploy-peer.sh` 会先打包 X，再构建镜像并以 `X_PEER_ENABLED=1` 启动。

`docker-compose.yml` 只需要启用开关，不需要映射 peer 端口（agentBot 不监听）：

```yaml
environment:
  - X_PEER_ENABLED=${X_PEER_ENABLED:-0}
```

所以也可以手动：

```bash
./scripts/prepare-x-package.sh
X_PEER_ENABLED=1 docker compose build
X_PEER_ENABLED=1 docker compose up -d
```

### 7.3 验证镜像与联调

```bash
# 1. 只验证 X 是否随镜像安装
docker run --rm --entrypoint node agent-bot:latest \
  --input-type=module -e "const lib=await import('x-agent-net/lib'); console.log(typeof lib.createXNode)"

# 2. 完整 peer 联调（不需要飞书、不需要真实 opencode）
docker run --rm --entrypoint node agent-bot:latest scripts/smoke-peer.mjs
```

本地等价：

```bash
npm run pack:x
npm install ./vendor/x-agent-net.tgz
npm run smoke:peer
```

成功输出：

```text
✅ peer ready, capability: troubleshooter agentbot,troubleshooter,readonly
✅ smoke test passed
```

未安装 X 时 `startXPeer` 会自动跳过，飞书链路不受影响。

## 8. 常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| `X peer 未启动：缺少 config/x/x.json` | 未初始化 | 按第 2 节创建 |
| `无法加载 x-agent-net` | 未 build / 未安装 | `cd x && npm run build`，并安装到 agentBot |
| `missing identity` | 未生成密钥 | `x keygen --dir config/x` |
| `peer x-de7ede302653 未就绪` | 公钥/PSK/网络不通，或对端未登记 agentBot | 检查双方 `peers.json` 与 `wss/ws`，确认对端 `direction=inbound` |
| 飞书群收到远端 question | 共享实例且未注册 owner | 确认 `X_PEER_ENABLED=1` 且 `startXPeer` 成功 |
