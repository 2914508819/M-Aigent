import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GATEWAY_UI_STATUS,
  addCandidate,
  checkHttpAddress,
  checkProviderDraft,
  modelIdsInDraft,
  moveCandidate,
  normalizeRedactionKind,
  previewPrefixRedaction,
} from '../apps/web/src/domain/model-gateway.ts';

test('gateway UI state says not connected, not remotely offline or empty', () => {
  assert.equal(GATEWAY_UI_STATUS.management, 'not_connected');
  assert.equal(GATEWAY_UI_STATUS.inference, 'not_connected');
  assert.equal(GATEWAY_UI_STATUS.label, 'Magpie 未接入');
});

test('HTTP format checks accept complete origins and protocol-specific paths without network I/O', () => {
  for (const value of ['http://127.0.0.1:3425', 'https://api.example.com/v1', 'http://[::1]:3425'])
    assert.equal(checkHttpAddress(value).ok, true, value);
  assert.equal(checkHttpAddress(' https://example.com/ ').value, 'https://example.com/');
});

test('HTTP format checks exclude credentials, tokens in queries, fragments and ambiguous URLs', () => {
  for (const value of [
    '',
    'example.com',
    'http:example.com',
    'http:/example.com',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://u:p@example.com',
    'http://example.com?key=secret',
    'http://example.com#token',
    'http://example.com/with space',
    'http://example.com:999999',
    'http://' + 'a'.repeat(2048),
  ])
    assert.equal(checkHttpAddress(value).ok, false, value);
});

test('provider drafts keep UI schema separate and validate names, protocols and bounded models', () => {
  const base = {
    name: '测试',
    protocol: 'chat',
    address: 'https://example.com/v1',
    models: 'one\ntwo',
  };
  assert.equal(checkProviderDraft(base).ok, true);
  for (const change of [
    { name: '' },
    { name: 'x'.repeat(81) },
    { protocol: 'script' },
    { address: 'ftp://example.com' },
    { models: Array.from({ length: 51 }, (_, i) => `m${i}`).join(',') },
    { models: 'm'.repeat(201) },
  ])
    assert.equal(checkProviderDraft({ ...base, ...change }).ok, false);
  assert.deepEqual(modelIdsInDraft('one, two\none，three two'), ['one', 'two', 'three']);
});

test('candidate editing excludes duplicates and limits drafts, without declaring model availability', () => {
  const members = ['a/one'];
  assert.equal(addCandidate(members, ' b/two ').value, 'b/two');
  assert.equal(addCandidate(members, 'a/one').ok, false);
  assert.equal(addCandidate(members, 'a b').ok, false);
  assert.equal(addCandidate(members, '').ok, false);
  assert.equal(
    addCandidate(
      Array.from({ length: 16 }, (_, i) => `m${i}`),
      'more',
    ).ok,
    false,
  );
  assert.deepEqual(members, ['a/one']);
});

test('candidate moving preserves the original list and ignores invalid bounds', () => {
  const members = Object.freeze(['a', 'b', 'c']);
  assert.deepEqual(moveCandidate(members, 2, 0), ['c', 'a', 'b']);
  for (const [from, to] of [
    [-1, 0],
    [0, -1],
    [3, 0],
    [0, 3],
    [0.5, 1],
    [0, NaN],
  ])
    assert.deepEqual(moveCandidate(members, from, to), members);
  assert.deepEqual(members, ['a', 'b', 'c']);
});

test('redaction kind labels normalize without a closed custom-kind enum', () => {
  assert.equal(normalizeRedactionKind(' api-key.foo '), 'API_KEY_FOO');
  assert.equal(normalizeRedactionKind('123'), 'CUSTOM_123');
  assert.equal(normalizeRedactionKind('中文'), 'CUSTOM');
  assert.equal(normalizeRedactionKind('___'), 'CUSTOM');
  assert.equal(normalizeRedactionKind('a'.repeat(30)).length, 24);
});

test('prefix preview treats metacharacters literally and requires the eight-character ASCII suffix', () => {
  const text = 'a.*abcdefgh / aZZabcdefgh / a.*abcdefg / <script>a.*abcdefgh</script>';
  const result = previewPrefixRedaction(text, { kind: 'CUSTOM', prefix: 'a.*' });
  assert.equal(result.ok, true);
  assert.equal(result.value, '【CUSTOM】 / aZZabcdefgh / a.*abcdefg / <script>【CUSTOM】</script>');
  assert.equal(
    previewPrefixRedaction('key_abc_DEF-123 key_abcdefg key_中文abcdefgh', {
      kind: 'api key',
      prefix: 'key_',
    }).value,
    '【API_KEY】 key_abcdefg key_中文abcdefgh',
  );
});

test('prefix preview is bounded in UTF-8 bytes and keeps unknown/unmatched content intact', () => {
  assert.equal(previewPrefixRedaction('text', { kind: '', prefix: 'ab' }).ok, false);
  assert.equal(previewPrefixRedaction('text', { kind: '', prefix: '界'.repeat(22) }).ok, false);
  assert.equal(previewPrefixRedaction('text', { kind: '', prefix: 'a'.repeat(64) }).ok, true);
  assert.equal(previewPrefixRedaction('x'.repeat(4001), { kind: '', prefix: 'key_' }).ok, false);
  assert.equal(previewPrefixRedaction('', { kind: '', prefix: 'key_' }).value, '');
  assert.equal(
    previewPrefixRedaction('unchanged', { kind: 'CUSTOM', prefix: 'key_' }).value,
    'unchanged',
  );
});
