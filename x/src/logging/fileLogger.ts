import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { createLogger, type Logger, type LoggerOptions } from '../logger';
import { LOG_WORKER_SOURCE } from './workerSource';

export interface FileLogSinkOptions {
  dir: string;
  maxFileBytes?: number;
  maxBufferBytes?: number;
  flushEveryTicks?: number;
  tickMs?: number;
  retentionMs?: number;
}

export interface FileLoggerOptions extends FileLogSinkOptions, Pick<LoggerOptions, 'level' | 'pretty'> {
  teeStdout?: boolean;
}

/** Fast main-thread facade. All file writes happen in the log worker. */
export class FileLogSink {
  private readonly worker: Worker;
  private closed = false;
  private readonly logDir: string;

  constructor(options: FileLogSinkOptions) {
    this.logDir = options.dir;
    mkdirSync(this.logDir, { recursive: true });
    this.worker = new Worker(LOG_WORKER_SOURCE, {
      eval: true,
      workerData: {
        dir: this.logDir,
        maxFileBytes: options.maxFileBytes ?? 1024 * 1024,
        maxBufferBytes: options.maxBufferBytes ?? 64 * 1024,
        flushEveryTicks: options.flushEveryTicks ?? 5,
        tickMs: options.tickMs ?? 1000,
        retentionMs: options.retentionMs ?? 24 * 60 * 60 * 1000,
      },
    });
    this.worker.on('error', (error) => {
      process.stderr.write(`log worker error: ${error.message}\n`);
    });
    this.worker.on('message', (message) => {
      if (message && message.type === 'error') {
        process.stderr.write(`log worker write error: ${message.error}\n`);
      }
    });
    this.worker.unref();
  }

  write(line: string): void {
    if (this.closed) return;
    const text = `${line}\n`;
    try {
      this.worker.postMessage({ type: 'log', line: text, bytes: Buffer.byteLength(text) });
    } catch {
      // worker is shutting down; avoid taking down the application logger
    }
  }

  flush(): void {
    if (this.closed) return;
    try {
      this.worker.postMessage({ type: 'flush' });
    } catch {
      // ignore
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2000);
      timer.unref?.();
      this.worker.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        this.worker.postMessage({ type: 'shutdown' });
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }
}

/** Create a logger whose sink is the asynchronous rotating file worker. */
export function createFileLogger(options: FileLoggerOptions): { logger: Logger; close: () => Promise<void> } {
  const sink = new FileLogSink(options);
  const logger = createLogger({
    level: options.level,
    pretty: options.pretty,
    sink: (line) => {
      if (options.teeStdout !== false) process.stdout.write(`${line}\n`);
      sink.write(line);
    },
  });
  return { logger, close: () => sink.close() };
}

export function defaultLogDir(dataDir: string): string {
  return join(dataDir, 'logs');
}
