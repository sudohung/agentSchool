import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { silentLogger, type Logger } from '../logger';
import type { GoalToolEvidence } from './goalTypes';

/**
 * 工具证据对账。
 *
 * 会话事件流是主证据来源，但会漏：进程重启、事件被截断（MAX_EVIDENCE_EVENTS）、
 * 订阅晚于事件。opencode 自己会把每次工具调用写进 `part` 表，因此轮次结束后
 * 再用 `session_id + 时间窗` 补一次，就能把「没调用」和「没采到」区分开。
 */

/** opencode 本地数据目录下的库文件，可用 X_OPENCODE_DB 覆盖。 */
export function defaultOpencodeDbPath(): string {
  const fromEnv = process.env.X_OPENCODE_DB?.trim();
  if (fromEnv) return fromEnv;
  return join(homedir(), '.local/share/opencode', 'opencode.db');
}

export interface ReconcileToolEvidenceInput {
  /** opencode 库路径；缺省用 defaultOpencodeDbPath()。 */
  dbPath?: string;
  /** worker 会话 id（opencode 的 session.id）。 */
  sessionId: string;
  /** 轮次开始时间（毫秒时间戳）。 */
  sinceMs: number;
  /** 轮次结束时间（毫秒时间戳）。 */
  untilMs: number;
  /** 单次最多读取的调用条数。 */
  limit?: number;
  logger?: Logger;
}

export interface ReconcileToolEvidenceResult {
  /**
   * 数据源是否可用：
   * - true：查询成功，`events` 即为该轮真实调用记录（可能为空 = 确实没调）；
   * - false：库缺失 / 会话不在本地（远端执行）/ 查询异常，无法判断。
   */
  available: boolean;
  events: GoalToolEvidence[];
  reason?: string;
}

const DEFAULT_LIMIT = 200;
const INPUT_MAX_CHARS = 4000;
const OUTPUT_MAX_CHARS = 2000;

const QUERY_SESSION = 'SELECT 1 AS ok FROM session WHERE id = ? LIMIT 1';
const QUERY_TOOL_PARTS = `
  SELECT id, data
  FROM part
  WHERE session_id = ?
    AND time_created >= ?
    AND time_created <= ?
    AND json_extract(data, '$.type') = 'tool'
  ORDER BY time_created ASC, id ASC
  LIMIT ?
`;

interface PartRow {
  id?: unknown;
  data?: unknown;
}

interface SqliteStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  close(): void;
}

interface SqliteModule {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => SqliteDatabase;
}

/**
 * 通过 `process.getBuiltinModule` 拿内置模块。
 *
 * 不用静态 `import 'node:sqlite'`：部分打包器/测试运行器会把它当作普通依赖去解析而失败；
 * 该模块缺失时直接降级，不影响主流程。
 */
function loadSqlite(): SqliteModule | undefined {
  const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  if (typeof getBuiltin !== 'function') return undefined;
  try {
    return getBuiltin.call(process, 'node:sqlite') as SqliteModule;
  } catch {
    return undefined;
  }
}

interface ToolPartData {
  tool?: unknown;
  state?: {
    status?: unknown;
    input?: unknown;
    output?: unknown;
  };
}

/**
 * 从 opencode 库补齐本轮工具调用记录。任何异常都降级为 `available: false`，不抛错。
 */
export async function reconcileToolEvidence(
  input: ReconcileToolEvidenceInput,
): Promise<ReconcileToolEvidenceResult> {
  const log = input.logger ?? silentLogger;
  const dbPath = input.dbPath ?? defaultOpencodeDbPath();
  if (!input.sessionId) return { available: false, events: [], reason: 'missing-session-id' };
  if (!existsSync(dbPath)) return { available: false, events: [], reason: 'db-not-found' };
  const sqlite = loadSqlite();
  if (!sqlite) return { available: false, events: [], reason: 'sqlite-unavailable' };

  let db: SqliteDatabase | undefined;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const sessionRow = db.prepare(QUERY_SESSION).get(input.sessionId);
    if (!sessionRow) return { available: false, events: [], reason: 'session-not-local' };

    const limit = Math.max(1, Math.min(DEFAULT_LIMIT, input.limit ?? DEFAULT_LIMIT));
    const rows = db.prepare(QUERY_TOOL_PARTS).all(input.sessionId, input.sinceMs, input.untilMs, limit) as PartRow[];
    const events = rows
      .map((row) => toToolEvidence(row))
      .filter((event): event is GoalToolEvidence => event !== undefined);
    return { available: true, events };
  } catch (error) {
    log.warn('tool evidence reconcile failed', {
      sessionId: input.sessionId,
      dbPath,
      error: (error as Error).message,
    });
    return { available: false, events: [], reason: 'query-failed' };
  } finally {
    try {
      db?.close();
    } catch {
      // 关闭失败不影响对账结果。
    }
  }
}

function toToolEvidence(row: PartRow): GoalToolEvidence | undefined {
  if (typeof row.data !== 'string') return undefined;
  let parsed: ToolPartData;
  try {
    parsed = JSON.parse(row.data) as ToolPartData;
  } catch {
    return undefined;
  }
  const name = typeof parsed.tool === 'string' ? parsed.tool : '';
  if (!name) return undefined;
  const state = parsed.state ?? {};
  return {
    toolId: typeof row.id === 'string' ? row.id.slice(0, 200) : undefined,
    name: name.slice(0, 100),
    state: mapState(state.status),
    input: truncateValue(state.input, INPUT_MAX_CHARS),
    output: truncateValue(state.output, OUTPUT_MAX_CHARS),
  };
}

function mapState(status: unknown): GoalToolEvidence['state'] {
  if (status === 'completed') return 'done';
  if (status === 'error') return 'error';
  return 'running';
}

function truncateValue(value: unknown, maxChars: number): unknown {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    return value.length > maxChars ? `${value.slice(0, maxChars)}...` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  try {
    const text = JSON.stringify(value);
    if (text.length <= maxChars) return value;
    return `${text.slice(0, maxChars)}...`;
  } catch {
    return undefined;
  }
}
