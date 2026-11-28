# X Peer 链路端到端加密设计方案

> 状态：设计方案（未实现）  
> 范围：X-A ↔ X-B 的 `/peer` WebSocket 业务消息  
> 目标：使用对端公钥完成密钥交换，使用本机私钥解密链路密钥；业务消息使用 AES-GCM 加密。

## 1. 背景与现状

当前 X 间握手使用：

- RSA-OAEP 包裹 AES-GCM 会话密钥
- 公钥指纹固定、nonce 一次性校验
- 握手完成后派生 `linkId/epoch`

但握手完成后，`prompt`、`chunk`、`chunk.batch`、`done` 等业务消息仍以普通 JSON/MessagePack 帧传输，只有 WSS 提供的 TLS 传输加密，没有应用层端到端加密。

如果 TLS 在反向代理终止，代理之后的链路仍能看到业务明文；因此需要增加 X-X 应用层加密。

## 2. 目标与非目标

### 目标

- 公钥加密只用于安全地传递链路密钥，接收端用本机私钥解出。
- 业务帧使用链路级 AES-256-GCM，带完整性校验。
- 不同 Peer、不同方向、不同 epoch 使用不同密钥。
- 重连后换新密钥，旧 epoch 消息不可解密。
- 兼容现有 Peer：支持灰度、降级和强制模式。
- 不改变 Web `/ws`、HTTP API 和 Agent 路由语义。

### 非目标

- 不把每条 `chunk` 单独做 RSA 加密。
- 不替代握手和公钥指纹校验。
- 不解决已被攻陷主机、恶意进程或私钥泄露。
- 不提供跨多跳的端到端密钥协商；当前联邦仍为 1 跳。

## 3. 方案结论

采用**混合加密**：

```text
RSA-OAEP(对方公钥, 随机链路密钥)
AES-256-GCM(链路密钥, 完整业务帧)
```

不直接 RSA 加密业务数据，原因是 RSA 可加密长度有限，且逐条 RSA 无法支撑流式 chunk。

## 4. 握手与密钥交换

握手消息本身沿用现有 challenge/auth 机制，只扩展握手载荷中的密钥材料。

```mermaid
sequenceDiagram
    participant A as X-A
    participant B as X-B
    A->>B: hello(protocols, features=["e2e"])
    B->>A: challenge(nonceA, features=["e2e"])
    Note over A: 生成 nonceB、keyA
    A->>B: auth RSA-OAEP(B公钥, {nonceA, nonceB, keyA, pubKeyA})
    Note over B: B私钥解封<br/>校验 nonceA 和公钥指纹
    Note over B: 生成 keyB<br/>派生 A->B / B->A 密钥
    B->>A: auth_ok RSA-OAEP(A公钥, {nonceA, nonceB, keyB})
    Note over A: A私钥解封<br/>派生双向密钥
    Note over A,B: ACTIVE + e2e 加密开始
```

### 4.1 链路密钥

```text
linkId = SHA256(nonceA | nonceB)
txKey(A->B) = HKDF-SHA256(keyA, keyB, linkId, "a-to-b")
txKey(B->A) = HKDF-SHA256(keyB, keyA, linkId, "b-to-a")
```

- A 和 B 都持有 `keyA/keyB`，但每个方向使用不同的 HKDF info。
- 每个 Peer 链路独立；不同链路之间不共享密钥。
- 重连时重新生成 `nonceA/nonceB/keyA/keyB`，旧密钥随旧 epoch 失效。
- 密钥只存在内存；进程退出后不保留。
- 密钥材料不写日志、不写入 SQLite。

## 5. 加密帧设计

握手帧保持普通 envelope；链路进入 `ACTIVE` 且双方协商 `e2e` 后，所有业务帧统一加密。

### 5.1 外框格式

```text
magic     3 bytes   "XE1"
version   1 byte    1
epoch     length + utf8
seq       8 bytes   本方向单调递增
iv        12 bytes  随机 nonce
payload   ciphertext + GCM tag
```

### 5.2 AAD

AES-GCM 的 AAD 包含：

```text
magic | version | epoch | seq
```

发送端和接收端必须使用相同的 AAD。这样 epoch 或 seq 被篡改时，认证标签校验失败。

### 5.3 加密对象

加密的是**完整业务帧**，不是只加密 payload：

- JSON envelope：`peer.describe`、`capability.update`、`session.open`、`prompt`、`done`、`error`
- 二进制 frame：`chunk.batch`、`chunk_ack`
- 其他控制消息

这样 `sessionId`、`agentId`、`peerId` 等元数据也不会在链路上明文暴露。

### 5.4 发送流程

```text
业务帧
→ 现有 JSON/MessagePack/compact 编码
→ secure frame 外层编码
→ AES-256-GCM 加密
→ WebSocket.send(binary)
```

### 5.5 接收流程

