import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createApp } from '../apps/server/app.mjs';
import { AttachmentStore, resolveProjectMedia } from '../apps/server/attachments.mjs';
import { chatMessages, responsesInput } from '../apps/server/direct-providers.mjs';
import { ROOT_CONVERSATION_ID } from '../apps/shared/chat-contract.mjs';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);
const headers = { 'Content-Type': 'application/json', 'X-M-Aigent': '1' };

async function fixture(t, modelGateway) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-attachments-'));
  const rootDirectory = path.join(temporary, 'root');
  const dataDirectory = path.join(temporary, 'data');
  await mkdir(rootDirectory);
  const app = await createApp({
    rootDirectory,
    dataDirectory,
    staticDirectory: path.join(temporary, 'no-static'),
    modelGateway,
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.shutdown();
    await rm(temporary, { recursive: true, force: true });
  });
  return { url: `http://127.0.0.1:${app.address().port}`, rootDirectory, dataDirectory };
}

const gateway = (chatStream) => ({
  status: () => ({ state: 'embedded' }),
  initialize: async () => {},
  close: async () => {},
  chatStream,
  chat: async () => ({ model: 'fake/m1', content: '好' }),
});

test('多模态组装：responses input_image 与 chat image_url', () => {
  const messages = [
    { role: 'user', content: '看图', images: [{ mime: 'image/png', dataBase64: 'AAAA' }] },
  ];
  assert.deepEqual(responsesInput(messages), [
    {
      role: 'user',
      content: [
        { type: 'input_text', text: '看图' },
        { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
      ],
    },
  ]);
  assert.deepEqual(chatMessages(messages), [
    {
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      ],
    },
  ]);
});

test('附件存储：白名单、图片嗅探、文件名清洗', async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-att-store-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const store = new AttachmentStore(temporary);
  const ref = await store.save('conv-1', '../../截图.png', PNG);
  assert.equal(ref.name, '截图.png');
  assert.equal(ref.kind, 'image');
  assert.equal((await store.readImage('conv-1', ref)).mime, 'image/png');
  // 3.2.1: any type uploads (picker is */*); unknown extensions are
  // generic octet-stream files, .apk keeps its package mime, and
  // both resolve back for download/preview.
  const exe = await store.save('conv-1', 'tool.exe', Buffer.from('MZ'));
  assert.equal(exe.kind, 'file');
  assert.equal(exe.mime, 'application/octet-stream');
  assert.equal((await store.resolve('conv-1', exe.id)).ref.name, 'tool.exe');
  const apk = await store.save('conv-1', 'app.apk', Buffer.from('PK\x03\x04'));
  assert.equal(apk.mime, 'application/vnd.android.package-archive');
  assert.equal((await store.resolve('conv-1', apk.id)).ref.name, 'app.apk');
  const md = await store.save('conv-1', '笔记.md', Buffer.from('# hi'));
  assert.equal(md.mime, 'text/markdown');
  await assert.rejects(store.save('conv-1', 'fake.png', Buffer.from('not a png')), /不符/);
  await assert.rejects(store.save('../escape', 'a.png', PNG), /无效/);
});

