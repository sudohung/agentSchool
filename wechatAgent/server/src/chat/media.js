/**
 * 对话图片附件：落盘 + 供引擎读取 + 供小程序回显
 *
 * 小程序把图片以 base64 传上来，这里：
 *  1. 校验类型/大小后存到 data/uploads/<uuid>.<ext>（小程序用 /files/<name> 回显）
 *  2. 生成 data: URI 交给引擎（v2 prompt 的 files 字段），视觉模型才能真的「看到」图
 */

import { randomUUID } from 'crypto';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'fs';
import { join, extname } from 'path';
import { ErrorCode } from '../constants.js';
import { httpError } from '../http/respond.js';

/** 允许的图片类型 -> 扩展名 */
const MIME_EXT = Object.freeze({
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
});

/** 单张图片 base64 上限（约 5MB 原始数据） */
const MAX_BASE64_LENGTH = 7 * 1024 * 1024;
/** 单轮最多几张图 */
const MAX_IMAGES = 4;

/**
 * 上传目录
 * @param {string} dataDir
 */
export function uploadsDir(dataDir) {
    return join(dataDir, 'uploads');
}

/**
 * 保存一轮提问里的图片
 * @param {string} dataDir
 * @param {Array<{name?:string, mime?:string, data?:string}>} images
 * @returns {Array<{name:string, url:string, uri:string, mime:string}>}
 */
export function saveImages(dataDir, images) {
    const list = Array.isArray(images) ? images : [];
    if (!list.length) return [];
    if (list.length > MAX_IMAGES) throw httpError(400, ErrorCode.BAD_REQUEST, `单轮最多 ${MAX_IMAGES} 张图片`);

    const dir = uploadsDir(dataDir);
    mkdirSync(dir, { recursive: true });

    return list.map((image, index) => {
        const mime = String(image?.mime || '').toLowerCase();
        const ext = MIME_EXT[mime];
        if (!ext) throw httpError(400, ErrorCode.BAD_REQUEST, `不支持的图片类型: ${mime || '未知'}（仅 png/jpeg/gif/webp）`);
        const data = String(image?.data || '').replace(/^data:[^,]+,/, '');
        if (!data) throw httpError(400, ErrorCode.BAD_REQUEST, '图片内容为空');
        if (data.length > MAX_BASE64_LENGTH) throw httpError(400, ErrorCode.BAD_REQUEST, '图片过大（单张上限 5MB）');
        let buffer;
        try {
            buffer = Buffer.from(data, 'base64');
        } catch {
            throw httpError(400, ErrorCode.BAD_REQUEST, '图片 base64 解码失败');
        }
        if (!buffer.length) throw httpError(400, ErrorCode.BAD_REQUEST, '图片内容为空');

        const name = `${randomUUID()}${ext}`;
        writeFileSync(join(dir, name), buffer);
        return {
            name,
            url: `/files/${name}`,
            uri: `data:${mime};base64,${data}`,
            mime,
        };
    });
}

/**
 * 读取已保存的图片（/files/:name）
 * @param {string} dataDir
 * @param {string} name
 * @returns {{buffer:Buffer, mime:string}}
 */
export function readUpload(dataDir, name) {
    if (!/^[\w-]+\.(png|jpg|gif|webp)$/.test(String(name || ''))) {
        throw httpError(400, ErrorCode.BAD_REQUEST, '非法文件名');
    }
    const path = join(uploadsDir(dataDir), name);
    if (!existsSync(path)) throw httpError(404, ErrorCode.NOT_FOUND, '图片不存在');
    const ext = extname(name).toLowerCase();
    const mime = Object.keys(MIME_EXT).find((key) => MIME_EXT[key] === ext) || 'application/octet-stream';
    return { buffer: readFileSync(path), mime };
}
