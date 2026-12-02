import type { AgentCatalogOption, AgentPathOption, AgentSnapshot, AgentSnapshotAnchor, PromptReceipt } from '../../agent/types';
import type { QuestionField } from '../../protocol/types';

export function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

export function unwrapData(value: unknown): Record<string, any> {
  if (!value || typeof value !== 'object') return {};
  const record = value as Record<string, any>;
  if (record.data && typeof record.data === 'object') return record.data;
  return record;
}

export function parseModel(model: string): Record<string, string> {
  const slash = model.indexOf('/');
  if (slash > 0) {
    return { providerID: model.slice(0, slash), id: model.slice(slash + 1) };
  }
  return { id: model };
}

export function catalogProjects(payload: unknown): { id?: string; value?: string; label?: string }[] {
  if (payload === undefined) return [];
  const data = unwrapData(payload);
  const projects = Array.isArray(data)
    ? data
    : Array.isArray(data.projects)
      ? data.projects
      : Array.isArray(payload)
        ? payload
        : [];
  return (projects as Record<string, any>[])
    .filter((project) => project && typeof project === 'object')
    .map((project) => {
      const value = stringOf(project.canonical ?? project.directory ?? project.path);
      return {
        id: stringOf(project.id),
        value,
        label: value
          ? (stringOf(project.name) ? `${String(project.name)} · ${value}` : value)
          : undefined,
      };
    });
}

export function catalogProjectPaths(payload: unknown): AgentPathOption[] {
  return catalogProjects(payload)
    .filter((project) => project.value)
    .map((project) => ({
      value: project.value!,
      label: project.label ?? project.value!,
      projectID: project.id,
    }));
}

export function dedupePaths(paths: AgentPathOption[]): AgentPathOption[] {
  const seen = new Set<string>();
  return paths.filter((item) => {
    if (seen.has(item.value)) return false;
    seen.add(item.value);
    return true;
  });
}

export function catalogModels(payload: unknown): AgentCatalogOption[] {
  if (payload === undefined) return [];
  const data = unwrapData(payload);
  const rawList = Array.isArray(data)
    ? data
    : Array.isArray(payload)
      ? payload
      : Array.isArray(data.providers)
        ? data.providers
        : Array.isArray(data.provider)
          ? data.provider
          : [];
  const flatModels = (rawList as Record<string, any>[]).filter(
    (item) =>
      item &&
      typeof item === 'object' &&
      (item.providerID ?? item.providerId) &&
      (item.modelID ?? item.modelId ?? item.id) &&
      !item.models,
  );
  if (flatModels.length > 0) {
    return dedupeCatalog(
      flatModels.map((model) => {
        const providerId = stringOf(model.providerID ?? model.providerId);
        // 优先使用 id：opencode v2 的条目形如 {id:'fuyao-coding-high', modelID:'fuyao-coding', variants:[...]}，
        // id 才是可直接调用的具体模型，modelID 只是基础模型名（用它建会话会报 Model unavailable）
        const modelId = stringOf(model.id ?? model.modelID ?? model.modelId)!;
        const modelName = stringOf(model.name ?? model.label) ?? modelId;
        return {
          value: providerId ? `${providerId}/${modelId}` : modelId,
          label: providerId ? `${providerId} / ${modelName}` : modelName,
          provider: providerId,
        };
      }),
    );
  }
  const providers = rawList;
  const out: AgentCatalogOption[] = [];
  for (const provider of providers as Record<string, any>[]) {
    if (!provider || typeof provider !== 'object') continue;
    const providerId = stringOf(provider.id ?? provider.providerID ?? provider.providerId);
    const providerName = stringOf(provider.name ?? provider.label) ?? providerId;
    const models = provider.models;
    const entries: [string | undefined, unknown][] = Array.isArray(models)
      ? models.map((model) => [undefined, model])
      : models && typeof models === 'object'
        ? Object.entries(models as Record<string, unknown>)
        : [];
    for (const [key, raw] of entries) {
      const model = (raw ?? {}) as Record<string, any>;
      const modelId = stringOf(model.id ?? model.modelID ?? model.modelId) ?? key;
      if (!modelId) continue;
      const value = providerId ? `${providerId}/${modelId}` : modelId;
      const modelName = stringOf(model.name ?? model.label) ?? modelId;
      out.push({
        value,
        label: providerName ? `${providerName} / ${modelName}` : modelName,
        provider: providerId,
      });
    }
  }
  return dedupeCatalog(out);
}

