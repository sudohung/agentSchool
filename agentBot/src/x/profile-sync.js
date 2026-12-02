/**
 * roles.json -> X profiles.json 同步。
 *
 * agentBot 的「职能」就是 X 的能力单位 profile：
 *   key -> id / agentId
 *   instance -> instanceId + baseUrl + workdir
 *   model "provider/model" -> provider + model
 * 生成物 profiles.json 不应手工编辑，以 roles.json 为准。
 */

import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { BotConfig } from '../config/bot-config.js';

const DEFAULT_MAX_CONCURRENCY = 4;

export function syncProfiles({ roleRegistry, configDir }) {
    const cfg = roleRegistry.getConfig();
    const roles = Array.isArray(cfg.roles) ? cfg.roles : [];
    const instances = cfg.instances || {};
    const maxConcurrency = Number(cfg.session?.maxConcurrent) || DEFAULT_MAX_CONCURRENCY;

    const profiles = roles
        .filter((role) => role?.key && role.enabled !== false)
        .map((role) => {
            const instance = role.instance ? instances[role.instance] : undefined;
            const meta = normalizeInstance(instance);
            return {
                id: role.key,
                instanceId: role.instance || 'default',
                baseUrl: meta.baseUrl || BotConfig.getOpencodeBaseUrl(),
                // X 的 provider 是「执行后端」，不是 opencode 的模型供应商。
                provider: 'opencode',
                password: meta.password || process.env.OPENCODE_PASSWORD || undefined,
                version: meta.version || undefined,
                // opencode 需要完整的 "provider/model" 字符串。
                model: normalizeModel(role.model),
                workdir: meta.directory || BotConfig.getOpencodeDirectory() || undefined,
                tags: buildTags(role),
                maxConcurrency,
                prompt: role.prompt || undefined,
                readOnly: role.readOnly === true,
                enabled: true,
            };
        });

    mkdirSync(configDir, { recursive: true });
    writeFileSync(
        join(configDir, 'profiles.json'),
        `${JSON.stringify({ profiles }, null, 2)}\n`,
        'utf8',
    );
    writeFileSync(join(configDir, 'xagent.md'), renderManifest(roles), 'utf8');
    return { count: profiles.length, path: join(configDir, 'profiles.json') };
}

function buildTags(role) {
    const tags = ['agentbot', role.key];
    if (role.readOnly === true) tags.push('readonly');
    for (const skill of role.skills || []) {
        if (typeof skill === 'string' && skill.trim()) tags.push(skill.trim());
    }
    return [...new Set(tags)];
}

function normalizeModel(spec) {
    const raw = typeof spec === 'string' ? spec.trim() : '';
    if (!raw) return undefined;
    if (raw.includes('/')) return raw;
    return `${BotConfig.opencodeProvider}/${raw}`;
}

function normalizeInstance(raw) {
    if (!raw) return { baseUrl: '', directory: '', password: '', version: '' };
    if (typeof raw === 'string') return { baseUrl: raw, directory: '', password: '', version: '' };
    return {
        baseUrl: raw.baseUrl || '',
        directory: raw.directory || '',
        password: raw.password || '',
        version: raw.version || '',
    };
}

function renderManifest(roles) {
    const lines = [
        '---',
        'xagent:',
        '  name: agentBot',
        '  summary: 飞书 Agent 机器人执行节点，按职能（role）提供排查、开发等能力',
        '  tags:',
        '    - agentbot',
        '  domains:',
    ];
    for (const role of roles) {
        if (!role?.key) continue;
        lines.push(`    - id: ${role.key}`);
        const description = `${role.name || role.key}${role.desc ? ` - ${role.desc}` : ''}`;
        lines.push(`      description: ${JSON.stringify(description)}`);
    }
    lines.push('  when_to_use:');
    lines.push('    - 需要由飞书侧 Agent 角色处理排查、分析或开发任务时');
    lines.push('  not_for:');
    lines.push('    - 需要流式工具细节或直接操作本机 opencode 实例时（应使用 local target）');
    lines.push('---', '');
    lines.push('# agentBot');
    lines.push('');
    lines.push('本节点由 agentBot 内嵌 X Core 提供 peer 能力，业务能力按职能划分。');
    return lines.join('\n');
}
