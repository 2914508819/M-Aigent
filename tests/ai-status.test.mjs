import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveAiStatus } from '../apps/web/src/ai-status.ts';
import { orderMonitorItems } from '../apps/web/src/subagent-monitor.tsx';

const streaming = (overrides = {}) => ({
  text: '',
  reasoning: '',
  toolSteps: [],
  approvals: [],
  timeline: [],
  ...overrides,
});

test('AI 状态派生：空闲/思考/回复', () => {
  assert.deepEqual(deriveAiStatus(false, undefined), { kind: 'idle', label: '空闲' });
  assert.equal(deriveAiStatus(true, streaming()).label, '正在思考');
  assert.equal(deriveAiStatus(true, streaming({ reasoning: '想想' })).label, '正在思考');
  assert.equal(
    deriveAiStatus(true, streaming({ text: '你好', timeline: [{ kind: 'text', text: '你好' }] }))
      .label,
    '正在回复',
  );
  // Between tool rounds (all steps settled, still sending): thinking.
  assert.equal(
    deriveAiStatus(
      true,
      streaming({
        text: '先看一下',
        timeline: [
          { kind: 'text', text: '先看一下' },
          { kind: 'tool', callId: 'c1' },
        ],
        toolSteps: [
          { callId: 'c1', name: 'file_read', argumentsSummary: '', risk: 'read', status: 'succeeded' },
        ],
      }),
    ).label,
    '正在思考',
  );
});

test('AI 状态派生：申请权限优先于工具执行', () => {
  const status = deriveAiStatus(
    true,
    streaming({
      approvals: [
        {
          approvalId: 'a1',
          callId: 'c1',
          name: 'shell_exec',
          arguments: {},
          summary: '',
          risk: 'execute',
          expiresAt: new Date(Date.now() + 60000).toISOString(),
        },
      ],
      toolSteps: [
        { callId: 'c2', name: 'file_write', argumentsSummary: 'x.ts', risk: 'write', status: 'running' },
      ],
    }),
  );
  assert.equal(status.kind, 'approval');
  assert.equal(status.label, '等待授权');
  assert.match(status.detail, /工序：/);
});

test('AI 状态派生：流水线工序，不卡工具名', () => {
  // Tool running: the stage names the work + target, never 工具：….
  const running = deriveAiStatus(
    true,
    streaming({
      toolSteps: [
        {
          callId: 'c1',
          name: 'browser_eval',
          argumentsSummary: 'expression=location.href',
          risk: 'write',
          status: 'running',
        },
      ],
    }),
    'full',
  );
  assert.equal(running.label, '在网页执行脚本');
  assert.equal(running.detail, '工序：在网页执行脚本');
  // Between rounds it returns to 正在思考; the trail keeps history.
  const between = deriveAiStatus(
    true,
    streaming({
      reasoning: '想想',
      timeline: [{ kind: 'tool', callId: 'c1' }],
      toolSteps: [
        {
          callId: 'c1',
          name: 'browser_eval',
          argumentsSummary: 'expression=1',
          risk: 'write',
          status: 'succeeded',
        },
      ],
    }),
    'full',
  );
  assert.equal(between.label, '正在思考');
  assert.equal(between.detail, '工序：在网页执行脚本 → 正在思考');
  // Approval under full access (subagent-raised) stays one line too.
  const approval = deriveAiStatus(
    true,
    streaming({
      approvals: [
        {
          approvalId: 'a1',
          callId: 'c1',
          name: 'shell_exec',
          arguments: {},
          summary: 'rm -rf x',
          risk: 'execute',
          subagent: '干活的',
          expiresAt: new Date(Date.now() + 60000).toISOString(),
        },
      ],
    }),
    'full',
  );
  assert.equal(approval.label, '等待授权');
  assert.equal(approval.detail, '工序：整理文件');
});

test('AI 状态派生：工序目标与未知工具回退', () => {
  const write = deriveAiStatus(
    true,
    streaming({
      toolSteps: [
        { callId: 'c1', name: 'file_write', argumentsSummary: 'path=src/a.ts content=<9 bytes>', risk: 'write', status: 'running' },
      ],
    }),
  );
  assert.equal(write.label, '编写 a.ts');
  assert.match(write.detail, /工序：编写 a\.ts/);
  const unknown = deriveAiStatus(
    true,
    streaming({
      toolSteps: [
        { callId: 'c1', name: 'mcp_thing', argumentsSummary: '', risk: 'write', status: 'running' },
      ],
    }),
  );
  assert.match(unknown.label, /^执行/);
  assert.match(unknown.detail, /mcp_thing/);
  const host = deriveAiStatus(
    true,
    streaming({
      toolSteps: [
        { callId: 'c1', name: 'host.ui.tap', argumentsSummary: '', risk: 'execute', status: 'running' },
      ],
    }),
  );
  assert.equal(host.label, '操作手机界面');
});