export function catalogAgents(payload: unknown): AgentCatalogOption[] {
  if (payload === undefined) return [];
  const data = unwrapData(payload);
  const list = Array.isArray(data)
    ? data
    : Array.isArray(data.agents)
      ? data.agents
      : Array.isArray(data.agent)
        ? data.agent
        : [];
  const out: AgentCatalogOption[] = [];
  for (const agent of list as Record<string, any>[]) {
    if (!agent || typeof agent !== 'object') continue;
    const value = stringOf(agent.id ?? agent.name ?? agent.label);
    if (!value) continue;
    const name = stringOf(agent.name ?? agent.label) ?? value;
    const mode = stringOf(agent.mode);
    out.push({ value, label: mode ? `${name} (${mode})` : name });
  }
  return dedupeCatalog(out);
}

export function dedupeCatalog(options: AgentCatalogOption[]): AgentCatalogOption[] {
  const seen = new Set<string>();
  return options.filter((option) => {
    if (seen.has(option.value)) return false;
    seen.add(option.value);
    return true;
  });
}

export function promptReceipt(raw: unknown): PromptReceipt {
  const data = unwrapData(raw);
  const info = data.info && typeof data.info === 'object' ? (data.info as Record<string, unknown>) : undefined;
  return {
    messageId: stringOf(data.messageID ?? data.messageId ?? data.id ?? info?.id),
    turnId: stringOf(data.turnID ?? data.turnId),
    raw,
  };
}

export interface SnapshotMessage {
  raw: Record<string, any>;
  id: string;
  role: 'user' | 'assistant' | 'idle' | 'other';
  created: number;
  order: number;
  finish?: string;
}

export function snapshotMessages(
  payload: unknown,
  roleOf: (message: Record<string, any>) => SnapshotMessage['role'],
  idOf: (message: Record<string, any>) => string | undefined,
  createdOf: (message: Record<string, any>) => number,
): SnapshotMessage[] | undefined {
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as { data?: unknown })?.data)
      ? ((payload as { data: unknown[] }).data)
      : Array.isArray((payload as { messages?: unknown })?.messages)
        ? ((payload as { messages: unknown[] }).messages)
        : undefined;
  if (!list) return undefined;
  return (list as Record<string, any>[])
    .map((raw, index) => ({
      raw,
      id: idOf(raw) ?? `legacy-message-${index}`,
      role: roleOf(raw),
      created: createdOf(raw),
      order: index,
    }))
    .sort((a, b) => a.created - b.created || a.order - b.order)
    .map((message, index) => ({ ...message, order: index }));
}

export function currentSnapshotMessages(
  messages: SnapshotMessage[],
  startedAt: number,
  anchor?: AgentSnapshotAnchor,
): SnapshotMessage[] {
  if (!anchor) {
    const recent = messages.filter((message) => message.created >= startedAt - 2000);
    const lastUser = [...recent].reverse().find((message) => message.role === 'user');
    return lastUser ? recent.filter((message) => message.order > lastUser.order) : recent;
  }
  const baseline = new Set(anchor.baselineMessageIds);
  const userIndex = anchor.userMessageId
    ? messages.findIndex((message) => message.id === anchor.userMessageId)
    : anchor.userMessageOrder;
  if (userIndex !== undefined && userIndex >= 0) {
    return messages.filter((message) => message.order > userIndex);
  }
  return messages.filter((message) => !baseline.has(message.id));
}

export function v2Finish(message: Record<string, any>): string | undefined {
  return stringOf(message.finish ?? message.info?.finish ?? message.state);
}

