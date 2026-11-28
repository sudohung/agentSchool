import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { FileLogSink } from '../src/logging/fileLogger';

const cleanups: (() => void)[] = [];
afterAll(() => {
  for (const cleanup of cleanups.reverse()) cleanup();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'x-log-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('file logger', () => {
  it('buffers writes, flushes in the worker and rolls files by size', async () => {
    const dir = tempDir();
    const sink = new FileLogSink({
      dir,
      maxFileBytes: 160,
      maxBufferBytes: 128,
      flushEveryTicks: 1,
      tickMs: 10,
      retentionMs: 60 * 60 * 1000,
    });
    for (let i = 0; i < 12; i += 1) {
      sink.write(`{"level":"info","msg":"line-${i}"}`);
    }
    await sink.close();
    const files = readdirSync(dir).filter((name) => name.startsWith('log-') && name.endsWith('.log'));
    expect(files.length).toBeGreaterThan(1);
    const lines = files.flatMap((file) => readFileSync(join(dir, file), 'utf8').trim().split('\n').filter(Boolean));
    expect(lines).toHaveLength(12);
    expect(lines[0]).toContain('line-0');
    expect(lines[11]).toContain('line-11');
  });

  it('never writes a single line past the configured file-size limit', async () => {
    const dir = tempDir();
    const sink = new FileLogSink({
      dir,
      maxFileBytes: 80,
      maxBufferBytes: 1024,
      flushEveryTicks: 1,
      tickMs: 10,
      retentionMs: 60 * 60 * 1000,
    });
    sink.write('x'.repeat(500));
    await sink.close();
    const files = readdirSync(dir).filter((name) => name.startsWith('log-') && name.endsWith('.log'));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(readFileSync(join(dir, file)).length).toBeLessThanOrEqual(80);
    }
  });

  it('removes log files older than the retention window', async () => {
    const dir = tempDir();
    const oldFile = join(dir, 'log-old.log');
    writeFileSync(oldFile, 'old\n');
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    utimesSync(oldFile, old, old);
    const sink = new FileLogSink({
      dir,
      flushEveryTicks: 1,
      tickMs: 10,
      retentionMs: 60 * 1000,
    });
    await sleep(250);
    await sink.close();
    expect(readdirSync(dir)).not.toContain('log-old.log');
  });
});
