/**
 * agentBot 内嵌 X Core（outbound peer client）。
 *
 * 仅当 X_PEER_ENABLED=1 时启用；X 的配置在 config/x/ 下：
 *   x.json / profiles.json / peers.json / keys/identity.json / data/
 *
 * agentBot 不监听 peer 端口，只按 peers.json 中 direction=outbound 的对端
 * 主动拨号；连接建立后通过 canServe=true 允许对端调用本机 role。
 * 断线由 X Core 的 heartbeat + 指数退避重连负责。
 *
 * 运行前需要：
 *   1. 在 x/ 项目执行 npm run build，并把 dist 以 x-agent-net 包提供给 agentBot；
 *   2. 生成身份密钥（x keygen --dir config/x）；
 *   3. 在 agentBot 的 config/x/peers.json 登记对端 X 节点公钥与 url。
 *
 * 动态 import 是有意为之：未安装/未构建 X 时 agentBot 仍可只跑飞书链路。
 */

import { existsSync, mkdirSync } from 'fs';
import { join } from 'path';
import { syncProfiles } from './profile-sync.js';

const logger = {
    info: (...args) => console.log('[agentBot:x]', ...args),
    warn: (...args) => console.warn('[agentBot:x]', ...args),
    error: (...args) => console.error('[agentBot:x]', ...args),
    debug: (...args) => {
        if (process.env.X_PEER_DEBUG === '1') console.debug('[agentBot:x]', ...args);
    },
    child: () => logger,
};

export async function startXPeer({ roleRegistry, configDir } = {}) {
    if (process.env.X_PEER_ENABLED !== '1') {
        return undefined;
    }
    if (!roleRegistry) {
        logger.warn('X peer 未启动：缺少 roleRegistry');
        return undefined;
    }

    const dir = configDir || join(process.cwd(), 'config', 'x');
    const mainConfig = join(dir, 'x.json');
    if (!existsSync(mainConfig)) {
        logger.warn(`X peer 未启动：缺少 ${mainConfig}（参考 docs 中的 init 步骤）`);
        return undefined;
    }

    try {
        syncProfiles({ roleRegistry, configDir: dir });
    } catch (error) {
        logger.warn(`profiles 同步失败：${error.message}`);
    }

    let lib;
    try {
        lib = await import('x-agent-net/lib');
    } catch (error) {
        logger.warn(`X peer 未启动：无法加载 x-agent-net（${error.message}）`);
        return undefined;
    }

    const config = lib.loadConfig({ configDir: dir });
    mkdirSync(config.dataDir, { recursive: true });
    const db = lib.openDatabase(join(config.dataDir, 'x.db'));
    const store = new lib.Store(db);
    const node = lib.createXNode(config, { store, kind: 'agentbot' });

    // 不启动 peer listener；node.start() 会为 direction=outbound 的对端主动拨号，
    // 失败/断开后按 X Core 的退避策略自动重连。
    node.start();
    const outbound = (config.peers || [])
        .filter((peer) => peer.enabled && peer.direction === 'outbound')
        .map((peer) => `${peer.id}=${peer.url}`);
    logger.info(outbound.length
        ? `peer client 已启动（outbound）：${outbound.join(', ')}`
        : 'peer client 已启动，但 peers.json 中没有 direction=outbound 的对端');

    return {
        node,
        ownsAgentSession: (agentSessionId) => node.sessions.ownsAgentSession(agentSessionId),
        async stop() {
            await node.stop();
            lib.closeDatabase(db);
        },
    };
}
