/**
 * agentBot 应用入口
 * 装配流程：
 *  1. 校验配置
 *  2. 初始化飞书客户端/服务
 *  3. 初始化 Agent 注册表 + 会话管理器
 *  4. 启动 OpenCode 事件监听（后台运行）
 *  5. 启动飞书长连接网关（前台运行）
 */

import * as lark from '@larksuiteoapi/node-sdk';
// 全局 fetch 超时配置须最先执行（OpenCode 长推理任务依赖，见模块注释）
import './config/fetch-dispatcher.js';
import { join } from 'path';
import { BotConfig } from './config/bot-config.js';
import { probeInstance } from './agent/instance-probe.js';
import { ChatService } from './feishu/chat-service.js';
import { FeishuGateway } from './feishu/feishu-gateway.js';
import { AgentRegistry } from './agent/agent-registry.js';
import { SessionManager } from './agent/session-manager.js';
import { RoleRegistry } from './agent/role-registry.js';
import { InstancePool } from './agent/instance-pool.js';
import { MessageHandler } from './handlers/message-handler.js';
import { OpencodeListener } from './events/opencode-listener.js';
import { HealthMonitor } from './agent/health-monitor.js';
import { AdminServer } from './admin/admin-server.js';
import { ApiSessionManager } from './api/api-session-manager.js';
import { TaskQueue } from './api/task-queue.js';
import { CallbackStore } from './api/callback-store.js';
import { CallbackClient } from './api/callback-client.js';
import { McpServer } from './api/mcp-server.js';
import { startXPeer } from './x/host.js';

// ==================== 步骤1：配置校验 ====================
if (!BotConfig.isValid()) {
    console.error('[agentBot] 缺少必要环境变量：FEISHU_APP_ID / FEISHU_APP_SECRET');
    console.error('[agentBot] 请复制 .env.example 为 .env 并填写配置');
    process.exit(1);
}

// ==================== 步骤1.2：载入服务口令 ====================
// 来源优先级：管理页保存的 config/opencode-secret.json > 环境变量 OPENCODE_PASSWORD
const passwordSource = BotConfig.applyStoredPassword();
if (passwordSource === 'file') {
    console.log('[agentBot] 已从 config/opencode-secret.json 载入 OpenCode 服务口令');
} else if (passwordSource === 'none') {
    console.warn('[agentBot] 未配置 OpenCode 服务口令（v2 实例会鉴权失败），可在管理页「服务口令」处填写');
}

// ==================== 步骤1.5：OpenCode 实例自检 ====================
// 启动即探测一次协议，避免"配错地址/漏配口令"一直跑到第一次对话才暴露
(async () => {
    const baseUrl = BotConfig.getOpencodeBaseUrl();
    const probe = await probeInstance(baseUrl, { timeoutMs: 5000 });
    const hasPassword = Boolean(process.env.OPENCODE_PASSWORD);
    const pwState = hasPassword ? '已配置' : '未配置';
    if (probe.protocol === 'v2') {
        console.log(`[agentBot] OpenCode 实例 ${baseUrl} 协议 v2（version=${probe.version}, 身份=${probe.identity}, 口令${pwState}）`);
    } else if (probe.needsAuth) {
        console.warn(`[agentBot] OpenCode 实例 ${baseUrl} 要求认证，口令${pwState}：${probe.reason}`);
        console.warn('[agentBot] 请在 .env 中设置 OPENCODE_PASSWORD（v2 使用 HTTP Basic，用户名固定 opencode）');
    } else {
        console.warn(`[agentBot] OpenCode 实例 ${baseUrl} 判定为 v1（${probe.reason}），口令${pwState}`);
    }
})();

// ==================== 步骤2：飞书服务 ====================
const larkClient = new lark.Client({
    appId: BotConfig.appId,
    appSecret: BotConfig.appSecret,
});
const chatService = new ChatService(larkClient);

// ==================== 步骤3：Agent 层 ====================
const registry = new AgentRegistry();
const sessionManager = new SessionManager(registry);

