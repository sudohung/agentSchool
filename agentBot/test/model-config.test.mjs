import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { buildV2Catalog, validateModelPresets } from '../src/admin/admin-server.js';
import { OpencodeAgent } from '../src/agent/opencode-agent.js';

const PROVIDERS = [
  { id: 'fuyao', models: [{ id: 'fuyao-coding-high' }, { id: 'fuyao-coding-max' }, { id: 'fuyao-coding' }] },
  { id: 'qianwen-token-plan-personal', models: [{ id: 'qwen4-max-preview' }, { id: 'glm-5.3' }] },
];

test('buildV2Catalog: 取具体模型 id，而不是基础 modelID（避免选到不可用模型）', () => {
  const providerData = { data: [{ id: 'fuyao', name: 'Fuyao' }] };
  const modelData = {
    data: [
      { id: 'fuyao-coding-high', modelID: 'fuyao-coding', providerID: 'fuyao', name: 'Fuyao Coding (high)' },
      { id: 'fuyao-coding-max', modelID: 'fuyao-coding', providerID: 'fuyao', name: 'Fuyao Coding (max)' },
      { modelID: 'legacy-only', providerID: 'fuyao', name: 'Legacy' },
      { id: 'disabled-one', modelID: 'x', providerID: 'fuyao', enabled: false },
    ],
  };
  const catalog = buildV2Catalog(providerData, modelData);
  assert.equal(catalog.length, 1);
  assert.deepEqual(
    catalog[0].models.map((m) => m.id),
    ['fuyao-coding-high', 'fuyao-coding-max', 'legacy-only']
  );
});

test('buildV2Catalog: 无模型或无 provider 时返回空数组', () => {
  assert.deepEqual(buildV2Catalog({ data: [{ id: 'p1' }] }, { data: [] }), []);
  assert.deepEqual(buildV2Catalog({ data: [] }, { data: [{ id: 'm', providerID: 'p1' }] }), []);
});

test('validateModelPresets: 合法配置不报错', () => {
  const errors = validateModelPresets(
    [
      { key: 'main', provider: 'fuyao', model: 'fuyao-coding-high' },
      { key: 'q4max', provider: 'qianwen-token-plan-personal', model: 'qwen4-max-preview' },
    ],
    'main',
    PROVIDERS
  );
  assert.deepEqual(errors, []);
});

test('validateModelPresets: provider 不存在时报错并给出可用 provider', () => {
  const errors = validateModelPresets(
    [{ key: 'main', provider: 'qwenplatform', model: 'qwen4-max' }],
    'main',
    PROVIDERS
  );
  assert.equal(errors.length, 1);
  assert.match(errors[0], /provider "qwenplatform" 不存在/);
  assert.match(errors[0], /fuyao/);
});

test('validateModelPresets: 模型不存在时报错并给出该 provider 可用模型', () => {
  const errors = validateModelPresets(
    [{ key: 'main', provider: 'fuyao', model: 'fuyao-coding-not-exist' }],
    'main',
    PROVIDERS
  );
  assert.equal(errors.length, 1);
  assert.match(errors[0], /模型 "fuyao\/fuyao-coding-not-exist" 不存在/);
  assert.match(errors[0], /fuyao-coding-high/);
});

test('validateModelPresets: 缺字段/key 重复/defaultKey 非法都能被发现', () => {
  const errors = validateModelPresets(
    [
      { key: 'a', provider: 'fuyao', model: '' },
      { key: 'b', provider: 'fuyao', model: 'fuyao-coding-high' },
      { key: 'b', provider: 'fuyao', model: 'fuyao-coding-max' },
    ],
    'nope',
    PROVIDERS
  );
  assert.ok(errors.some((e) => /缺少 key\/provider\/model/.test(e)));
  assert.ok(errors.some((e) => /key 重复: b/.test(e)));
  assert.ok(errors.some((e) => /defaultKey "nope"/.test(e)));
});

