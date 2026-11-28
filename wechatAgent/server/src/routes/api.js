/**
 * API 路由定义
 *
 * 约定：
 *  - 除 /api/health、/api/auth/login、/files/:name 外，全部要求 Bearer token
 *  - 所有以 /api/sessions/{id} 开头的接口都会校验会话归属，防止越权访问他人会话
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { Router } from '../http/router.js';
import { readJsonBody, sendJson, sendError, sendBuffer, httpError } from '../http/respond.js';
import { ErrorCode, MessageStatus } from '../constants.js';
import { SERVER_ROOT } from '../config.js';
import { saveImages, readUpload } from '../chat/media.js';
import { syncEngineMessages } from '../chat/engine-sync.js';
import { mergedModels, resolveSessionModel, resolveTurnModel, modelLabel } from '../chat/model-resolve.js';

/** 带图提问的请求体上限（4 张 × 5MB base64 + 文本） */
const MESSAGE_BODY_LIMIT = 32 * 1024 * 1024;

/**
 * 构造路由表
 * @param {{config:Object, auth:Object, store:Object, engines:Object, runner:Object, modelStore:Object, scheduler:Object}} deps
 */
export function buildRouter(deps) {
    const { config, auth, store, engines, runner, modelStore, scheduler } = deps;
    const router = new Router();

    // ==================== 基础 ====================

    router.get('/api/health', async ({ res }) => {
        const engineHealth = await engines.health();
        sendJson(res, 200, {
            ok: true,
            uptime: Math.round(process.uptime()),
            mode: auth.mode,
            allowDevLogin: auth.allowDevLogin,
            schedulerEnabled: scheduler.enabled,
            engines: engineHealth,
        });
    });

    router.post('/api/auth/login', async ({ req, res }) => {
        const body = await readJsonBody(req);
        const result = await auth.login(body);
        sendJson(res, 200, { ok: true, ...result });
    });

    // ==================== 启动配置（前端一次性拿全） ====================

    router.get('/api/bootstrap', async ({ req, res }) => {
        const user = requireUser(auth, req);
        sendJson(res, 200, {
            ok: true,
            user: toPublicUser(store.getUser(user.userId)),
            loginMode: auth.mode,
            allowDevLogin: auth.allowDevLogin,
            defaultEngine: engines.defaultKey,
            engines: engines.list(),
            models: mergedModels(config, modelStore),
            schedulerEnabled: scheduler.enabled,
        });
    });

    // ==================== 模型管理 ====================

    router.get('/api/models', async ({ req, res }) => {
        requireUser(auth, req);
        const catalog = await engines.catalog();
        sendJson(res, 200, {
            ok: true,
            models: mergedModels(config, modelStore),
            catalog,
        });
    });

    router.post('/api/models', async ({ req, res }) => {
        requireUser(auth, req);
        const body = await readJsonBody(req);
        const model = modelStore.add(body);
        sendJson(res, 201, { ok: true, model });
    });

    router.delete('/api/models/:key', async ({ req, res, params }) => {
        requireUser(auth, req);
        const removed = modelStore.remove(params.key);
        sendJson(res, 200, { ok: true, model: removed });
    });

    // ==================== 会话 ====================

    router.get('/api/sessions', async ({ req, res }) => {
        const user = requireUser(auth, req);
        const sessions = store.listSessions(user.userId).map((session) => ({
            ...toPublicSession(session),
            busy: runner.isBusy(session.id),
            messageCount: store.listMessages(session.id).length,
        }));
        sendJson(res, 200, { ok: true, sessions });
    });

    router.post('/api/sessions', async ({ req, res }) => {
        const user = requireUser(auth, req);
        const body = await readJsonBody(req);
        const engineKey = body.engine || engines.defaultKey;
        engines.get(engineKey); // 校验引擎存在
        const session = store.createSession({
            userId: user.userId,
            title: body.title || '新的对话',
            engine: engineKey,
            model: body.modelKey || 'default',
        });
        if (body.model?.providerID && body.model?.modelID) {
            store.updateSession(session.id, { modelRef: body.model, model: '' });
        }
        sendJson(res, 201, {
            ok: true,
            session: toPublicSession(store.getSession(session.id)),
        });
    });

    router.get('/api/sessions/:id', async ({ req, res, params }) => {
        const user = requireUser(auth, req);
        const session = requireSession(store, params.id, user.userId);
        sendJson(res, 200, {
            ok: true,
            session: { ...toPublicSession(session), busy: runner.isBusy(session.id) },
        });
    });

    router.patch('/api/sessions/:id', async ({ req, res, params }) => {
        const user = requireUser(auth, req);
        const session = requireSession(store, params.id, user.userId);
        const body = await readJsonBody(req);
        const patch = {};
        if (body.title !== undefined) {
            const title = String(body.title || '').trim();
            if (!title) throw httpError(400, ErrorCode.BAD_REQUEST, '标题不能为空');
            patch.title = title.slice(0, 60);
        }
        // 模型切换：modelKey 选条目，model 直接指定 provider/model
        if (body.model?.providerID && body.model?.modelID) {
            patch.modelRef = { providerID: body.model.providerID, modelID: body.model.modelID };
            patch.model = '';
        } else if (body.modelKey !== undefined) {
            const key = String(body.modelKey || 'default');
            const known = mergedModels(config, modelStore).some((item) => item.key === key);
            if (!known) throw httpError(400, ErrorCode.BAD_REQUEST, `未知模型条目: ${key}`);
            patch.model = key;
            patch.modelRef = null;
        }
        if (!Object.keys(patch).length) throw httpError(400, ErrorCode.BAD_REQUEST, '没有可更新的字段');
        const updated = store.updateSession(session.id, patch);
        sendJson(res, 200, { ok: true, session: toPublicSession(updated) });
    });

    router.delete('/api/sessions/:id', async ({ req, res, params }) => {
        const user = requireUser(auth, req);
        const session = requireSession(store, params.id, user.userId);
        await runner.abort(session.id);
        store.deleteSession(session.id);
        sendJson(res, 200, { ok: true });
    });

    // ==================== 消息 ====================

    router.get('/api/sessions/:id/messages', async ({ req, res, params }) => {
        const user = requireUser(auth, req);
        const session = requireSession(store, params.id, user.userId);
        // 定时任务等外部写入引擎会话的消息，在这里回灌进业务历史
        await syncEngineMessages({ session, runtime: engines.get(session.engine), store, systemPrefix: config.chat.systemPrompt });
        sendJson(res, 200, {
            ok: true,
            messages: store.listMessages(session.id).map(toPublicMessage),
            busy: runner.isBusy(session.id),
        });
    });

    /**
     * 流式发送：返回 NDJSON（chunked），小程序用 enableChunked 逐帧读取
     * 支持 images: [{name, mime, data(base64)}]，发图时自动切到视觉模型
     */
    router.post('/api/sessions/:id/messages', async ({ req, res, params }) => {
        const user = requireUser(auth, req);
        const session = requireSession(store, params.id, user.userId);
        const body = await readJsonBody(req, MESSAGE_BODY_LIMIT);
        const text = String(body.text || '').trim();
        const media = saveImages(config.dataDir, body.images);
        if (!text && !media.length) throw httpError(400, ErrorCode.BAD_REQUEST, '提问内容不能为空');
        if (text.length > 8000) throw httpError(400, ErrorCode.BAD_REQUEST, '提问内容过长（上限 8000 字）');

        const { model, switched } = await resolveTurnModel({
            config, modelStore, engines, session, hasImages: media.length > 0,
        });
        if (switched) {
            store.updateSession(session.id, { modelRef: model, model: '' });
        }
        const catalog = await engines.catalog(session.engine);
        await runner.run({
            session: store.getSession(session.id),
            text,
            model,
            media,
            modelInfo: {
                providerID: model?.providerID || '',
                modelID: model?.modelID || '',
                label: modelLabel(config, modelStore, catalog, model),
                switched,
            },
            res,
        });
    });

    router.post('/api/sessions/:id/stop', async ({ req, res, params }) => {
        const user = requireUser(auth, req);
        const session = requireSession(store, params.id, user.userId);
        const aborted = await runner.abort(session.id);
        sendJson(res, 200, { ok: true, aborted });
    });

    // ==================== 交互闭环 ====================

    router.post('/api/sessions/:id/form', async ({ req, res, params }) => {
        const user = requireUser(auth, req);
        const session = requireSession(store, params.id, user.userId);
        const body = await readJsonBody(req);
        if (!body.formId) throw httpError(400, ErrorCode.BAD_REQUEST, '缺少 formId');
        if (!session.opencodeSessionId) throw httpError(400, ErrorCode.BAD_REQUEST, '会话尚未建立引擎映射');

        const runtime = engines.get(session.engine);
        await runtime.client.replyForm(session.opencodeSessionId, body.formId, body.answers || []);
        sendJson(res, 200, { ok: true });
    });

    router.post('/api/sessions/:id/permission', async ({ req, res, params }) => {
        const user = requireUser(auth, req);
        const session = requireSession(store, params.id, user.userId);
        const body = await readJsonBody(req);
        if (!body.requestId) throw httpError(400, ErrorCode.BAD_REQUEST, '缺少 requestId');
        const decision = ['once', 'always', 'reject'].includes(body.decision) ? body.decision : 'reject';
        if (!session.opencodeSessionId) throw httpError(400, ErrorCode.BAD_REQUEST, '会话尚未建立引擎映射');

        const runtime = engines.get(session.engine);
        await runtime.client.replyPermission(session.opencodeSessionId, body.requestId, decision);
        sendJson(res, 200, { ok: true });
    });

    // ==================== 图片资源 ====================

    router.get('/files/:name', async ({ res, params }) => {
        const { buffer, mime } = readUpload(config.dataDir, params.name);
        sendBuffer(res, 200, buffer, mime);
    });

    // ==================== H5 预览页（同源提供，免 nginx） ====================

    router.get('/preview', async ({ res }) => {
        const file = join(SERVER_ROOT, '..', 'preview', 'index.html');
        sendBuffer(res, 200, readFileSync(file), 'text/html; charset=utf-8');
    });

    // ==================== 定时任务 ====================

    router.get('/api/jobs', async ({ req, res }) => {
        requireUser(auth, req);
        const jobs = await scheduler.list();
        sendJson(res, 200, { ok: true, jobs: Array.isArray(jobs) ? jobs : [] });
    });

    router.post('/api/jobs', async ({ req, res }) => {
        const user = requireUser(auth, req);
        const body = await readJsonBody(req);
        const input = pickJobInput(body);
        // 「结果回传当前对话」：绑定到业务会话对应的引擎会话
        if (body.bindSessionId) {
            const session = requireSession(store, body.bindSessionId, user.userId);
            if (!session.opencodeSessionId) {
                throw httpError(400, ErrorCode.BAD_REQUEST, '该对话还没有引擎会话，请先发一条消息');
            }
            input.sessionId = session.opencodeSessionId;
        }
        const job = await scheduler.add(input);
        sendJson(res, 201, { ok: true, job });
    });

    router.get('/api/jobs/:id', async ({ req, res, params }) => {
        requireUser(auth, req);
        const job = await scheduler.get(params.id);
        sendJson(res, 200, { ok: true, job });
    });

    router.delete('/api/jobs/:id', async ({ req, res, params }) => {
        requireUser(auth, req);
        const result = await scheduler.remove(params.id);
        sendJson(res, 200, { ok: true, ...result });
    });

    router.post('/api/jobs/:id/pause', async ({ req, res, params }) => {
        requireUser(auth, req);
        const job = await scheduler.pause(params.id);
        sendJson(res, 200, { ok: true, job });
    });

    router.post('/api/jobs/:id/resume', async ({ req, res, params }) => {
        requireUser(auth, req);
        const job = await scheduler.resume(params.id);
        sendJson(res, 200, { ok: true, job });
    });

    router.post('/api/jobs/:id/run', async ({ req, res, params }) => {
        requireUser(auth, req);
        const result = await scheduler.run(params.id);
        sendJson(res, 200, { ok: true, result });
    });

    return router;
}

