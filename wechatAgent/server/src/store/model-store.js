/**
 * 自定义模型条目持久化（模型管理）
 *
 * 配置里的 models 是「内置条目」，用户在设置页新增的模型存在这里，
 * 两者合并后下发给小程序；内置条目不可删除，自定义条目可增删。
 */

import { randomUUID } from 'crypto';
import { JsonStore, dataFile } from './json-store.js';
import { ErrorCode } from '../constants.js';
import { httpError } from '../http/respond.js';

const EMPTY = { custom: [] };

export class ModelStore {
    /** @type {JsonStore} */
    #store;

    /** @param {string} dataDir */
    constructor(dataDir) {
        this.#store = new JsonStore(dataFile(dataDir, 'models.json'), EMPTY);
        this.#store.get().custom ||= [];
    }

    /** 自定义条目列表 */
    list() {
        return this.#store.get().custom;
    }

    /**
     * 新增自定义模型
     * @param {{label?:string, providerID:string, modelID:string}} input
     */
    add(input) {
        const providerID = String(input?.providerID || '').trim();
        const modelID = String(input?.modelID || '').trim();
        if (!providerID || !modelID) throw httpError(400, ErrorCode.BAD_REQUEST, 'providerID 与 modelID 必填');
        const data = this.#store.get();
        if (data.custom.some((item) => item.providerID === providerID && item.modelID === modelID)) {
            throw httpError(409, ErrorCode.CONFLICT, '该模型已存在');
        }
        const model = {
            key: `custom_${randomUUID().slice(0, 8)}`,
            label: String(input?.label || '').trim() || `${providerID}/${modelID}`,
            providerID,
            modelID,
            custom: true,
        };
        data.custom.push(model);
        this.#store.save();
        return model;
    }

    /**
     * 删除自定义模型
     * @param {string} key
     */
    remove(key) {
        const data = this.#store.get();
        const index = data.custom.findIndex((item) => item.key === key);
        if (index < 0) throw httpError(404, ErrorCode.NOT_FOUND, '模型不存在或为内置条目（不可删除）');
        const [removed] = data.custom.splice(index, 1);
        this.#store.save();
        return removed;
    }
}
