/**
 * OpenCode 实例协议探测（统一入口）
 *
 * v2 实例：GET /api/info 返回 JSON（含 version / pid / hostname），且 /api/* 需要 HTTP Basic 认证（用户名固定 opencode）
 * v1 实例：无 /api/info（命中 SPA 兜底会返回 HTML），/api/* 不存在
 *
 * 统一封装的目的：避免 agent / admin / listener / health-monitor 各自实现一份探测逻辑，
 * 出现"有的模块认 v2、有的模块按 v1 调用"的不一致（曾导致管理页请求 /config/providers 拿到 HTML）。
 */

/** v2 认证用户名（固定值，协议约定） */
export const V2_USERNAME = 'opencode';

/** 默认探测超时（毫秒） */
export const DEFAULT_PROBE_TIMEOUT_MS = 5_000;

/**
 * 构造 HTTP Basic 认证头；未配置口令时返回空对象（兼容无鉴权的 v1 实例）
 * @param {string} [password] 口令，缺省取环境变量 OPENCODE_PASSWORD
 * @returns {Record<string, string>}
 */
export function basicAuthHeaders(password) {
    const pw = password || process.env.OPENCODE_PASSWORD || '';
    if (!pw) return {};
    return { Authorization: `Basic ${Buffer.from(`${V2_USERNAME}:${pw}`).toString('base64')}` };
}

/**
 * 探测实例协议版本
 *
 * 判定规则：
 *  - /api/info 返回 JSON 且 version 以 "2" 开头 → v2
 *  - 返回 401/403 → 该实例需要认证（needsAuth=true），调用方应提示配置 OPENCODE_PASSWORD
 *  - 其它情况（HTML/404/网络异常）→ v1（与历史行为保持一致，避免误伤真正的 v1 实例）
 *
 * @param {string} baseUrl 实例地址
 * @param {{password?:string, timeoutMs?:number}} [options]
 * @returns {Promise<{protocol:'v1'|'v2', version:string, identity:string, needsAuth:boolean, reason:string}>}
 */
export async function probeInstance(baseUrl, options = {}) {
    const base = String(baseUrl || '').replace(/\/+$/, '');
    const timeoutMs = options.timeoutMs || DEFAULT_PROBE_TIMEOUT_MS;
    const result = { protocol: 'v1', version: '', identity: '', needsAuth: false, reason: '' };

    if (!base) return { ...result, reason: '未配置服务地址' };

    try {
        const res = await fetch(`${base}/api/info`, {
            headers: basicAuthHeaders(options.password),
            signal: AbortSignal.timeout(timeoutMs),
        });

        if (res.status === 401 || res.status === 403) {
            return { ...result, needsAuth: true, reason: '实例要求认证，但未配置或配置了口令不匹配的 OPENCODE_PASSWORD' };
        }
        if (!res.ok) {
            return { ...result, reason: `探测 /api/info 返回 ${res.status}` };
        }

        const contentType = res.headers.get('content-type') || '';
        if (!contentType.includes('json')) {
            // v2 的 /api/info 必返回 JSON；拿到 HTML 说明是 v1 实例或 SPA 兜底
            return { ...result, reason: '探测 /api/info 返回非 JSON（判定为 v1 实例）' };
        }

        const info = await res.json().catch(() => null);
        const version = String(info?.version || '');
        if (version.startsWith('2')) {
            return {
                protocol: 'v2',
                version,
                identity: `${info?.hostname || ''}#${info?.pid ?? ''}`,
                needsAuth: false,
                reason: '',
            };
        }
        return { ...result, version, reason: `实例版本 ${version || '未知'} 不是 2.x（按 v1 处理）` };
    } catch (error) {
        // 网络不可达/超时：按 v1 处理，由调用方的 v1 探活继续判断
        return { ...result, reason: `探测失败：${error.message}` };
    }
}
