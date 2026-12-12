import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hidePartialMessageBreak,
  splitMessageBubbles,
  stripMessageBreaks,
} from '../apps/web/src/message-bubbles.ts';

test('多气泡：<message_break/> 分隔信息块，标记不显示', () => {
  assert.deepEqual(splitMessageBubbles('结论在这。<message_break/>细节在这。'), [
    '结论在这。',
    '细节在这。',
  ]);
  assert.deepEqual(
    splitMessageBubbles('第一条\n<message_break/>\n第二条\n\n<message_break/>\n第三条'),
    ['第一条', '第二条', '第三条'],
  );
  // No marker: one bubble, text untouched.
  assert.deepEqual(splitMessageBubbles('就一条。'), ['就一条。']);
  assert.deepEqual(splitMessageBubbles(''), []);
  // Empty blocks from leading/trailing/double markers are dropped.
  assert.deepEqual(splitMessageBubbles('<message_break/>只有这条<message_break/>'), ['只有这条']);
  assert.deepEqual(splitMessageBubbles('甲<message_break/><message_break/>乙'), ['甲', '乙']);
});

test('多气泡：代码块内引用标记不拆分', () => {
  const text = '说明：\n```\n<message_break/>\n```\n<message_break/>下一条';
  assert.deepEqual(splitMessageBubbles(text), ['说明：\n```\n<message_break/>\n```', '下一条']);
});

test('复制文本去掉标记，气泡间空行分隔', () => {
  assert.equal(stripMessageBreaks('甲<message_break/>乙'), '甲\n\n乙');
  assert.equal(stripMessageBreaks('没有标记'), '没有标记');
});

test('流式：尾部半截标记不闪现，完整标记正常拆分', () => {
  assert.equal(hidePartialMessageBreak('结论<message_br'), '结论');
  assert.equal(hidePartialMessageBreak('结论<'), '结论');
  assert.equal(hidePartialMessageBreak('结论<message_break/>细节'), '结论<message_break/>细节');
  assert.equal(hidePartialMessageBreak('普通文本'), '普通文本');
  // Inside an open code fence the partial text is literal content.
  assert.equal(hidePartialMessageBreak('```\n<message_br'), '```\n<message_br');
});