test('上传→发送带图→附件服务 Range→分支复制→删除清理', async (t) => {
  const seen = [];
  const { url, dataDirectory } = await fixture(
    t,
    gateway(async (value, { onDelta }) => {
      seen.push(value);
      onDelta('看到了');
      return { model: 'fake/m1', content: '看到了' };
    }),
  );
  const upload = await fetch(
    `${url}/api/conversations/${ROOT_CONVERSATION_ID}/attachments?name=${encodeURIComponent('截图.png')}`,
    { method: 'POST', headers: { 'X-M-Aigent': '1', 'Content-Type': 'image/png' }, body: PNG },
  );
  assert.equal(upload.status, 201);
  const { attachment } = await upload.json();
  assert.equal(attachment.kind, 'image');

  const send = await fetch(`${url}/api/conversations/${ROOT_CONVERSATION_ID}/messages/stream`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: 'msg-att-1',
      text: '这是什么',
      attachments: [attachment],
      toolsEnabled: false,
    }),
  });
  assert.equal(send.status, 201);
  await send.text();
  const userMessage = seen[0].messages.at(-1);
  assert.equal(userMessage.images.length, 1);
  assert.equal(userMessage.images[0].mime, 'image/png');
  assert.ok(userMessage.content.includes('截图.png'));

  const served = await fetch(`${url}/api/attachments/${ROOT_CONVERSATION_ID}/${attachment.id}`, {
    headers: { Range: 'bytes=0-3' },
  });
  assert.equal(served.status, 206);
  assert.equal(served.headers.get('content-type'), 'image/png');
  assert.equal(served.headers.get('content-range'), `bytes 0-3/${PNG.length}`);
  assert.equal(Buffer.from(await served.arrayBuffer()).length, 4);

  const branch = await fetch(`${url}/api/conversations/${ROOT_CONVERSATION_ID}/branch`, {
    method: 'POST',
    headers,
    body: '{}',
  });
  assert.equal(branch.status, 201);
  const branchId = (await branch.json()).conversation.id;
  const branchFile = await fetch(`${url}/api/attachments/${branchId}/${attachment.id}`);
  assert.equal(branchFile.status, 200);
  await branchFile.arrayBuffer();

  const del = await fetch(`${url}/api/conversations/${ROOT_CONVERSATION_ID}/delete`, {
    method: 'POST',
    headers,
    body: '{}',
  });
  assert.equal(del.status, 200);
  await assert.rejects(access(path.join(dataDirectory, 'attachments', ROOT_CONVERSATION_ID)));
  const branchStill = await fetch(`${url}/api/attachments/${branchId}/${attachment.id}`);
  assert.equal(branchStill.status, 200);
  await branchStill.arrayBuffer();
});

test('项目媒体：相对路径服务、穿越拒绝、Range', async (t) => {
  const { url, rootDirectory } = await fixture(
    t,
    gateway(async () => ({ model: 'fake/m1', content: '好' })),
  );
  await writeFile(path.join(rootDirectory, 'clip.mp4'), Buffer.from('0123456789'));
  const ok = await fetch(
    `${url}/api/media?conversationId=${ROOT_CONVERSATION_ID}&path=${encodeURIComponent('clip.mp4')}`,
    { headers: { Range: 'bytes=2-5' } },
  );
  assert.equal(ok.status, 206);
  assert.equal(ok.headers.get('content-type'), 'video/mp4');
  assert.equal(await ok.text(), '2345');
  const escape = await fetch(
    `${url}/api/media?conversationId=${ROOT_CONVERSATION_ID}&path=${encodeURIComponent('../secret.mp4')}`,
  );
  assert.equal(escape.status, 404);
  assert.equal(await resolveProjectMedia(rootDirectory, 'clip.exe'), null);
  // Chinese name arriving still percent-encoded (double-encoded by an
  // older client) resolves, as does a bare name whose file sits in a
  // subfolder; an ambiguous same-name pair stays unresolved.
  await writeFile(path.join(rootDirectory, '优化需求.md'), '# 需求');
  const encoded = await resolveProjectMedia(
    rootDirectory,
    encodeURIComponent('优化需求.md'),
  );
  assert.equal(encoded?.name, '优化需求.md');
  await mkdir(path.join(rootDirectory, 'docs'), { recursive: true });
  await writeFile(path.join(rootDirectory, 'docs', 'note.md'), 'hi');
  const nested = await resolveProjectMedia(rootDirectory, 'note.md');
  assert.equal(nested?.name, 'note.md');
  await mkdir(path.join(rootDirectory, 'other'), { recursive: true });
  await writeFile(path.join(rootDirectory, 'other', 'note.md'), 'hi2');
  assert.equal(await resolveProjectMedia(rootDirectory, 'note.md'), null);
  const download = await fetch(
    `${url}/api/media?conversationId=${ROOT_CONVERSATION_ID}&path=${encodeURIComponent('优化需求.md')}&download=1`,
  );
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition'), /^attachment;/);
  assert.equal(await download.text(), '# 需求');
});