```text
WebSocket 消息
→ 识别 XE1 magic
→ 校验 epoch 和 seq
→ 本链路 rxKey 解密
→ 取出原始 JSON/MessagePack 帧
→ 复用现有 parseEnvelope / decodeFrame
→ 进入 PeerLink 业务处理
```

## 6. 能力协商与配置

在 `hello/challenge` 的 features 中增加：

```text
e2e
```

配置建议：

```json
{
  "security": {
    "peerEncryption": "preferred"
  }
}
```

| 模式 | 行为 |
|---|---|
| `off` | 不启用，保持现有行为 |
| `preferred` | 双方支持 `e2e` 则加密，否则明文并记录降级 |
| `required` | 对方不支持则拒绝链路，不允许明文业务帧 |

建议灰度顺序：

1. 默认 `off`，先完成实现和测试；
2. 新版本默认 `preferred`，观察双方兼容性；
3. 需要严格安全时配置 `required`；
4. 不支持 `e2e` 的旧 Peer 在 `required` 模式下明确拒绝。

## 7. 安全属性与边界

### 能防护

- 网络链路窃听；
- TLS 终止代理看到业务明文；
- 帧内容或元数据篡改；
- 跨 epoch 重放（配合 seq/去重）；
- 中间人替换公钥（依赖现有公钥指纹固定和握手）。

### 不能防护

- 本机已被攻陷；
- 私钥或内存中的链路密钥被读取；
- 恶意对端在合法链路内发送伪造业务内容；
- 多跳链路；当前仍是 1 跳。

### 认证说明

“用对方公钥加密”本身只保证只有对方能解密，不证明发送方身份。发送方认证仍依赖：

- 现有挑战应答握手；
- 双方配置的公钥指纹；
- 握手阶段派生的链路密钥；
- 链路 epoch 和去重。

## 8. 防重放与错误处理

- `seq` 每方向单调递增；接收端拒绝重复或倒退的帧。
- 继续保留 envelope `id` 去重和 `sessionId/turnId/seq` 业务去重。
- AES-GCM 校验失败：丢弃、计数、记录 peer/epoch，不输出明文。
- epoch 不匹配：丢弃，不尝试用当前密钥解密。
- 明文帧出现在 `required` 模式：拒绝并告警。
- 解密失败不触发重连风暴；连续失败达到阈值后关闭链路。

## 9. 性能设计

- RSA 只在握手阶段执行，不进入 chunk 热路径。
- `chunk.batch` 沿用 100ms/64KB 聚合后再加密，减少帧数。
- 加密后的二进制帧通常不可压缩，可对加密帧关闭 `perMessageDeflate`，避免无效压缩。
- 监控指标：加密帧数、解密失败数、明文拒绝数、平均加密耗时、重连次数。

## 10. 改造模块

| 连接层模块 | 改造 |
|---|---|
| `src/connection/crypto.ts` | 增加链路密钥派生、AES-GCM 帧加解密 |
| `src/connection/handshake.ts` | 握手交换 keyA/keyB，导出双向链路密钥 |
| `src/connection/peerLink.ts` | ACTIVE 后加密发送、接收前解密、seq/epoch 校验 |
| `src/protocol/frames.ts` | 增加 XE1 secure frame 编解码 |

| 配置与验证 | 改造 |
|---|---|
| `src/core/node.ts`、`config.ts` | features 增加 `e2e`；增加 `security.peerEncryption` |
| `PeerManager` | 协商结果、告警、管理端状态展示 |
| 测试 | 握手、篡改、重放、batch、重连、旧 Peer 降级 |

## 11. 测试与验收

必须覆盖：

1. A 用 B 公钥封装，B 用私钥解出，双方派生的双向密钥一致。
2. AES-GCM 加密后能还原 JSON envelope 和 `chunk.batch`。
3. 修改 ciphertext、epoch、seq 或 AAD，解密必须失败。
4. 重复帧、旧 epoch 帧必须被拒绝。
5. 重连后使用新密钥，旧密钥不能解密新帧。
6. `off/preferred/required` 三种模式行为正确。
7. 旧 Peer 在 `preferred` 下降级，在 `required` 下被拒绝。
8. 加密后 `chunk/tool/question/permission/done/error` 全链路可用。
9. 管理端能看到当前链路是否加密、使用的版本和解密错误计数。

## 12. 关键决策

| 决策 | 结论 |
|---|---|
| 是否逐条 RSA 加密 | 否，RSA 只包裹链路密钥 |
| 业务加密算法 | AES-256-GCM |
| 加密范围 | 完整业务帧 |
| 双向密钥 | 独立 tx/rx key |
| 兼容策略 | 特性协商 + off/preferred/required |
| 密钥生命周期 | 每次建链重新生成，不落盘 |
| Web `/ws` | 不在本次范围，仍依赖 WSS |
