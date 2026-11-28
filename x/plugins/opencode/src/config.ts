export interface XPluginOptions {
  baseUrl?: string;
  adminBaseUrl?: string;
  token?: string;
  timeoutMs?: number;
  pollMs?: number;
  defaultTags?: string[] | string;
  enabled?: boolean;
}

export interface ResolvedXOptions {
  baseUrl: string;
  adminBaseUrl: string;
  token?: string;
  timeoutMs: number;
  pollMs: number;
  defaultTags: string[];
  enabled: boolean;
}

type Env = Record<string, string | undefined>;

const DEFAULTS = {
  baseUrl: 'http://127.0.0.1:8788',
  timeoutMs: 10 * 60 * 1000,
  pollMs: 1000,
};

export function resolveOptions(raw?: XPluginOptions, env: Env = process.env): ResolvedXOptions {
  const baseUrl = (raw?.baseUrl ?? env.X_BASE_URL ?? env.X_URL ?? DEFAULTS.baseUrl).trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(baseUrl)) {
    throw new Error(`X plugin: baseUrl must start with http:// or https:// (got "${baseUrl}")`);
  }

  const adminBaseUrl = (
    raw?.adminBaseUrl ??
    env.X_ADMIN_BASE_URL ??
    env.X_ADMIN_URL ??
    deriveAdminBaseUrl(baseUrl)
  ).trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(adminBaseUrl)) {
    throw new Error(`X plugin: adminBaseUrl must start with http:// or https:// (got "${adminBaseUrl}")`);
  }
  const token = (raw?.token ?? env.X_TOKEN ?? env.X_AUTH_TOKEN)?.trim() || undefined;
  const timeoutMs = positive(raw?.timeoutMs ?? numberFrom(env.X_TIMEOUT_MS), DEFAULTS.timeoutMs, 1000);
  const pollMs = positive(raw?.pollMs ?? numberFrom(env.X_POLL_MS), DEFAULTS.pollMs, 200);
  const defaultTags = parseTags(raw?.defaultTags ?? env.X_DEFAULT_TAGS);
  const enabled = raw?.enabled === false || env.X_DISABLED === '1' ? false : true;

  return { baseUrl, adminBaseUrl, token, timeoutMs, pollMs, defaultTags, enabled };
}

function parseTags(value: string[] | string | undefined): string[] {
  if (!value) {
    return [];
  }
  const list = Array.isArray(value) ? value : value.split(',');
  return [...new Set(list.map((tag) => tag.trim()).filter(Boolean))];
}

function deriveAdminBaseUrl(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    if (url.port === '8788') url.port = '8789';
    return url.toString();
  } catch {
    return baseUrl;
  }
}

function numberFrom(value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function positive(value: number | undefined, fallback: number, min: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.max(min, Math.floor(value));
}