test('模型不支持图片：自动仅发文本并小字提示', async (t) => {
  let calls = 0;
  const { url } = await fixture(
    t,
    gateway(async (value, { onDelta }) => {
      calls += 1;
      if (value.messages.some((message) => message.images?.length)) {
        const error = new Error('直连模型请求失败（HTTP 400）');
        error.code = 'DIRECT_UPSTREAM_FAILED';
        error.status = 502;
        error.details = { upstreamStatus: 400 };
        throw error;
      }
      onDelta('纯文本回复');
      return { model: 'fake/m1', content: '纯文本回复' };
    }),
  );
  const upload = await fetch(
    `${url}/api/conversations/${ROOT_CONVERSATION_ID}/attachments?name=a.png`,
    { method: 'POST', headers: { 'X-M-Aigent': '1', 'Content-Type': 'image/png' }, body: PNG },
  );
  const { attachment } = await upload.json();
  const send = await fetch(`${url}/api/conversations/${ROOT_CONVERSATION_ID}/messages/stream`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: 'msg-att-2',
      text: '看图',
      attachments: [attachment],
      toolsEnabled: false,
    }),
  });
  const body = await send.text();
  assert.equal(calls, 2);
  assert.ok(body.includes('纯文本回复'));
  assert.ok(body.includes('不支持图片'));
});

test('长按分支/回滚：附件只复制保留部分，回滚清理孤儿附件', async (t) => {
  const { url } = await fixture(
    t,
    gateway(async (value, { onDelta }) => {
      onDelta('好');
      return { model: 'fake/m1', content: '好' };
    }),
  );
  const upload = async (name) => {
    const response = await fetch(
      `${url}/api/conversations/${ROOT_CONVERSATION_ID}/attachments?name=${encodeURIComponent(name)}`,
      { method: 'POST', headers: { 'X-M-Aigent': '1', 'Content-Type': 'image/png' }, body: PNG },
    );
    assert.equal(response.status, 201);
    return (await response.json()).attachment;
  };
  const send = async (id, text, attachments) => {
    const response = await fetch(
      `${url}/api/conversations/${ROOT_CONVERSATION_ID}/messages/stream`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ id, text, attachments, toolsEnabled: false }),
      },
    );
    assert.equal(response.status, 201);
    await response.text();
  };
  const kept = await upload('保留.png');
  const dropped = await upload('删除.png');
  await send('msg-att-a', '第一问', [kept]);
  await send('msg-att-b', '第二问', [dropped]);

  // Branch at the first user message: only its attachment follows.
  const branch = await fetch(
    `${url}/api/conversations/${ROOT_CONVERSATION_ID}/messages/msg-att-a/branch`,
    { method: 'POST', headers, body: '{}' },
  );
  assert.equal(branch.status, 201);
  const branchId = (await branch.json()).conversation.id;
  assert.equal((await fetch(`${url}/api/attachments/${branchId}/${kept.id}`)).status, 200);
  assert.equal((await fetch(`${url}/api/attachments/${branchId}/${dropped.id}`)).status, 404);

  // Roll back the second turn: its attachment file is cleaned up,
  // the kept turn's file stays.
  const rollback = await fetch(
    `${url}/api/conversations/${ROOT_CONVERSATION_ID}/messages/msg-att-b/rollback`,
    { method: 'POST', headers, body: '{}' },
  );
  assert.equal(rollback.status, 200);
  assert.equal(
    (await fetch(`${url}/api/attachments/${ROOT_CONVERSATION_ID}/${dropped.id}`)).status,
    404,
  );
  assert.equal(
    (await fetch(`${url}/api/attachments/${ROOT_CONVERSATION_ID}/${kept.id}`)).status,
    200,
  );
});
