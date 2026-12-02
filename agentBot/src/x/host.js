/**
 * agentBot 内嵌 X Core（peer 端点）。
 *
 * 仅当 X_PEER_ENABLED=1 时启用；X 的配置在 config/x/ 下：
 *   x.json / profiles.json / peers.json / keys/identity.json / data/
 *
 * 运行前需要：
 *   1. 在 x/ 项目执行 npm run build，并把 dist 以 x-agent-net 包提供给 agentBot；
 *   2. 生成身份密钥（x keygen --dir config/x）；
 *   3. 在 agentBot 的 config/x/peers.json 登记对端 X 节点公钥。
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

    // 启动前把 DB 里上次未完成的绑定标记为 stale/failed（X Core 也会在 start 时做一次）。
    node.start();
    const server = lib.startPeerServer({
        host: config.host,
        port: config.port,
        peers: node.peers,
        logger,
    });
    try {
        await server.ready;
    } catch (error) {
        server.close();
        await node.stop().catch(() => undefined);
        lib.closeDatabase(db);
        throw error;
    }
    logger.info(`peer 已启动：${config.host}:${server.port}，nodeId=${config.nodeId}`);

    return {
        node,
        server,
        ownsAgentSession: (agentSessionId) => node.sessions.ownsAgentSession(agentSessionId),
        async stop() {
            server.close();
            await node.stop();
            lib.closeDatabase(db);
        },
    };
}
