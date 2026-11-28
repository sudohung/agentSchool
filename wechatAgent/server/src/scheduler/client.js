/**
 * 定时任务调度器客户端（MCP streamable-HTTP，零第三方依赖）
 *
 * 调度器是一个 MCP server（默认 http://oc-scheduler:8080/mcp），工具返回的
 * content[0].text 里嵌着 JSON（job_list 前面会多一行「N 个任务:」），这里统一剥壳解析。
 */

import { ErrorCode, LogPrefix } from '../constants.js';
import { httpError } from '../http/respond.js';

/** 单次 RPC 超时（job_run 的 ai 任务可能跑很久，单独放宽） */
const RPC_TIMEOUT_MS = 30000;
const RUN_TIMEOUT_MS = 300000;

export class SchedulerClient {
    /** @type {string} */
    #url;
    /** @type {boolean} */
    #enabled;
    /** @type {string} */
    #session = 'default';
    /** @type {boolean} */
    #ready = false;
    /** @type {number} */
    #seq = 0;

    /** @param {{url:string, enabled:boolean}} config */
    constructor(config) {
        this.#url = String(config?.url || '').replace(/\/+$/, '');
        this.#enabled = Boolean(config?.enabled && this.#url);
    }

    /** 是否可用（未配置时路由返回 503 提示） */
    get enabled() {
        return this.#enabled;
    }

    /**
     * 发一条 JSON-RPC 请求
     * @param {string} method
     * @param {Object} [params]
     * @param {number} [timeoutMs]
     */
    async #rpc(method, params, timeoutMs = RPC_TIMEOUT_MS) {
        let res;
        try {
            res = await fetch(this.#url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json, text/event-stream',
                    'Mcp-Session-Id': this.#session,
                },
                body: JSON.stringify({ jsonrpc: '2.0', id: ++this.#seq, method, params }),
                signal: AbortSignal.timeout(timeoutMs),
            });
        } catch (error) {
            throw httpError(502, ErrorCode.ENGINE_ERROR, `调度器不可达: ${error.message}`);
        }
        const sid = res.headers.get('mcp-session-id');
        if (sid) this.#session = sid;
        if (!res.ok) throw httpError(502, ErrorCode.ENGINE_ERROR, `调度器返回 HTTP ${res.status}`);

        const payload = await readPayload(res);
        if (payload?.error) {
            throw httpError(502, ErrorCode.ENGINE_ERROR, `调度器错误: ${payload.error.message || '未知'}`);
        }
        return payload?.result;
    }

    /** 首次调用前完成 MCP 握手 */
    async #ensureReady() {
        if (this.#ready) return;
        await this.#rpc('initialize', {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'wechat-agent', version: '1.0.0' },
        });
        // initialized 通知：服务端可能回 202，失败不影响后续调用
        await fetch(this.#url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json, text/event-stream',
                'Mcp-Session-Id': this.#session,
            },
            body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
            signal: AbortSignal.timeout(5000),
        }).catch(() => {});
        this.#ready = true;
    }

    /**
     * 调工具并把文本壳剥成 JSON
     * @param {string} name
     * @param {Object} args
     * @param {number} [timeoutMs]
     */
    async #tool(name, args, timeoutMs) {
        if (!this.#enabled) throw httpError(503, ErrorCode.ENGINE_ERROR, '未配置定时任务调度器（scheduler.url）');
        await this.#ensureReady();
        const result = await this.#rpc('tools/call', { name, arguments: args }, timeoutMs);
        const text = (result?.content || []).map((item) => item.text || '').join('\n');
        if (result?.isError) throw httpError(502, ErrorCode.ENGINE_ERROR, `调度器工具失败: ${text.slice(0, 300)}`);
        return parseToolText(text);
    }

    /** 任务列表 */
    list() {
        return this.#tool('job_list', {});
    }

    /** 新建任务 */
    add(input) {
        return this.#tool('job_add', input);
    }

    /** 任务详情 */
    get(id) {
        return this.#tool('job_get', { id });
    }

    /** 删除任务 */
    remove(id) {
        return this.#tool('job_delete', { id });
    }

    /** 暂停 */
    pause(id) {
        return this.#tool('job_pause', { id });
    }

    /** 恢复 */
    resume(id) {
        return this.#tool('job_resume', { id });
    }

    /** 立即执行一次（ai 任务耗时较长） */
    run(id) {
        return this.#tool('job_run', { id }, RUN_TIMEOUT_MS);
    }
}

/**
 * 读取响应体：兼容 application/json 与 text/event-stream 两种 MCP 传输
 * @param {Response} res
 */
async function readPayload(res) {
    const type = res.headers.get('content-type') || '';
    const text = await res.text();
    if (!type.includes('text/event-stream')) {
        try {
            return JSON.parse(text);
        } catch {
            return null;
        }
    }
    // SSE：取最后一条带 id 的 data 帧
    let last = null;
    for (const line of text.split('\n')) {
        if (!line.startsWith('data:')) continue;
        try {
            const frame = JSON.parse(line.slice(5).trim());
            if (frame && frame.id !== undefined) last = frame;
        } catch {
            // 忽略非 JSON 帧
        }
    }
    return last;
}

/**
 * 把工具文本剥成 JSON：job_list 是「N 个任务:\n[...]」，其余是纯 JSON 对象
 * @param {string} text
 */
export function parseToolText(text) {
    const trimmed = String(text || '').trim();
    const arrayAt = trimmed.indexOf('[');
    const objectAt = trimmed.indexOf('{');
    const starts = [arrayAt, objectAt].filter((index) => index >= 0);
    if (!starts.length) return { raw: trimmed };
    const start = Math.min(...starts);
    try {
        return JSON.parse(trimmed.slice(start));
    } catch {
        return { raw: trimmed };
    }
}
