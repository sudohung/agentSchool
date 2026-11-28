import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { XAgentManifest, parseManifest } from '../src/superagent/manifest';
import type { AgentProfileConfig } from '../src/config/config';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const profiles: AgentProfileConfig[] = [
  { id: 'oc-1', instanceId: 'oc-1', baseUrl: 'http://a', tags: ['java'], maxConcurrency: 2, enabled: true },
  { id: 'x-router', instanceId: 'oc-1', baseUrl: 'http://a', tags: ['internal'], maxConcurrency: 1, enabled: true, internal: true },
];

const sample = `---
description: Java backend node
tags: [java, logs]
xagent:
  id: x-a
  name: East node
  summary: Java and logs specialist
  version: 3
  domains:
    - id: java
      description: Java issues
      examples: ["500 error"]
  when_to_use:
    - Java errors
  not_for:
    - frontend design
  limits:
    max_concurrent_sessions: 4
share: summary
---

# body
this must not be sent
`;

describe('xagent manifest', () => {
  it('parses frontmatter into a summary descriptor without body', () => {
    const descriptor = parseManifest(sample, 'x-a', profiles);
    expect(descriptor).toMatchObject({
      id: 'x-a',
      name: 'East node',
      summary: 'Java and logs specialist',
      version: '3',
      share: 'summary',
    });
    expect(descriptor.tags).toEqual(['java', 'logs']);
    expect(descriptor.domains[0]).toMatchObject({ id: 'java', description: 'Java issues' });
    expect(JSON.stringify(descriptor)).not.toContain('this must not be sent');
    expect(descriptor.hash).toBeTruthy();
  });

  it('falls back to profile tags when the file is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'x-manifest-'));
    dirs.push(dir);
    const manifest = new XAgentManifest({ filePath: join(dir, 'missing.md'), nodeId: 'x-a', profiles });
    const result = manifest.reload();
    expect(result.source).toBe('fallback');
    expect(result.descriptor.tags).toEqual(['java']);
    expect(result.descriptor.tags).not.toContain('internal');
  });

  it('keeps the previous descriptor when an updated file is invalid', () => {
    const dir = mkdtempSync(join(tmpdir(), 'x-manifest-'));
    dirs.push(dir);
    const file = join(dir, 'xagent.md');
    writeFileSync(file, sample);
    const manifest = new XAgentManifest({ filePath: file, nodeId: 'x-a', profiles });
    const first = manifest.reload();
    expect(first.source).toBe('file');
    writeFileSync(file, '---\nxagent: [invalid]\n---\n');
    const second = manifest.reload();
    expect(second.source).toBe('cached');
    expect(second.error).toBeTruthy();
    expect(second.descriptor.hash).toBe(first.descriptor.hash);
  });

  it('increments the descriptor hash when the file changes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'x-manifest-'));
    dirs.push(dir);
    const file = join(dir, 'xagent.md');
    writeFileSync(file, sample);
    const manifest = new XAgentManifest({ filePath: file, nodeId: 'x-a', profiles });
    const first = manifest.reload().descriptor;
    writeFileSync(file, sample.replace('Java and logs specialist', 'Java, logs and CI specialist'));
    const second = manifest.reload();
    expect(second.changed).toBe(true);
    expect(second.descriptor.hash).not.toBe(first.hash);
  });
});
