/**
 * 引擎消息回灌：把「定时任务等外部写入引擎会话」的新消息同步进业务存储
 *
 * 计数对齐：session.engineSynced 记录已同步到的引擎消息条数。
 *  - 首次同步只记基线，不回填历史（历史本来就在业务库里）
 *  - 之后引擎多出来的消息（例如 ai 定时任务回传）按顺序追加
 * 每轮自己的问答结束时也会刷新基线，避免把自己的消息重复回灌。
 */

import { LogPrefix } from '../constants.js';

/**
 * @param {{session:Object, runtime:Object, store:Object, systemPrefix?:string}} deps
 * @returns {Promise<number>} 本次追加的消息条数
 */
export async function syncEngineMessages({ session, runtime, store, systemPrefix = '' }) {
    if (!session.opencodeSessionId) return 0;
    let list;
    try {
        list = await runtime.client.listMessages(session.opencodeSessionId, { limit: 200 });
    } catch {
        return 0; // 引擎暂不可达时不阻塞历史读取
    }
    const synced = session.engineSynced;
    if (synced == null || list.length < synced) {
        store.updateSession(session.id, { engineSynced: list.length });
        return 0;
    }
    if (list.length === synced) return 0;

    const added = list.slice(synced);
    // 去重：引擎里我们自己那几轮的消息业务库已有（落库与引擎落盘有时差），按 角色+正文 跳过
    const existing = new Set(
        store.listMessages(session.id).map((item) => `${item.role}\u0000${String(item.content || '').trim()}`)
    );
    let count = 0;
    for (const item of added) {
        if (!item.text) continue;
        // v2 的系统提示词前缀不属于用户正文，剥掉后再比对/入库
        let content = item.text;
        if (item.role === 'user' && systemPrefix && content.startsWith(`${systemPrefix}\n\n`)) {
            content = content.slice(systemPrefix.length + 2);
        }
        if (!content) continue;
        const key = `${item.role}\u0000${String(content).trim()}`;
        if (existing.has(key)) continue;
        existing.add(key);
        store.appendMessage(session.id, { role: item.role, content });
        count += 1;
    }
    store.updateSession(session.id, { engineSynced: list.length });
    if (count) console.log(`${LogPrefix.SYNC} ${session.id} 回灌引擎消息 ${count} 条（定时任务等外部写入）`);
    return count;
}

/**
 * 刷新基线（自己的问答结束后调用）
 * @param {{session:Object, runtime:Object, store:Object}} deps
 */
export async function markEngineSynced({ session, runtime, store }) {
    if (!session.opencodeSessionId) return;
    try {
        const list = await runtime.client.listMessages(session.opencodeSessionId, { limit: 200 });
        store.updateSession(session.id, { engineSynced: list.length });
    } catch {
        // 忽略：下次读取历史时会重新对齐
    }
}
