export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

export interface LoggerOptions {
  level?: LogLevel;
  pretty?: boolean;
  sink?: (line: string) => void;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const level = options.level ?? (process.env.X_LOG_LEVEL as LogLevel) ?? 'info';
  const sink = options.sink ?? ((line: string) => process.stdout.write(line + '\n'));

  const make = (bound: Record<string, unknown>): Logger => {
    const log = (lvl: LogLevel, msg: string, fields?: Record<string, unknown>) => {
      if (LEVELS[lvl] < LEVELS[level]) {
        return;
      }
      const record = { ts: new Date().toISOString(), level: lvl, msg, ...bound, ...fields };
      sink(options.pretty ? `${record.ts} ${lvl.toUpperCase()} ${msg} ${JSON.stringify(fields ?? {})}` : JSON.stringify(record));
    };
    return {
      debug: (m, f) => log('debug', m, f),
      info: (m, f) => log('info', m, f),
      warn: (m, f) => log('warn', m, f),
      error: (m, f) => log('error', m, f),
      child: (fields) => make({ ...bound, ...fields }),
    };
  };

  return make({});
}

export function errorFields(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return { error: error.message, stack: error.stack };
  }
  return { error: String(error) };
}

export const silentLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return silentLogger;
  },
};
