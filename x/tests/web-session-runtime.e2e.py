#!/usr/bin/env python3
"""Web 会话运行时并发场景回归（可选，需要 Python Playwright + Chromium）。

运行：
    python3 tests/web-session-runtime.e2e.py

覆盖：命名/范围切换/新建 Tab/单发送按钮、左侧 Canvas 图表、小屏侧栏、会话隔离、切换立即清空、
加载期间事件缓冲/drain、非当前会话事件、流式恢复、done 幂等、请求去重、
快速 A-B-A、会话删除。
"""
import asyncio
import json
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.async_api import async_playwright

REPO_ROOT = Path(__file__).resolve().parents[1]
WEB_DIR = REPO_ROOT / 'web'

MOCK = {
    'sessions': {
        's1': {'id': 's1', 'title': 'Session A', 'status': 'done', 'updatedAt': 10, 'channel': 'local'},
        's2': {'id': 's2', 'title': 'Session B', 'status': 'done', 'updatedAt': 20, 'channel': 'local'},
    },
    'messages': {
        's1': [
            {'id': 's1u', 'sessionId': 's1', 'seq': 1, 'role': 'user', 'content': 'S1-USER', 'status': 'done', 'turnId': 't1', 'createdAt': 1000},
            {'id': 's1a', 'sessionId': 's1', 'seq': 2, 'role': 'assistant', 'content': 'S1-ASSISTANT', 'status': 'done', 'turnId': 't1', 'createdAt': 1100},
        ],
        's2': [
            {'id': 's2u', 'sessionId': 's2', 'seq': 1, 'role': 'user', 'content': 'S2-USER', 'status': 'done', 'turnId': 't2', 'createdAt': 2000},
            {'id': 's2a', 'sessionId': 's2', 'seq': 2, 'role': 'assistant', 'content': 'S2-ASSISTANT', 'status': 'done', 'turnId': 't2', 'createdAt': 2100},
        ],
    },
    'delays': {'s1': 0, 's2': 0},
    'goals': {
        's1': [
            {'id': 'g-old', 'sessionId': 's1', 'goal': '旧目标：读取飞书并输出 PRD', 'status': 'exhausted',
             'round': 3, 'maxRounds': 10, 'strictness': 3, 'strictnessLabel': '标准', 'threshold': 80,
             'bestScore': 74, 'bestRound': 3, 'updatedAt': 1200,
             'lastVerdict': {'score': 53, 'passed': False, 'summary': '未通过'}},
            {'id': 'g-new', 'sessionId': 's1', 'goal': '新目标：优化编辑器', 'status': 'passed',
             'round': 2, 'maxRounds': 10, 'strictness': 3, 'strictnessLabel': '标准', 'threshold': 80,
             'bestScore': 86, 'bestRound': 2, 'updatedAt': 1300,
             'lastVerdict': {'score': 86, 'passed': True, 'summary': '通过'}},
        ],
        's2': [],
    },
}

