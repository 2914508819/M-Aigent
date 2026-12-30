import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hidePartialMessageBreak,
  splitBubbleParts,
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

test('文件卡单独发：文件/媒体链接拆出气泡，文字顺序保留', () => {
  assert.deepEqual(
    splitBubbleParts('结果追加到第 9 节：\n[测试汇总.md](测试汇总.md)\n，文件现为 16,848 字节。'),
    [
      { type: 'text', text: '结果追加到第 9 节：' },
      { type: 'file', text: '[测试汇总.md](测试汇总.md)' },
      { type: 'text', text: '，文件现为 16,848 字节。' },
    ],
  );
  assert.deepEqual(splitBubbleParts('![图](a/b.png)'), [{ type: 'file', text: '![图](a/b.png)' }]);
  assert.deepEqual(splitBubbleParts('看这个 [视频](clip.mp4) 好了'), [
    { type: 'text', text: '看这个' },
    { type: 'file', text: '[视频](clip.mp4)' },
    { type: 'text', text: '好了' },
  ]);
  // External links and anchors stay inline text.
  assert.deepEqual(splitBubbleParts('见 [官网](https://example.com/a.md) 和 [锚点](#x)'), [
    { type: 'text', text: '见 [官网](https://example.com/a.md) 和 [锚点](#x)' },
  ]);
  // Quoted example links in code stay literal.
  assert.deepEqual(splitBubbleParts('写法 `[a](a.md)` 这样'), [
    { type: 'text', text: '写法 `[a](a.md)` 这样' },
  ]);
  assert.deepEqual(splitBubbleParts('```\n[a](a.md)\n```'), [
    { type: 'text', text: '```\n[a](a.md)\n```' },
  ]);
  assert.deepEqual(splitBubbleParts('纯文本一条'), [{ type: 'text', text: '纯文本一条' }]);
  assert.deepEqual(splitBubbleParts(''), []);
  // No file card: the bubble stays one Markdown document even across
  // code fences, so a footnote reference and its definition on
  // opposite sides of a code block still resolve.
  const footnote = '脚注[^1]在前。\n\n```js\ncode();\n```\n\n[^1]: 脚注定义在后';
  assert.deepEqual(splitBubbleParts(footnote), [{ type: 'text', text: footnote }]);
  // With a file card, text pieces on the same side merge back into
  // one Markdown document instead of one bubble per fence chunk.
  assert.deepEqual(splitBubbleParts(`${footnote}\n\n[报告.md](报告.md)`), [
    { type: 'text', text: footnote },
    { type: 'file', text: '[报告.md](报告.md)' },
  ]);
});