test('AI 状态派生：流水线工序带目标（执行/测试/修复/回复）', () => {
  const step = (callId, name, argumentsSummary, status) => ({
    callId, name, argumentsSummary, risk: 'execute', status,
  });
  // Shell commands classify by what they do, with the target named.
  const testing = deriveAiStatus(true, streaming({
    toolSteps: [step('c1', 'shell_exec', 'command=node --test tests/ai-status.test.mjs', 'running')],
  }), 'full');
  assert.equal(testing.label, '测试 ai-status 功能');
  const building = deriveAiStatus(true, streaming({
    toolSteps: [step('c1', 'shell_exec', 'command=npm run build', 'running')],
  }), 'full');
  assert.equal(building.label, '构建项目');
  const probing = deriveAiStatus(true, streaming({
    toolSteps: [step('c1', 'shell_exec', 'command=grep -rn deriveAiStatus apps/web/src/App.tsx', 'running')],
  }), 'full');
  assert.equal(probing.label, '排查 App.tsx');
  // Failed test -> thinking about the failure, then fixing the file.
  const afterFail = deriveAiStatus(true, streaming({
    toolSteps: [step('c1', 'shell_exec', 'command=npm test', 'failed')],
  }), 'full');
  assert.equal(afterFail.label, '排查失败原因');
  const fixing = deriveAiStatus(true, streaming({
    toolSteps: [
      step('c1', 'shell_exec', 'command=npm test', 'failed'),
      step('c2', 'file_write', 'path=apps/web/src/App.tsx content=<128 bytes>', 'running'),
    ],
  }), 'full');
  assert.equal(fixing.label, '修复 App.tsx 问题');
  assert.equal(fixing.detail, '工序：测试功能 → 修复 App.tsx 问题');
  // A running tool is working, not replying, even if text streamed
  // before the tool call (3.1.7).
  const working = deriveAiStatus(true, streaming({
    text: '改好了',
    timeline: [{ kind: 'tool', callId: 'c1' }, { kind: 'text', text: '改好了' }],
    toolSteps: [step('c1', 'shell_exec', 'command=npm test', 'running')],
  }), 'full');
  assert.equal(working.kind, 'tool');
  assert.equal(working.label, '测试功能');
  // Reply text with no tool running is 正在回复.
  const replying = deriveAiStatus(true, streaming({
    text: '改好了',
    timeline: [{ kind: 'tool', callId: 'c1' }, { kind: 'text', text: '改好了' }],
    toolSteps: [step('c1', 'shell_exec', 'command=npm test', 'succeeded')],
  }), 'full');
  assert.equal(replying.kind, 'replying');
  assert.equal(replying.label, '正在回复');
  assert.equal(replying.detail, '工序：测试功能 → 正在回复');
});

test('子代理监视器排序：运行中在前（先派的先），其后最近完成', () => {
  const item = (id, status) => ({ id, status });
  // Server list arrives newest-first.
  const ordered = orderMonitorItems([
    item('done-new', 'completed'),
    item('run-new', 'running'),
    item('done-old', 'failed'),
    item('run-old', 'running'),
  ]);
  assert.deepEqual(
    ordered.map((entry) => entry.id),
    ['run-old', 'run-new', 'done-new', 'done-old'],
  );
  assert.deepEqual(orderMonitorItems([]), []);
});

test('3.1.7: 二级顶栏点本身展开收起（无按钮）+ 工具调用写工作中', async () => {
  const { readFile } = await import('node:fs/promises');
  const app = await readFile(new URL('../apps/web/src/App.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(app, /chat-subbar-toggle|chat-subbar-chevron/);
  assert.match(app, /className="chat-subbar"[\s\S]*?onClick=\{\(\) => setSubbarExpanded/);
  assert.match(app, /chat-subbar-panel/);
  const chat = await readFile(new URL('../apps/web/src/pages/Chat.tsx', import.meta.url), 'utf8');
  assert.match(chat, /'工作中'/);
  const runtime = await readFile(
    new URL('../apps/web/src/conversation-runtime.ts', import.meta.url),
    'utf8',
  );
  assert.match(runtime, /event === 'saved'/);
  const chats = await readFile(new URL('../apps/web/src/useConversations.ts', import.meta.url), 'utf8');
  assert.match(chats, /apply\(\[saved\]\)/);
});

test('3.1.8: 子代理监视器圆环恒在二级顶栏右端（空闲无 detail 也不跑偏）', async () => {
  const { readFile } = await import('node:fs/promises');
  const app = await readFile(new URL('../apps/web/src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /className="chat-subbar-monitor"[\s\S]*?<SubagentMonitor/);
  const css = await readFile(new URL('../apps/web/src/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.chat-subbar-monitor\s*\{[^}]*margin-left:\s*auto/);
});