INIT_SCRIPT = r"""
(() => {
  try { localStorage.setItem('x-token', 'test-token'); } catch (e) {}
  const mock = __MOCK__;
  window.__mock = mock;
  window.__calls = [];
  const makeDelay = (id, signal) => new Promise((resolve, reject) => {
    const wait = Number(mock.delays[id] || 0);
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; resolve(); } }, wait);
    if (!signal) return;
    const onAbort = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  const respond = (obj, status = 200) => new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json' },
  });
  window.fetch = async (url, options = {}) => {
    const raw = String(url);
    window.__calls.push(raw);
    if (raw.includes('/api/auth/session')) {
      return respond({ ok: true, expiresAt: Date.now() + 3600000 });
    }
    if (/\/api\/sessions\?/.test(raw)) {
      const scope = new URL(raw, location.origin).searchParams.get('scope');
      const sessions = Object.values(mock.sessions).filter((session) =>
        scope === 'remote' ? session.channel === 'peer' : session.channel !== 'peer');
      return respond({ sessions });
    }
    if (/\/api\/sessions$/.test(raw) && String(options.method || 'GET').toUpperCase() === 'POST') {
      mock.seq = (mock.seq || 0) + 1;
      const id = `created-${mock.seq}`;
      mock.sessions[id] = { id, title: '新会话', status: 'done', updatedAt: Date.now(), channel: 'local' };
      mock.messages[id] = [];
      return respond({ session: mock.sessions[id] });
    }
    let match = raw.match(/\/api\/sessions\/([^/?]+)\/messages\?/);
    if (match) {
      const id = decodeURIComponent(match[1]);
      await makeDelay(id, options.signal);
      return respond({ messages: mock.messages[id] || [], hasMore: false, oldestSeq: 1 });
    }
    match = raw.match(/\/api\/sessions\/([^/?]+)\/agents/);
    if (match) {
      const id = decodeURIComponent(match[1]);
      await makeDelay(id, options.signal);
      return respond({ agents: [] });
    }
    match = raw.match(/\/api\/sessions\/([^/?]+)\?messages=0/);
    if (match) {
      const id = decodeURIComponent(match[1]);
      await makeDelay(id, options.signal);
      const goals = [...(mock.goals[id] || [])].sort((a, b) => Number(b.updatedAt) - Number(a.updatedAt));
      return respond({ session: mock.sessions[id], interactions: [], goal: goals[0] || null });
    }
    if (raw.includes('/api/goals?')) {
      const sessionId = new URL(raw, location.origin).searchParams.get('sessionId') || '';
      return respond({ goals: mock.goals[sessionId] || [] });
    }
    match = raw.match(/\/api\/goals\/([^/?]+)/);
    if (match) {
      const goalId = decodeURIComponent(match[1]);
      const goal = Object.values(mock.goals).flat().find((item) => item.id === goalId);
      return respond(goal ? { goal: { ...goal, rounds: [] } } : { error: 'GOAL_NOT_FOUND' });
    }
    return respond({});
  };
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      window.__ws = this;
      setTimeout(() => {
        if (this.onopen) this.onopen();
        window.__emit({ type: 'hello', nodeId: 'test-node', capabilities: [], peers: [] });
      }, 0);
    }
    send(data) {
      window.__sent = window.__sent || [];
      window.__sent.push(JSON.parse(data));
    }
    close() {
      this.readyState = 3;
      if (this.onclose) this.onclose({ code: 1000 });
    }
  }
  window.WebSocket = FakeWebSocket;
  window.__emit = (obj) => {
    if (window.__ws && window.__ws.onmessage) window.__ws.onmessage({ data: JSON.stringify(obj) });
  };
  window.__setMock = (patch) => Object.assign(mock, patch);
  window.__patchSession = (id, session) => { mock.sessions[id] = session; };
  window.__setMessages = (id, messages) => { mock.messages[id] = messages; };
})();
""".replace('__MOCK__', json.dumps(MOCK, ensure_ascii=False))


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


class Server:
    def __init__(self):
        handler = partial(QuietHandler, directory=str(WEB_DIR))
        self.httpd = ThreadingHTTPServer(('127.0.0.1', 0), handler)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *args):
        self.httpd.shutdown()
        self.httpd.server_close()


