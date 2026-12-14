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
  assert.equal(deriveAiStatus(true, streaming()).label, '思考问题');
  assert.equal(deriveAiStatus(true, streaming({ reasoning: '想想' })).label, '思考问题');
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
    '思考问题',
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
  assert.equal(status.label, '申请权限');
  assert.match(status.detail, /工具：执行命令 \[执行\]/);
});

test('AI 状态派生：完全权限后台静默，只报工具名与风险', () => {
  // Tool running under full access: 正在思考 · 工具：网页脚本 [写入],
  // no arguments, no step counts, no English ID.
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
  assert.equal(running.label, '正在思考');
  assert.equal(running.detail, '工具：网页脚本 [写入]');
  // Between rounds the last tool stays named while thinking.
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
  assert.equal(between.detail, '工具：网页脚本 [写入]');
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
  assert.equal(approval.label, '申请权限');
  assert.equal(approval.detail, '工具：执行命令 [执行]');
});

test('AI 状态派生：工具动词与未知工具回退', () => {
  const write = deriveAiStatus(
    true,
    streaming({
      toolSteps: [
        { callId: 'c1', name: 'file_write', argumentsSummary: 'src/a.ts', risk: 'write', status: 'running' },
      ],
    }),
  );
  assert.equal(write.label, '编写文件');
  assert.match(write.detail, /src\/a\.ts/);
  const unknown = deriveAiStatus(
    true,
    streaming({
      toolSteps: [
        { callId: 'c1', name: 'mcp_thing', argumentsSummary: '', risk: 'write', status: 'running' },
      ],
    }),
  );
  assert.equal(unknown.label, '执行工具');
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
