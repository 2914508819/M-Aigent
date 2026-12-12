import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveAiStatus } from '../apps/web/src/ai-status.ts';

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
  assert.match(status.detail, /执行命令（shell_exec）/);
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