/**
 * 调度器入参白名单，避免把前端任意字段透传给 MCP
 * @param {Object} body
 */
function pickJobInput(body) {
    const input = {};
    const fields = [
        'name', 'type', 'scheduleType', 'cronExpr', 'runAt', 'command', 'prompt',
        'workdir', 'model', 'timeoutMs', 'maxRetries', 'notifyOnSuccess', 'sessionId', 'instanceBaseUrl',
    ];
    for (const field of fields) {
        if (body[field] !== undefined && body[field] !== null && body[field] !== '') input[field] = body[field];
    }
    if (!input.name) throw httpError(400, ErrorCode.BAD_REQUEST, '任务名称必填');
    if (!['bash', 'ai'].includes(input.type)) throw httpError(400, ErrorCode.BAD_REQUEST, 'type 必须是 bash 或 ai');
    if (!['cron', 'once'].includes(input.scheduleType)) throw httpError(400, ErrorCode.BAD_REQUEST, 'scheduleType 必须是 cron 或 once');
    if (input.scheduleType === 'cron' && !input.cronExpr) throw httpError(400, ErrorCode.BAD_REQUEST, 'cron 任务需要 cronExpr');
    if (input.scheduleType === 'once' && !input.runAt) throw httpError(400, ErrorCode.BAD_REQUEST, '一次性任务需要 runAt');
    if (input.type === 'bash' && !input.command) throw httpError(400, ErrorCode.BAD_REQUEST, 'bash 任务需要 command');
    if (input.type === 'ai' && !input.prompt) throw httpError(400, ErrorCode.BAD_REQUEST, 'ai 任务需要 prompt');
    return input;
}