export function textFromParts(message: Record<string, any>, kind: 'text' | 'reasoning'): string {
  const parts = Array.isArray(message.content) ? message.content : Array.isArray(message.parts) ? message.parts : [];
  return parts
    .filter((part: any) => part?.type === kind)
    .map((part: any) => String(part.text ?? ''))
    .join('');
}

export function textFromV2Message(message: Record<string, any>): string {
  if (Array.isArray(message.content)) {
    return message.content
      .filter((part: any) => part?.type === 'text')
      .map((part: any) => String(part.text ?? ''))
      .join('');
  }
  if (Array.isArray(message.parts)) {
    return message.parts
      .filter((part: any) => part?.type === 'text')
      .map((part: any) => String(part.text ?? ''))
      .join('');
  }
  return stringOf(message.text) ?? '';
}

export function textFromV1Message(message: Record<string, any>): string {
  if (Array.isArray(message.parts)) {
    return message.parts
      .filter((part: any) => part?.type === 'text')
      .map((part: any) => String(part.text ?? ''))
      .join('');
  }
  if (Array.isArray(message.content)) {
    return message.content
      .filter((part: any) => part?.type === 'text')
      .map((part: any) => String(part.text ?? ''))
      .join('');
  }
  return stringOf(message.content ?? message.text) ?? '';
}

export function normalizeField(field: Record<string, any>): QuestionField {
  const options = Array.isArray(field.options)
    ? field.options.map((option: any) => {
        if (option && typeof option === 'object') {
          const label = String(option.label ?? option.value ?? '');
          return { label, value: String(option.value ?? label) };
        }
        return { label: String(option ?? ''), value: String(option ?? '') };
      })
    : undefined;
  return {
    key: String(field.key ?? ''),
    type: String(field.type ?? 'text'),
    title: String(field.title ?? field.label ?? field.description ?? field.key ?? '回答'),
    description: typeof field.description === 'string' ? field.description : undefined,
    required: Boolean(field.required),
    options,
  };
}

export function buildFormAnswer(
  fields: QuestionField[],
  input: { text?: string; answers?: Record<string, unknown> },
): Record<string, unknown> {
  const answer: Record<string, unknown> = {};
  for (const field of fields) {
    if (!field.key) continue;
    const raw = input.answers?.[field.key] ?? (fields.length === 1 ? input.text : undefined);
    if (raw === undefined || raw === null || raw === '') {
      if (field.required) throw new Error(`form field ${field.key} is required`);
      continue;
    }
    if (field.type === 'multiselect') {
      const values = Array.isArray(raw) ? raw : [raw];
      answer[field.key] = values.map((value) => mapOptionValue(field, value));
    } else if (field.type === 'select') {
      answer[field.key] = mapOptionValue(field, raw);
    } else if (field.type === 'number') {
      const value = Number(raw);
      if (!Number.isFinite(value)) throw new Error(`form field ${field.key} must be a number`);
      answer[field.key] = value;
    } else if (field.type === 'boolean') {
      answer[field.key] = raw === true || raw === 'true' || raw === '1' || raw === 1 || raw === 'yes';
    } else {
      answer[field.key] = raw;
    }
  }
  return answer;
}

export function mapOptionValue(field: QuestionField, raw: unknown): unknown {
  const value = String(raw);
  return field.options?.find((option) => option.label === value || option.value === value)?.value ?? value;
}

