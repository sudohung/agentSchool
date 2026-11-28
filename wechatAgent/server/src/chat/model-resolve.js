/**
 * 模型解析：会话级模型选择 + 发图时自动切到视觉模型
 *
 * 优先级：session.modelRef（直接指定 provider/model）> 模型条目 key（内置 + 自定义）> 引擎默认
 */

import { ErrorCode } from '../constants.js';
import { httpError } from '../http/respond.js';

/**
 * 内置 + 自定义模型条目
 * @param {Object} config
 * @param {import('../store/model-store.js').ModelStore} modelStore
 */
export function mergedModels(config, modelStore) {
    return [...config.models, ...modelStore.list()];
}

/**
 * 会话当前模型（未指定具体模型时返回 null，交给引擎默认）
 * @param {Object} config
 * @param {import('../store/model-store.js').ModelStore} modelStore
 * @param {Object} session
 */
export function resolveSessionModel(config, modelStore, session) {
    if (session.modelRef?.providerID && session.modelRef?.modelID) {
        return { providerID: session.modelRef.providerID, modelID: session.modelRef.modelID };
    }
    const found = mergedModels(config, modelStore).find((item) => item.key === (session.model || 'default'));
    if (found?.providerID && found?.modelID) return { providerID: found.providerID, modelID: found.modelID };
    return null;
}

/**
 * 一轮提问实际使用的模型；带图片时若当前模型不支持视觉则自动切换
 * @param {{config:Object, modelStore:Object, engines:Object, session:Object, hasImages:boolean}} deps
 * @returns {Promise<{model:{providerID:string,modelID:string}|null, switched:boolean}>}
 */
export async function resolveTurnModel({ config, modelStore, engines, session, hasImages }) {
    let model = resolveSessionModel(config, modelStore, session);
    let switched = false;
    if (hasImages) {
        const catalog = await engines.catalog(session.engine);
        const isVision = (target) => Boolean(
            target && catalog.find((item) => item.providerID === target.providerID && item.modelID === target.modelID)?.vision
        );
        if (!isVision(model)) {
            const pick = catalog.find((item) => item.vision && model && item.providerID === model.providerID)
                || catalog.find((item) => item.vision);
            if (!pick) throw httpError(400, ErrorCode.BAD_REQUEST, '当前引擎没有支持图片输入的模型，无法发送图片');
            model = { providerID: pick.providerID, modelID: pick.modelID };
            switched = true;
        }
    }
    return { model, switched };
}

/**
 * 模型展示名
 * @param {Object} config
 * @param {import('../store/model-store.js').ModelStore} modelStore
 * @param {Array} catalog
 * @param {{providerID:string,modelID:string}|null} model
 */
export function modelLabel(config, modelStore, catalog, model) {
    if (!model) return '引擎默认';
    const entry = mergedModels(config, modelStore).find(
        (item) => item.providerID === model.providerID && item.modelID === model.modelID
    );
    if (entry?.label) return entry.label;
    const hit = (catalog || []).find((item) => item.providerID === model.providerID && item.modelID === model.modelID);
    return hit?.label || `${model.providerID}/${model.modelID}`;
}
