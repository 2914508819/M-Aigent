import test from 'node:test';
import assert from 'node:assert/strict';
import {
  imageExtensionOf,
  isImageFile,
  needsImageConversion,
} from '../apps/web/src/attachment-files.ts';
import { AttachmentStore } from '../apps/server/attachments.mjs';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';

test('附件菜单图片适配：多格式都认图片， odd 格式转 JPEG', () => {
  for (const name of ['a.png', 'a.jpg', 'a.jpeg', 'a.gif', 'a.webp', 'a.svg'])
    assert.equal(needsImageConversion({ name, type: '' }), false, name);
  for (const name of ['a.heic', 'a.HEIF', 'a.avif', 'a.bmp', 'a.tif', 'a.tiff', 'a.jfif'])
    assert.equal(needsImageConversion({ name, type: '' }), true, name);
  // Camera temp file: no extension, image MIME.
  assert.equal(isImageFile({ name: '1000012345', type: 'image/jpeg' }), true);
  assert.equal(needsImageConversion({ name: '1000012345', type: 'image/jpeg' }), true);
  assert.equal(imageExtensionOf({ name: 'x', type: 'image/heic' }), 'heic');
  // Non-images untouched.
  assert.equal(isImageFile({ name: 'a.pdf', type: 'application/pdf' }), false);
  assert.equal(needsImageConversion({ name: 'a.mp4', type: 'video/mp4' }), false);
});

test('服务端：HEIC/AVIF/BMP/TIFF 按图片存，不按文件', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-att-fmt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new AttachmentStore(dir);
  const ftyp = (brand) =>
    Buffer.concat([
      Buffer.from([0, 0, 0, 24]),
      Buffer.from(`ftyp${brand}`, 'latin1'),
      Buffer.alloc(16),
    ]);
  const cases = [
    ['照片.heic', ftyp('heic'), 'image/heic'],
    ['照片.heif', ftyp('mif1'), 'image/heif'],
    ['图.avif', ftyp('avif'), 'image/avif'],
    ['图.bmp', Buffer.concat([Buffer.from('BM'), Buffer.alloc(32)]), 'image/bmp'],
    [
      '图.tiff',
      Buffer.concat([Buffer.from([0x49, 0x49, 0x2a, 0x00]), Buffer.alloc(32)]),
      'image/tiff',
    ],
    ['图.jfif', Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(32)]), 'image/jpeg'],
  ];
  for (const [name, bytes, mime] of cases) {
    const ref = await store.save('conv-1', name, bytes);
    assert.equal(ref.kind, 'image', name);
    assert.equal(ref.mime, mime, name);
    // Non-vision formats are display-only, not sent upstream.
    const image = await store.readImage('conv-1', ref);
    if (mime === 'image/jpeg') assert.ok(image);
    else assert.equal(image, null, name);
  }
  // Fake HEIC (renamed junk) is refused.
  await assert.rejects(store.save('conv-1', '假.heic', Buffer.alloc(64, 1)));
});