/**
 * 从请求中取登录用户，未登录抛 401
 * @param {Object} auth
 * @param {import('http').IncomingMessage} req
 */
function requireUser(auth, req) {
    const user = auth.authenticate(req);
    if (!user) throw httpError(401, ErrorCode.UNAUTHORIZED, '登录已失效，请重新登录');
    return user;
}

/**
 * 取会话并校验归属
 * @param {Object} store
 * @param {string} sessionId
 * @param {string} userId
 */
function requireSession(store, sessionId, userId) {
    const session = store.getSession(sessionId);
    if (!session) throw httpError(404, ErrorCode.NOT_FOUND, '会话不存在');
    if (session.userId !== userId) throw httpError(403, ErrorCode.FORBIDDEN, '无权访问该会话');
    return session;
}

/**
 * 用户对外结构
 * @param {Object|null} user
 */
function toPublicUser(user) {
    if (!user) return null;
    return { id: user.id, nickname: user.nickname, avatar: user.avatar };
}

/**
 * 会话对外结构
 * @param {Object} session
 */
function toPublicSession(session) {
    return {
        id: session.id,
        title: session.title,
        engine: session.engine,
        model: session.model,
        modelRef: session.modelRef || null,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
    };
}

/**
 * 消息对外结构（隐藏内部状态细节）
 * @param {Object} message
 */
function toPublicMessage(message) {
    return {
        id: message.id,
        role: message.role,
        content: message.content,
        reasoning: message.reasoning,
        images: message.images || [],
        status: message.status || MessageStatus.DONE,
        createdAt: message.createdAt,
    };
}