// ==================== 步骤4：事件监听（后台） ====================
// 职能注册表 + 实例池 + Agent API 通道（供其他智能体经 MCP 调用）
const roleRegistry = new RoleRegistry();
const instancePool = new InstancePool(roleRegistry);
const apiSessions = new ApiSessionManager(roleRegistry, instancePool);
// 回调模式：sqlite 持久层 + opencode 回调执行器（任务完成后向调用方会话推送结果）
const callbackStore = new CallbackStore(join(process.cwd(), 'config', 'callback-tasks.db'));
const callbackClient = new CallbackClient();
const apiTasks = new TaskQueue(apiSessions, instancePool, roleRegistry, { callbackStore, callbackClient });
apiSessions.startSweeper();
apiTasks.startSweeper();
apiTasks.startCallbackSweeper();

// API 会话的 question/permission 事件路由（与飞书交互链路隔离）
const apiRouter = {
    hasSession: (internalSessionId) => apiSessions.hasInternalSession(internalSessionId),
    onQuestionAsked: (properties) => apiTasks.onQuestionAsked(properties),
    onPermissionAsked: (properties) => apiTasks.onPermissionAsked(properties),
};

// X peer 端点（可选）。未启用/未安装 X 时为 undefined，不影响飞书链路。
let xPeer;
try {
    xPeer = await startXPeer({ roleRegistry });
} catch (error) {
    console.error(`[agentBot] X peer 启动失败：${error.message}`);
}

// getClient 每次重连时取最新客户端，支持配置页修改服务地址后自动切换
const listener = new OpencodeListener({
    getClient: () => registry.getClient(),
    getBaseUrl: () => registry.getBaseUrl(),
    sessionManager,
    chatService,
    apiRouter,
});
if (xPeer) {
    listener.setSessionOwner((agentSessionId) => xPeer.ownsAgentSession(agentSessionId));
}
listener.start().catch((error) => {
    console.error('[agentBot] OpenCode 事件监听异常退出:', error);
    // 事件流断开不影响消息通道，仅告警
});

// 实例探活：OpenCode 重启/容器重建后自动重连事件流，失效会话在下次请求时自愈重建
const healthMonitor = new HealthMonitor({
    getBaseUrl: () => registry.getBaseUrl(),
    onChange: (event) => {
        if (event.type === 'down') {
            console.warn(`[agentBot] OpenCode 实例探活失败（连续 ${event.failures} 次），等待恢复...`);
            return;
        }
        if (event.type === 'recovered' || event.type === 'restarted') {
            const reason = event.type === 'restarted' ? '实例已重启' : '实例已恢复';
            console.log(`[agentBot] OpenCode ${reason}（${event.protocol || '未知协议'} ${event.version || ''}），重连事件流`);
            listener.reconnect();
        }
    },
});
healthMonitor.start();

// ==================== 步骤5：消息处理 + 飞书网关（前台） ====================
const interaction = listener.getInteraction();

const messageHandler = new MessageHandler({
    sessionManager,
    registry,
    chatService,
    interaction,
});

const gateway = new FeishuGateway({
    appId: BotConfig.appId,
    appSecret: BotConfig.appSecret,
    messageTtl: BotConfig.messageConfig.messageIdTtl,
    expiryTime: BotConfig.messageConfig.messageExpiryTime,
    logLevel: BotConfig.logConfig.level,
});

// 第二个回调：卡片按钮点击（card.action.trigger），用于 question 选项闭环
gateway.start(
    (chatId, text, messageContext) => messageHandler.handle(chatId, text, messageContext),
    (cardAction) => interaction.handleCardAction(cardAction),
);

// 优雅退出
process.on('SIGINT', async () => {
    console.log('[agentBot] 收到退出信号，正在关闭...');
    callbackStore.close();
    await xPeer?.stop().catch((error) => console.error(`[agentBot] X peer 关闭失败：${error.message}`));
    process.exit(0);
});

// ==================== 步骤6：配置管理页（8081） ====================
const adminServer = new AdminServer({
    registry,
    gateway,
    roleRegistry,
    instancePool,
    port: parseInt(process.env.ADMIN_PORT || '8081', 10),
});
adminServer.start();

// ==================== 步骤7：MCP Agent API 服务（8082） ====================
const mcpServer = new McpServer({
    roleRegistry,
    sessions: apiSessions,
    tasks: apiTasks,
    port: parseInt(process.env.MCP_PORT || '8082', 10),
});
mcpServer.start();