/** 起一个假的 opencode v2 服务，记录收到的请求 */
async function startFakeV2({ sessionModel, version = '2.2.7' }) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      calls.push({ method: req.method, path: url.pathname, body });
      const send = (code, payload) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(payload === undefined ? '' : JSON.stringify(payload));
      };
      if (url.pathname === '/api/info') return send(200, { version, pid: 1 });
      if (req.method === 'GET' && /^\/api\/session\/[^/]+$/.test(url.pathname)) {
        return send(200, { data: { id: 'ses_fake', model: sessionModel } });
      }
      if (req.method === 'POST' && /^\/api\/session\/[^/]+\/model$/.test(url.pathname)) return send(204);
      if (req.method === 'POST' && /^\/api\/session\/[^/]+\/prompt$/.test(url.pathname)) return send(200, { data: {} });
      if (req.method === 'GET' && /^\/api\/session\/[^/]+\/message$/.test(url.pathname)) {
        const now = Date.now();
        return send(200, {
          data: [
            { type: 'assistant', finish: 'stop', time: { created: now, completed: now }, content: [{ type: 'text', text: 'ok' }] },
            { type: 'idle', time: { created: now } },
          ],
        });
      }
      return send(200, {});
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { baseUrl: `http://127.0.0.1:${port}`, calls, close: () => new Promise((r) => server.close(r)) };
}

test('ensureSessionModel: 会话模型与配置不一致时下发 POST /model 对齐', async () => {
  const fake = await startFakeV2({ sessionModel: { providerID: 'qwenplatform', id: 'qwen4-max-preview' } });
  try {
    const agent = new OpencodeAgent(null, { provider: 'fuyao', model: 'fuyao-coding-high' }, fake.baseUrl, { password: 'x' });
    const result = await agent.ensureSessionModel('ses_fake');
    assert.equal(result.changed, true);
    assert.equal(result.from, 'qwenplatform/qwen4-max-preview');
    assert.equal(result.to, 'fuyao/fuyao-coding-high');
    const patch = fake.calls.find((c) => c.method === 'POST' && c.path.endsWith('/model'));
    assert.ok(patch, '应当发出 POST /api/session/:id/model');
    assert.deepEqual(patch.body, { model: { providerID: 'fuyao', id: 'fuyao-coding-high' } });
  } finally {
    await fake.close();
  }
});

test('ensureSessionModel: 会话模型已一致时不发 POST /model', async () => {
  const fake = await startFakeV2({ sessionModel: { providerID: 'fuyao', id: 'fuyao-coding-high' } });
  try {
    const agent = new OpencodeAgent(null, { provider: 'fuyao', model: 'fuyao-coding-high' }, fake.baseUrl, { password: 'x' });
    const result = await agent.ensureSessionModel('ses_fake');
    assert.equal(result.changed, false);
    assert.equal(fake.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/model')).length, 0);
  } finally {
    await fake.close();
  }
});

test('sendMessage: v2 发送前先对齐会话模型，再提交 prompt', async () => {
  const fake = await startFakeV2({ sessionModel: { providerID: 'qwenplatform', id: 'qwen4-max-preview' } });
  try {
    const agent = new OpencodeAgent(null, { provider: 'fuyao', model: 'fuyao-coding-high' }, fake.baseUrl, { password: 'x' });
    const out = await agent.sendMessage('ses_fake', 'hi');
    assert.equal(out.data.info.content, 'ok');
    const order = fake.calls
      .filter((c) => (c.method === 'POST' && c.path.endsWith('/model')) || (c.method === 'POST' && c.path.endsWith('/prompt')))
      .map((c) => (c.path.endsWith('/model') ? 'SET_MODEL' : 'PROMPT'));
    assert.deepEqual(order, ['SET_MODEL', 'PROMPT'], '必须先对齐模型，再 prompt');
  } finally {
    await fake.close();
  }
});

test('ensureSessionModel: 实例不可达时降级（不抛错，changed=false）', async () => {
  const agent = new OpencodeAgent(null, { provider: 'fuyao', model: 'fuyao-coding-high' }, 'http://127.0.0.1:1', {
    password: 'x',
    version: 'v2',
  });
  const result = await agent.ensureSessionModel('ses_fake');
  assert.equal(result.changed, false);
});