export function parseV2Snapshot(
  payload: unknown,
  startedAt: number,
  anchor?: AgentSnapshotAnchor,
): AgentSnapshot {
  const messages = snapshotMessages(
    payload,
    (message) => {
      const role = message.type ?? message.info?.role;
      if (role === 'user' || role === 'assistant' || role === 'idle') {
        return role;
      }
      return 'other';
    },
    (message) => stringOf(message.id ?? message.messageID ?? message.info?.id),
    (message) => Number(message?.time?.created ?? message?.createdAt ?? message?.info?.time?.created ?? 0),
  );
  if (!messages) return { state: 'unknown' };
  if (anchor && !anchor.userMessageId && anchor.baselineMessageIds.length === 0) {
    return {
      state: 'running',
      reason: 'missing-anchor',
      messageIds: messages.map((message) => message.id),
      anchor,
    };
  }
  const current = currentSnapshotMessages(messages, startedAt, anchor);
  const error = current.find(
    (message) =>
      (message.role === 'assistant' && v2Finish(message.raw) === 'error') ||
      (message.role === 'idle' && (message.raw.outcome === 'failed' || message.raw.finish === 'error')),
  );
  if (error) {
    return {
      state: 'error',
      error: stringOf(error.raw?.error?.message ?? error.raw?.error ?? error.raw?.message) ?? 'opencode execution failed',
      reason: 'current-turn-error',
    };
  }
  const idle = current.find((message) => message.role === 'idle');
  if (!idle) {
    return anchor
      ? { state: 'running', messageIds: messages.map((message) => message.id), anchor }
      : { state: 'running' };
  }
  const assistants = current.filter((message) => message.role === 'assistant');
  const stopped = [...assistants].reverse().find((message) => v2Finish(message.raw) === 'stop');
  const final = stopped ?? assistants[assistants.length - 1];
  if (anchor && !stopped) {
    if (assistants.length === 0) {
      return {
        state: 'idle',
        text: '',
        reason: 'idle',
        messageIds: messages.map((message) => message.id),
        anchor,
      };
    }
    return {
      state: 'running',
      reason: 'tool-step',
      messageIds: messages.map((message) => message.id),
      anchor,
    };
  }
  const text = final ? textFromParts(final.raw, 'text') : '';
  const reasoning = assistants.map((message) => textFromParts(message.raw, 'reasoning')).filter(Boolean).join('');
  const result: AgentSnapshot = {
    state: 'idle',
    text: text.trim(),
    reasoning: reasoning || undefined,
    reason: anchor && stopped ? 'idle-stop' : 'idle',
  };
  if (anchor) {
    result.finalMessageId = final?.id;
    result.messageIds = messages.map((message) => message.id);
    result.anchor = anchor;
  }
  return result;
}

export function parseV1Snapshot(
  payload: unknown,
  startedAt: number,
  anchor?: AgentSnapshotAnchor,
): AgentSnapshot {
  const messages = snapshotMessages(
    payload,
    (message) => {
      const role = message?.info?.role ?? message?.role;
      if (role === 'user' || role === 'assistant') return role;
      return 'other';
    },
    (message) => stringOf(message?.info?.id ?? message?.id ?? message?.messageID),
    (message) => Number(message?.info?.time?.created ?? message?.time?.created ?? message?.createdAt ?? 0),
  );
  if (!messages) return { state: 'unknown' };
  if (anchor && !anchor.userMessageId && anchor.baselineMessageIds.length === 0) {
    return {
      state: 'running',
      reason: 'missing-anchor',
      messageIds: messages.map((message) => message.id),
      anchor,
    };
  }
  const current = currentSnapshotMessages(messages, startedAt, anchor);
  const error = current.find((message) => message.raw?.error);
  if (error) {
    return {
      state: 'error',
      error: stringOf(error.raw.error?.message ?? error.raw.error) ?? 'opencode execution failed',
      reason: 'current-turn-error',
    };
  }
  const assistants = current.filter((message) => message.role === 'assistant');
  const completed = [...assistants].reverse().find((message) => {
    const finish = message.raw?.info?.finish ?? message.raw?.finish;
    return finish === 'stop' || Boolean(message.raw?.info?.time?.completed || message.raw?.time?.completed);
  });
  if (!completed) {
    return {
      state: assistants.length > 0 ? 'running' : 'unknown',
      ...(anchor
        ? { reason: 'missing-anchor' as const, messageIds: messages.map((message) => message.id), anchor }
        : {}),
    };
  }
  const result: AgentSnapshot = {
    state: 'idle',
    text: textFromV1Message(completed.raw).trim(),
    reason: anchor ? 'idle-stop' : 'legacy-completed',
  };
  if (anchor) {
    result.finalMessageId = completed.id;
    result.messageIds = messages.map((message) => message.id);
    result.anchor = anchor;
  }
  return result;
}