async def main():
    results = []
    with Server() as server:
        async with async_playwright() as p:
            browser = await p.chromium.launch(headless=True)
            page = await browser.new_page()
            errors = []
            page.on('pageerror', lambda err: errors.append(str(err)))
            await page.add_init_script(INIT_SCRIPT)
            await page.goto(f'http://127.0.0.1:{server.port}/chat.html')
            await page.wait_for_function("typeof window.selectSession === 'function'")
            await page.wait_for_function("window.__ws && window.__ws.readyState === 1")

            # 0. 页面结构与入口：命名、侧栏范围切换、新建 Tab、单发送按钮
            assert (await page.inner_text('header.topbar .title')).strip() == 'X'
            assert (await page.title()) == 'X'
            assert await page.locator('#sessionList .new-session-item').count() == 1

            # 品牌 Canvas 图标 / favicon
            assert await page.locator('header .logo #brandCanvas').count() == 1
            assert await page.locator('link[rel="icon"][href*="x-icon.svg"]').count() == 1
            assert await page.evaluate("Boolean(window.xBrandCanvas) && document.getElementById('brandCanvas').width > 0")
            results.append('brand canvas icon and favicon load')

            # Markdown 渲染器已加载：标题/强调/行内代码/表格按语法渲染
            assert await page.evaluate("typeof window.markdownit === 'function'")
            assert await page.evaluate("typeof window.XMarkdown?.render === 'function'")
            markdown_html = await page.evaluate(
                "window.XMarkdown.render('# MD-TITLE\\n\\n- **bold**\\n- `code`\\n\\n| a | b |\\n| - | - |\\n| 1 | 2 |')"
            )
            assert '<h1>MD-TITLE</h1>' in markdown_html, markdown_html
            assert '<strong>bold</strong>' in markdown_html, markdown_html
            assert '<code>code</code>' in markdown_html, markdown_html
            assert 'md-table-wrap' in markdown_html and 'md-table' in markdown_html, markdown_html
            results.append('markdown renderer loaded and renders GFM')
            assert await page.locator('.sidebar-scope .session-scope-tabs button[data-scope="remote"]').count() == 1
            assert await page.locator('.session-dock-top').count() == 0
            assert await page.locator('#appendBtn').count() == 0
            assert await page.locator('#abortBtn').count() == 0
            assert await page.locator('#sendBtn').count() == 1

            # 左侧动态 Canvas 图表
            assert await page.locator('#sidebarCanvas').count() == 1
            assert await page.evaluate("typeof window.xSidebarCanvas?.pulse === 'function'")
            canvas_box = await page.locator('#sidebarCanvas').bounding_box()
            assert canvas_box and canvas_box['width'] > 100 and canvas_box['height'] > 100, canvas_box
            assert await page.locator('#canvasStats').count() == 1

            # 远端接入不提供新建入口
            await page.locator('.sidebar-scope button[data-scope="remote"]').click()
            await page.wait_for_function("document.querySelector('#sessionList .session-empty-item') !== null")
            assert await page.locator('#sessionList .new-session-item').count() == 0
            assert '暂无远端会话' in (await page.inner_text('#sessionList'))
            await page.evaluate("window.openSessionSheet()")
            assert await page.locator('#sessionSheetList .new-session-item').count() == 0
            await page.evaluate("window.closeSessionSheet()")

            # 本地会话：左侧新建 Tab 可直接创建
            await page.locator('.sidebar-scope button[data-scope="local"]').click()
            await page.wait_for_function("document.querySelectorAll('#sessionList .session-item').length >= 2")
            await page.locator('#sessionList .new-session-item').click()
            await page.wait_for_function("document.querySelector('#chatTitle').textContent.trim() === '新会话'")
            results.append('UI: rename, scope tabs, create tab, single send button')

            async def messages_text():
                return await page.inner_text('#messages')

            # 1. 基础加载：只出现当前会话内容
            await page.evaluate("void window.selectSession('s1')")
            await page.wait_for_function("document.querySelectorAll('#messages .msg').length >= 2")
            text = await messages_text()
            assert 'S1-ASSISTANT' in text, text
            assert 'S2-ASSISTANT' not in text, text
            results.append('basic load isolates session')
            # 历史目标：上拉列表展示本会话目标，点击可继续旧的 exhausted 目标
            await page.wait_for_function("document.querySelector('#goalHistoryBtn') && !document.querySelector('#goalHistoryBtn').classList.contains('hidden')")
            await page.click('#goalHistoryBtn')
            await page.wait_for_function("document.querySelectorAll('#goalHistoryMenu .goal-history-item').length === 2")
            await page.click('#goalHistoryMenu .goal-history-item[data-resumable="1"]')
            await page.wait_for_function("window.__sent.some((m) => m.type === 'goal_resume' && m.goalId === 'g-old')")
            assert await page.locator('#goalHistoryMenu').evaluate("(el) => el.classList.contains('hidden')")
            results.append('goal history lists session goals and resumes old goal')

            # 单按钮（图标）：无文本运行中 -> 中断；有文本运行中 -> 追加；空闲有文本 -> 发送
            await page.evaluate("window.__emit({type:'status',sessionId:'s1',data:{status:'running'}})")
            await page.wait_for_function("document.querySelector('#sendBtn').dataset.mode === 'abort'")
            assert await page.evaluate("getComputedStyle(document.querySelector('#sendBtn .icon-stop')).display") == 'block'
            await page.click('#sendBtn')
            await page.wait_for_function("window.__sent.some((m) => m.type === 'command' && m.command === 'abort')")
            await page.fill('#input', 'follow up')
            await page.wait_for_function("document.querySelector('#sendBtn').dataset.mode === 'append'")
            assert await page.evaluate("getComputedStyle(document.querySelector('#sendBtn .icon-append')).display") == 'block'
            await page.fill('#input', '')
            await page.wait_for_function("document.querySelector('#sendBtn').dataset.mode === 'abort'")
            await page.evaluate("window.__emit({type:'status',sessionId:'s1',data:{status:'done'}})")
            await page.fill('#input', 'next task')
            await page.wait_for_function("document.querySelector('#sendBtn').dataset.mode === 'send'")
            assert (await page.inner_text('#sendBtn')).strip() == ''
            assert await page.evaluate("getComputedStyle(document.querySelector('#sendBtn .icon-send')).display") == 'block'
            await page.fill('#input', '')
            await page.wait_for_function("document.querySelector('#sendBtn').dataset.mode === 'disabled'")
            results.append('single icon button toggles abort/append/send')

            # 2. 加载期间旧 DOM 立即清空
            await page.evaluate("window.__setMock({ delays: { s1: 0, s2: 400 } })")
            await page.evaluate("void window.selectSession('s2')")
            await page.wait_for_timeout(60)
            text = await messages_text()
            assert 'S1-ASSISTANT' not in text, 'old DOM still visible: ' + text
            assert 'S2-ASSISTANT' not in text, 'target rendered before snapshot: ' + text
            await page.wait_for_function("document.body.innerText.includes('S2-ASSISTANT')")
            results.append('switch clears old DOM before request completes')

            # 3. 加载期间收到 B 的 chunk，快照后 drain 不丢也不重复
            await page.evaluate("window.__setMessages('s1', ["
                                "{id:'s1u',sessionId:'s1',seq:1,role:'user',content:'S1-USER',status:'done',turnId:'t1',createdAt:1000},"
                                "{id:'s1s',sessionId:'s1',seq:2,role:'assistant',content:'STREAM-BASE-',status:'streaming',turnId:'t1s',createdAt:1100}])")
            await page.evaluate("window.__setMock({ delays: { s1: 300, s2: 0 } })")
            await page.evaluate("void window.selectSession('s1')")
            await page.wait_for_timeout(80)
            await page.evaluate("window.__emit({type:'chunk',sessionId:'s1',turnId:'t1s',data:{kind:'text',text:'CHUNK-A'}})")
            await page.wait_for_function("document.body.innerText.includes('STREAM-BASE-CHUNK-A')")
            text = await messages_text()
            assert text.count('STREAM-BASE-CHUNK-A') == 1, 'chunk duplicated: ' + text
            results.append('buffered chunk drained exactly once')

            # 4. 切到 B 后 A 继续流式，A 的 runtime 仍累积且不污染 B
            await page.evaluate("window.__emit({type:'chunk',sessionId:'s1',turnId:'t1s',data:{kind:'text',text:'-CHUNK-B'}})")
            await page.wait_for_function("document.body.innerText.includes('-CHUNK-B')")
            await page.evaluate("window.__setMock({ delays: { s1: 0, s2: 200 } })")
            await page.evaluate("void window.selectSession('s2')")
            await page.wait_for_timeout(40)
            await page.evaluate("window.__emit({type:'chunk',sessionId:'s1',turnId:'t1s',data:{kind:'text',text:'-CHUNK-C'}})")
            await page.wait_for_function("document.body.innerText.includes('S2-ASSISTANT')")
            text = await messages_text()
            assert 'CHUNK-C' not in text and 'STREAM-BASE' not in text, 'A leaked into B: ' + text
            assert 'S2-ASSISTANT' in text, text
            results.append('non-current session events do not touch DOM')

            # 5. 切回 A，流式文本保持连续
            await page.evaluate("window.__setMock({ delays: { s1: 120, s2: 0 } })")
            await page.evaluate("void window.selectSession('s1')")
            await page.wait_for_function("document.body.innerText.includes('-CHUNK-C')")
            text = await messages_text()
            assert 'STREAM-BASE' in text and '-CHUNK-B' in text and '-CHUNK-C' in text, text
            results.append('switch back rebinds streaming run without loss')

            # 6. done 到达后同一 turn 只有一个卡片
            await page.evaluate("window.__emit({type:'done',sessionId:'s1',turnId:'t1s',data:{text:'FINAL-TEXT-STREAM-BASE-CHUNK-A-CHUNK-B-CHUNK-C'}})")
            await page.wait_for_function("document.body.innerText.includes('FINAL-TEXT-STREAM-BASE-CHUNK-A-CHUNK-B-CHUNK-C')")
            count = await page.evaluate("document.querySelectorAll('#messages .msg.assistant[data-turn-id=\"t1s\"]').length")
            assert count == 1, f'assistant turn cards = {count}'
            streaming = await page.evaluate("document.querySelectorAll('#messages .msg.assistant.streaming').length")
            assert streaming == 0, 'streaming class not cleared'
            results.append('done finalizes single assistant card')

            # 6b. 重复 done 幂等：不新增卡片、不重复文本
            await page.evaluate("window.__emit({type:'done',sessionId:'s1',turnId:'t1s',data:{text:'FINAL-TEXT-STREAM-BASE-CHUNK-A-CHUNK-B-CHUNK-C'}})")
            await page.wait_for_timeout(150)
            count = await page.evaluate("document.querySelectorAll('#messages .msg.assistant[data-turn-id=\"t1s\"]').length")
            assert count == 1, f'duplicate done created {count} cards'
            text = await messages_text()
            assert text.count('FINAL-TEXT-STREAM-BASE-CHUNK-A-CHUNK-B-CHUNK-C') == 1, text
            results.append('duplicate done is idempotent')

            # 6c. 同会话并发选择复用请求，不重复发起详情请求
            await page.evaluate("window.__setMock({ delays: { s1: 0, s2: 260 } })")
            await page.evaluate("window.__calls = []")
            await page.evaluate("void window.selectSession('s2', { force: true }); void window.selectSession('s2', { force: true });")
            await page.wait_for_function("document.body.innerText.includes('S2-ASSISTANT')")
            detail_calls = await page.evaluate("window.__calls.filter((u) => u.includes('/api/sessions/s2?messages=0')).length")
            assert detail_calls == 1, f's2 detail requested {detail_calls} times'
            results.append('same-session request deduped')

            # 7. 快速 A -> B -> A，最终只显示 A
            await page.evaluate("window.__setMessages('s1', ["
                                "{id:'s1u',sessionId:'s1',seq:1,role:'user',content:'S1-USER',status:'done',turnId:'t1',createdAt:1000},"
                                "{id:'s1a',sessionId:'s1',seq:2,role:'assistant',content:'S1-ASSISTANT',status:'done',turnId:'t1',createdAt:1100}])")
            await page.evaluate("window.__setMock({ delays: { s1: 320, s2: 40 } })")
            await page.evaluate("void window.selectSession('s1'); void window.selectSession('s2'); void window.selectSession('s1');")
            await page.wait_for_function("document.body.innerText.includes('S1-ASSISTANT')", timeout=5000)
            await page.wait_for_timeout(500)
            text = await messages_text()
            assert 'S1-ASSISTANT' in text, text
            assert 'S2-ASSISTANT' not in text, 'rapid switch leaked B: ' + text
            results.append('rapid A-B-A keeps only latest selection')

            # 8. 会话删除清空当前视图
            await page.evaluate("window.__emit({type:'session',sessionId:'s1',data:{deleted:true}})")
            await page.wait_for_timeout(200)
            text = await messages_text()
            assert 'S1-ASSISTANT' not in text, 'deleted session content remains: ' + text
            results.append('session deletion clears runtime and DOM')



            # 9. 乐观用户消息与 server turnId 不一致时，快照合并不能重复用户消息
            dup = await page.evaluate("""async () => (await api('/api/sessions', { method: 'POST', body: JSON.stringify({ title: 'dup probe' }) })).session""")
            dup_id = dup['id']
            await page.evaluate("void selectSession(%s)" % json.dumps(dup_id))
            await page.wait_for_timeout(150)
            await page.fill('#input', 'dup-message')
            await page.evaluate("$('composer').requestSubmit()")
            await page.wait_for_timeout(120)
            client_turn = await page.evaluate("(id) => state.sessionRuntime.get(id).messages.find((m) => m.content === 'dup-message')?.turnId", dup_id)
            assert client_turn, 'optimistic user message not found'
            server_turn = client_turn + '-server'
            await page.evaluate("(args) => window.__emit({ type: 'message', sessionId: args[0], turnId: args[1], data: { role: 'user', content: 'dup-message' } })", [dup_id, server_turn])
            await page.evaluate("(args) => window.__emit({ type: 'done', sessionId: args[0], turnId: args[1], data: { text: 'dup-answer' } })", [dup_id, server_turn])
            await page.evaluate("""(args) => {
              const now = Date.now();
              window.__setMessages(args[0], [
                { id: 'du-u', sessionId: args[0], seq: 1, role: 'user', content: 'dup-message', status: 'done', turnId: args[1], createdAt: now },
                { id: 'du-a', sessionId: args[0], seq: 2, role: 'assistant', content: 'dup-answer', status: 'done', turnId: args[1], createdAt: now + 10 }
              ]);
            }""", [dup_id, server_turn])
            await page.evaluate("void selectSession(%s, { force: true })" % json.dumps(dup_id))
            await page.wait_for_timeout(800)
            runtime_user_count = await page.evaluate("(id) => state.sessionRuntime.get(id).messages.filter((m) => m.role === 'user' && m.content === 'dup-message').length", dup_id)
            dom_user_count = await page.evaluate("() => [...document.querySelectorAll('#messages .msg.user')].filter((el) => el.innerText.includes('dup-message')).length")
            assert runtime_user_count == 1, 'runtime duplicated optimistic user message: %s' % runtime_user_count
            assert dom_user_count == 1, 'DOM duplicated optimistic user message: %s' % dom_user_count
            results.append('optimistic user message dedupes when server turnId differs')


            # 10. 子目标拆分：确认面板展示问题并提交确认
            sub = await page.evaluate("""async () => (await api('/api/sessions', { method: 'POST', body: JSON.stringify({ title: 'subgoal probe' }) })).session""")
            sub_id = sub['id']
            await page.evaluate("""(sid) => {
              window.__mock.goals[sid] = [{
                id: 'g-sub-' + sid, sessionId: sid, goal: '拆分目标测试', mode: 'subgoals',
                status: 'clarifying', round: 0, maxRounds: 10, strictness: 3, strictnessLabel: '标准',
                threshold: 80, bestScore: -1, bestRound: 0, subgoalTotal: 1, subgoalPassed: 0,
                currentSubgoalSeq: 1, updatedAt: Date.now(),
                subgoals: [{
                  id: 'sg-1', goalId: 'g-sub-' + sid, seq: 1, title: '子目标一',
                  description: '实现模块 A', acceptance: ['A 可运行'],
                  questions: [{ id: 'q1', text: 'A 采用哪种方式？', options: ['x', 'y'] }],
                  answers: {}, notes: '', status: 'draft', rounds: 0, maxRounds: 3, bestScore: -1,
                  roundBudgetLeft: 3
                }]
              }];
            }""", sub_id)
            await page.evaluate("void selectSession(%s)" % json.dumps(sub_id))
            await page.wait_for_function("document.querySelector('#goalClarifyPanel') && !document.querySelector('#goalClarifyPanel').classList.contains('hidden')")
            await page.select_option('[data-goal-answer="q1"]', 'x')
            await page.fill('#goalClarifyNotes', 'A 用 x 方案')
            await page.click('#goalClarifyConfirm')
            await page.wait_for_function("window.__sent.some((m) => m.type === 'goal_subgoal_confirm' && m.answers?.q1 === 'x')")
            results.append('subgoal clarify panel submits confirmation answers')

            # 10.1 子目标耗尽：allowSkip 开启时显示“跳过子目标”并可提交
            skip_session = await page.evaluate("""async () => (await api('/api/sessions', { method: 'POST', body: JSON.stringify({ title: 'subgoal skip probe' }) })).session""")
            skip_id = skip_session['id']
            await page.evaluate("""(sid) => {
              window.__mock.goals[sid] = [{
                id: 'g-skip-' + sid, sessionId: sid, goal: '跳过子目标测试', mode: 'subgoals',
                status: 'exhausted', round: 1, maxRounds: 10, strictness: 3, strictnessLabel: '标准',
                threshold: 80, bestScore: 60, bestRound: 1, subgoalTotal: 2, subgoalPassed: 0,
                currentSubgoalId: 'sg-1', currentSubgoalSeq: 1, allowSkip: true, updatedAt: Date.now(),
                subgoals: [
                  { id: 'sg-1', goalId: 'g-skip-' + sid, seq: 1, title: '子目标一', description: '实现 A', acceptance: [], questions: [], answers: {}, notes: '', status: 'exhausted', rounds: 1, maxRounds: 1, bestScore: 60, roundBudgetLeft: 0 },
                  { id: 'sg-2', goalId: 'g-skip-' + sid, seq: 2, title: '子目标二', description: '实现 B', acceptance: [], questions: [], answers: {}, notes: '', status: 'confirmed', rounds: 0, maxRounds: 1, bestScore: -1, roundBudgetLeft: 1 }
                ]
              }];
            }""", skip_id)
            await page.evaluate("void selectSession(%s, { force: true })" % json.dumps(skip_id))
            await page.wait_for_function("document.querySelector('#goalSkipBtn') && !document.querySelector('#goalSkipBtn').classList.contains('hidden')")
            await page.evaluate("window.confirm = () => true")
            await page.click('#goalSkipBtn')
            await page.wait_for_function("window.__sent.some((m) => m.type === 'goal_subgoal_skip' && m.goalId === 'g-skip-' + %s && m.subgoalId === 'sg-1')" % json.dumps(skip_id))
            results.append('subgoal skip button submits skip action when allowSkip is enabled')

            # 小屏可通过顶部“会话”按钮打开侧栏并切换范围
            await page.set_viewport_size({'width': 390, 'height': 800})
            assert await page.locator('#sessionList').is_visible()
            prevented = await page.evaluate("""() => {
              let el = document.querySelector('#messages .msg:not(.system):not(.error)');
              if (!el) {
                el = document.createElement('div');
                el.className = 'msg assistant';
                el.textContent = 'selectable text';
                document.querySelector('#messages').appendChild(el);
              }
              const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
              el.dispatchEvent(event);
              return event.defaultPrevented;
            }""")
            assert prevented is False, 'mobile contextmenu should not be intercepted'
            assert await page.locator('.msg-context-menu').count() == 0
            assert await page.locator('#sessionList .session-item').count() >= 1
            await page.locator('#sidebarToggle').click()
            await page.wait_for_function("document.body.classList.contains('sidebar-open')")
            assert await page.locator('.sidebar-scope .session-scope-tabs').is_visible()
            await page.locator('#sidebarToggle').click()
            await page.wait_for_function("!document.body.classList.contains('sidebar-open')")
            results.append('mobile sidebar toggle works')
            if errors:
                raise AssertionError('page errors: ' + repr(errors))
            await browser.close()

    print('PASS')
    for item in results:
        print(' -', item)


if __name__ == '__main__':
    asyncio.run(main())
