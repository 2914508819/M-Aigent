import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { SkillRegistry } from '../apps/core/skills.mjs';
import { AppError } from '../apps/server/errors.mjs';

function skillText(name, description = '测试技能说明', body = '# Instructions\n按需读取正文。\n') {
  return `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n${body}`;
}

function fingerprint(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function hasCode(code, status) {
  return (error) => {
    assert.ok(error instanceof AppError, error?.stack);
    assert.equal(error.code, code);
    if (status !== undefined) assert.equal(error.status, status);
    return true;
  };
}

async function fixture(t) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-skills-'));
  const registries = new Set();
  t.after(async () => {
    for (const registry of registries) await registry.close();
    await rm(temporary, { recursive: true, force: true });
  });
  return {
    temporary,
    async root(id = 'global') {
      const directory = path.join(temporary, id);
      await mkdir(directory, { recursive: true });
      return { id, directory };
    },
    async skill(source, name = 'alpha', content = skillText(name)) {
      const directory = path.join(source.directory, name);
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, 'SKILL.md'), content);
      return directory;
    },
    registry(roots = [], options = {}) {
      const registry = new SkillRegistry({ roots, ...options });
      registries.add(registry);
      return registry;
    },
  };
}

test('未配置来源不扫描；list 仅返回显式根下的一层技能元数据', async (t) => {
  const f = await fixture(t);
  const source = await f.root();
  const secret = 'BODY-ONLY-MARKER-93b927';
  const directory = await f.skill(source, 'alpha', skillText('alpha', '发现摘要', secret));
  await mkdir(path.join(directory, 'scripts'));
  await writeFile(path.join(directory, 'scripts/run.mjs'), 'throw new Error("never execute");');
  await mkdir(path.join(source.directory, 'container/nested'), { recursive: true });
  await writeFile(path.join(source.directory, 'container/nested/SKILL.md'), skillText('nested'));
  await writeFile(path.join(source.directory, 'SKILL.md'), skillText('global'));
  const unconfigured = await f.root('unconfigured');
  await f.skill(unconfigured, 'secret');
  assert.deepEqual(await f.registry().list(), { skills: [], diagnostics: [] });
  const registry = f.registry([source]);
  const result = await registry.list();
  assert.deepEqual(result, {
    skills: [
      {
        name: 'alpha',
        description: '发现摘要',
        sourceId: 'global',
        reference: { sourceId: 'global', name: 'alpha' },
      },
    ],
    diagnostics: [],
  });
  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.equal(JSON.stringify(result).includes(directory), false);
  await assert.rejects(registry.load({ name: 'nested' }), hasCode('SKILL_NOT_FOUND', 404));
  await assert.rejects(registry.load({ name: 'secret' }), hasCode('SKILL_NOT_FOUND', 404));
});

test('正式 YAML 扩展字段与折叠 description 可用，发现结果没有附带 Markdown', async (t) => {
  const f = await fixture(t);
  const source = await f.root();
  const content =
    '---\nname: standard\ndescription: >-\n  first line\n  second line\nlicense: MIT\ncompatibility: node\nmetadata:\n  author: example\nallowed-tools: Read Bash\n---\n# Private instructions';
  await f.skill(source, 'standard', content);
  const registry = f.registry([source]);
  const { skills, diagnostics } = await registry.list();
  assert.equal(skills[0].description, 'first line second line');
  assert.deepEqual(Object.keys(skills[0]).sort(), ['description', 'name', 'reference', 'sourceId']);
  assert.deepEqual(diagnostics, []);
  assert.equal((await registry.load(skills[0].reference)).content, content);
});

test('load 保留完整原文、返回目录与精确字节指纹；每次读取最新文件', async (t) => {
  const f = await fixture(t);
  const source = await f.root();
  const content = `\uFEFF${skillText('alpha', '读取技能', '# 第一版\n').replaceAll('\n', '\r\n')}`;
  const directory = await f.skill(source, 'alpha', content);
  const registry = f.registry([source]);
  const loaded = await registry.load({ name: 'alpha' });
  assert.deepEqual(loaded, {
    name: 'alpha',
    description: '读取技能',
    sourceId: 'global',
    content,
    resourceBase: { kind: 'directory', path: await realpath(directory) },
    fingerprint: fingerprint(Buffer.from(content)),
  });
  assert.equal(
    (await registry.load({ name: 'alpha', sourceId: 'global' })).fingerprint,
    loaded.fingerprint,
  );
  const replacement = skillText('alpha', '读取技能', '# 第二版\n正文变更而元数据不变。');
  await writeFile(path.join(directory, 'SKILL.md.next'), replacement);
  await rename(path.join(directory, 'SKILL.md.next'), path.join(directory, 'SKILL.md'));
  const changed = await registry.load({ name: 'alpha' });
  assert.equal(changed.content, replacement);
  assert.equal(changed.fingerprint, fingerprint(replacement));
  assert.notEqual(changed.fingerprint, loaded.fingerprint);
  assert.equal((await registry.list()).skills[0].description, '读取技能');
});

test('资源仅按需读取 UTF-8 文本，指纹刷新，脚本按普通文本处理', async (t) => {
  const f = await fixture(t);
  const source = await f.root();
  const directory = await f.skill(source);
  await mkdir(path.join(directory, 'references/deeper'), { recursive: true });
  await mkdir(path.join(directory, 'scripts'));
  const resource = '\uFEFF# 参考\r\n中文、emoji 🧩\n';
  await writeFile(path.join(directory, 'references/deeper/guide.md'), resource);
  const marker = path.join(f.temporary, 'should-not-exist');
  const script = `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'executed');`;
  await writeFile(path.join(directory, 'scripts/run.mjs'), script);
  const registry = f.registry([source]);
  assert.deepEqual(
    await registry.readResource({ name: 'alpha', path: 'references/deeper/guide.md' }),
    {
      path: 'references/deeper/guide.md',
      text: resource,
      fingerprint: fingerprint(resource),
    },
  );
  assert.equal(
    (await registry.readResource({ name: 'alpha', path: 'scripts/run.mjs' })).text,
    script,
  );
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  const loaded = await registry.load({ name: 'alpha' });
  const raw = await registry.readResource({ name: 'alpha', path: 'SKILL.md' });
  assert.equal(raw.fingerprint, loaded.fingerprint);
  assert.equal(raw.text, loaded.content);
  await writeFile(path.join(directory, 'references/deeper/guide.md'), '新资源');
  assert.equal(
    (await registry.readResource({ name: 'alpha', path: 'references/deeper/guide.md' }))
      .fingerprint,
    fingerprint('新资源'),
  );
});

test('projectId 对发现、load、资源和重名解析均施加来源可见性', async (t) => {
  const f = await fixture(t);
  const global = await f.root();
  const projectA = { ...(await f.root('project-a')), projectId: 'a' };
  const projectB = { ...(await f.root('project-b')), projectId: 'b' };
  await f.skill(global, 'common');
  const privateDirectory = await f.skill(projectA, 'private');
  await f.skill(projectB, 'private');
  await writeFile(path.join(privateDirectory, 'note.txt'), 'project-a-only');
  const registry = f.registry([global, projectA, projectB]);
  assert.deepEqual(
    (await registry.list()).skills.map((skill) => skill.name),
    ['common'],
  );
  assert.deepEqual(
    (await registry.list({ projectId: 'a' })).skills.map((skill) => skill.sourceId),
    ['global', 'project-a'],
  );
  assert.equal(
    (await registry.load({ name: 'private' }, { projectId: 'a' })).sourceId,
    'project-a',
  );
  assert.equal(
    (await registry.load({ name: 'private' }, { projectId: 'b' })).sourceId,
    'project-b',
  );
  for (const context of [{}, { projectId: 'b' }]) {
    await assert.rejects(
      registry.load({ name: 'private', sourceId: 'project-a' }, context),
      hasCode('SKILL_NOT_FOUND'),
    );
    await assert.rejects(
      registry.readResource({ name: 'private', sourceId: 'project-a', path: 'note.txt' }, context),
      hasCode('SKILL_NOT_FOUND'),
    );
  }
  assert.equal(
    (await registry.readResource({ name: 'private', path: 'note.txt' }, { projectId: 'a' })).text,
    'project-a-only',
  );
  projectA.projectId = 'changed-after-construction';
  projectA.directory = f.temporary;
  assert.equal(
    (await registry.load({ name: 'private' }, { projectId: 'a' })).sourceId,
    'project-a',
  );
});

test('同名技能保留两个 reference，未指定来源时精确报 SKILL_AMBIGUOUS', async (t) => {
  const f = await fixture(t);
  const first = await f.root('first');
  const second = await f.root('second');
  await f.skill(first, 'alpha', skillText('alpha', '第一来源'));
  await f.skill(second, 'alpha', skillText('alpha', '第二来源'));
  const registry = f.registry([first, second]);
  assert.deepEqual(
    (await registry.list()).skills.map((skill) => skill.reference),
    [
      { name: 'alpha', sourceId: 'first' },
      { name: 'alpha', sourceId: 'second' },
    ],
  );
  await assert.rejects(registry.load({ name: 'alpha' }), (error) => {
    hasCode('SKILL_AMBIGUOUS', 409)(error);
    assert.deepEqual(error.details.sourceIds, ['first', 'second']);
    return true;
  });
  await assert.rejects(
    registry.readResource({ name: 'alpha', path: 'SKILL.md' }),
    hasCode('SKILL_AMBIGUOUS'),
  );
  assert.equal(
    (await registry.load({ name: 'alpha', sourceId: 'second' })).description,
    '第二来源',
  );
  // An invalid colliding SKILL.md is not silently shadowed by a valid source.
  await writeFile(path.join(second.directory, 'alpha/SKILL.md'), 'invalid');
  assert.equal((await registry.list()).skills.length, 1);
  await assert.rejects(registry.load({ name: 'alpha' }), hasCode('SKILL_AMBIGUOUS'));
  await assert.rejects(
    registry.load({ name: 'alpha', sourceId: 'second' }),
    hasCode('SKILL_INVALID_METADATA'),
  );
});

test('目录发现后元数据失效、文件删除或目录变更，load 和资源重新校验', async (t) => {
  const f = await fixture(t);
  const source = await f.root();
  const directory = await f.skill(source);
  await writeFile(path.join(directory, 'note.txt'), 'resource');
  const registry = f.registry([source]);
  const { reference } = (await registry.list()).skills[0];
  await writeFile(path.join(directory, 'SKILL.md'), skillText('another-name'));
  await assert.rejects(registry.load(reference), hasCode('SKILL_INVALID_METADATA'));
  await assert.rejects(
    registry.readResource({ ...reference, path: 'note.txt' }),
    hasCode('SKILL_INVALID_METADATA'),
  );
  assert.equal((await registry.list()).diagnostics[0].code, 'SKILL_INVALID_METADATA');
  await rm(path.join(directory, 'SKILL.md'));
  await assert.rejects(registry.load(reference), hasCode('SKILL_NOT_FOUND'));
  assert.deepEqual(await registry.list(), { skills: [], diagnostics: [] });
  await rm(directory, { recursive: true });
  await writeFile(directory, 'not a directory');
  await assert.rejects(registry.load(reference), hasCode('SKILL_INVALID_FILE_TYPE'));
});

test('缺失或错误类型的来源只产生 diagnostics，隐藏的来源不产生 diagnostics', async (t) => {
  const f = await fixture(t);
  const source = await f.root();
  await f.skill(source);
  const missing = { id: 'missing', directory: path.join(f.temporary, 'does-not-exist') };
  const file = { id: 'file', directory: path.join(f.temporary, 'file') };
  await writeFile(file.directory, 'not a source directory');
  const hidden = { id: 'hidden', directory: missing.directory, projectId: 'secret-project' };
  const registry = f.registry([source, missing, file, hidden]);
  const result = await registry.list();
  assert.equal(result.skills.length, 1);
  assert.deepEqual(
    result.diagnostics.map((item) => [item.sourceId, item.code]),
    [
      ['file', 'SKILL_INVALID_FILE_TYPE'],
      ['missing', 'SKILL_SOURCE_UNAVAILABLE'],
    ],
  );
  const absentRegistry = f.registry([missing]);
  await assert.rejects(absentRegistry.load({ name: 'alpha' }), hasCode('SKILL_NOT_FOUND'));
});

test('无效 YAML、tags、anchors、aliases 与元数据被跳过并提供 diagnostics，显式 load 严格报错', async (t) => {
  const cases = [
    ['missing frontmatter', 'alpha', 'name: alpha\ndescription: missing', 'SKILL_INVALID_METADATA'],
    [
      'missing closing marker',
      'alpha',
      '---\nname: alpha\ndescription: missing\n',
      'SKILL_INVALID_METADATA',
    ],
    [
      'duplicate key',
      'alpha',
      'name: alpha\nname: alpha\ndescription: duplicate',
      'SKILL_INVALID_YAML',
    ],
    [
      'nested duplicate key',
      'alpha',
      'name: alpha\ndescription: nested\nmetadata: { x: one, x: two }',
      'SKILL_INVALID_YAML',
    ],
    ['unknown tag', 'alpha', 'name: alpha\ndescription: !malicious tagged', 'SKILL_INVALID_YAML'],
    ['built-in tag', 'alpha', 'name: alpha\ndescription: !!str tagged', 'SKILL_INVALID_YAML'],
    [
      'javascript tag',
      'alpha',
      'name: alpha\ndescription: !!js/function function(){}',
      'SKILL_INVALID_YAML',
    ],
    [
      'anchor and alias',
      'alpha',
      'name: alpha\ndescription: &d example\nmetadata: { repeated: *d }',
      'SKILL_INVALID_YAML',
    ],
    [
      'unused anchor',
      'alpha',
      'name: alpha\ndescription: example\nmetadata: &d example',
      'SKILL_INVALID_YAML',
    ],
    [
      'recursive alias',
      'alpha',
      'name: alpha\ndescription: example\nmetadata: &d [*d]',
      'SKILL_INVALID_YAML',
    ],
    ['unresolved alias', 'alpha', 'name: alpha\ndescription: *missing', 'SKILL_INVALID_YAML'],
    ['sequence root', 'alpha', '- name: alpha\n- description: sequence', 'SKILL_INVALID_YAML'],
    ['broken YAML', 'alpha', 'name: [alpha\ndescription: broken', 'SKILL_INVALID_YAML'],
    ['missing description', 'alpha', 'name: alpha', 'SKILL_INVALID_METADATA'],
    ['numeric description', 'alpha', 'name: alpha\ndescription: 123', 'SKILL_INVALID_METADATA'],
    ['empty description', 'alpha', 'name: alpha\ndescription: ""', 'SKILL_INVALID_METADATA'],
    [
      'whitespace description',
      'alpha',
      'name: alpha\ndescription: "   "',
      'SKILL_INVALID_METADATA',
    ],
    ['description sequence', 'alpha', 'name: alpha\ndescription: [a, b]', 'SKILL_INVALID_METADATA'],
    [
      'description too long',
      'alpha',
      `name: alpha\ndescription: ${'x'.repeat(1025)}`,
      'SKILL_INVALID_METADATA',
    ],
    [
      'description too many Unicode characters',
      'alpha',
      `name: alpha\ndescription: ${'🧠'.repeat(1025)}`,
      'SKILL_INVALID_METADATA',
    ],
    [
      'mismatched directory',
      'alpha',
      'name: beta\ndescription: mismatch',
      'SKILL_INVALID_METADATA',
    ],
    ['uppercase name', 'Alpha', 'name: Alpha\ndescription: uppercase', 'SKILL_INVALID_METADATA'],
    ['non-ASCII name', '中文', 'name: 中文\ndescription: unicode', 'SKILL_INVALID_METADATA'],
    [
      'underscore name',
      'alpha_beta',
      'name: alpha_beta\ndescription: underscore',
      'SKILL_INVALID_METADATA',
    ],
    [
      'consecutive hyphens',
      'alpha--beta',
      'name: alpha--beta\ndescription: consecutive',
      'SKILL_INVALID_METADATA',
    ],
    ['leading hyphen', '-alpha', 'name: -alpha\ndescription: leading', 'SKILL_INVALID_METADATA'],
    ['trailing hyphen', 'alpha-', 'name: alpha-\ndescription: trailing', 'SKILL_INVALID_METADATA'],
    [
      'long name',
      'a'.repeat(65),
      `name: ${'a'.repeat(65)}\ndescription: long`,
      'SKILL_INVALID_METADATA',
    ],
  ];
  for (const [label, name, yaml, code] of cases) {
    await t.test(label, async (subtest) => {
      const f = await fixture(subtest);
      const source = await f.root();
      const content =
        label.startsWith('missing frontmatter') || label.startsWith('missing closing')
          ? yaml
          : `---\n${yaml}\n---\n# private body`;
      await f.skill(source, name, content);
      const registry = f.registry([source]);
      const result = await registry.list();
      assert.deepEqual(result.skills, []);
      assert.equal(result.diagnostics.length, 1);
      assert.equal(result.diagnostics[0].code, code);
      assert.equal(result.diagnostics[0].name, name);
      assert.equal(JSON.stringify(result).includes('# private body'), false);
      if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) && name.length <= 64) {
        await assert.rejects(registry.load({ name, sourceId: source.id }), hasCode(code));
      }
    });
  }
});

test('名称 1/64 字符、数字、单连字符和 description 1024 字符边界可用', async (t) => {
  const f = await fixture(t);
  const source = await f.root();
  const names = ['0', '1-a-2', 'a'.repeat(64)];
  for (const name of names) {
    await f.skill(source, name, skillText(name, (name === '0' ? '🧠' : 'x').repeat(1024)));
  }
  const registry = f.registry([source]);
  assert.equal((await registry.list()).skills.length, names.length);
  for (const name of names) {
    assert.equal(Array.from((await registry.load({ name })).description).length, 1024);
  }
});

test('读取大小按字节限制，恰好到上限可用，超大技能跳过且资源严格报错', async (t) => {
  const f = await fixture(t);
  const source = await f.root();
  const maxBytes = 128;
  const base = skillText('exact', 'limit', '');
  const exact = base + 'x'.repeat(maxBytes - Buffer.byteLength(base));
  const directory = await f.skill(source, 'exact', exact);
  await f.skill(source, 'oversized', skillText('oversized', 'large', 'x'.repeat(maxBytes)));
  await writeFile(path.join(directory, 'exact.txt'), 'x'.repeat(maxBytes));
  await writeFile(path.join(directory, 'large.txt'), '中'.repeat(maxBytes / 2));
  const registry = f.registry([source], { maxBytes });
  const result = await registry.list();
  assert.deepEqual(
    result.skills.map((skill) => skill.name),
    ['exact'],
  );
  assert.equal(result.diagnostics[0].code, 'SKILL_TOO_LARGE');
  assert.equal((await registry.load({ name: 'exact' })).content, exact);
  await assert.rejects(registry.load({ name: 'oversized' }), hasCode('SKILL_TOO_LARGE', 413));
  assert.equal(
    (await registry.readResource({ name: 'exact', path: 'exact.txt' })).text.length,
    maxBytes,
  );
  await assert.rejects(
    registry.readResource({ name: 'exact', path: 'large.txt' }),
    hasCode('SKILL_TOO_LARGE'),
  );
});

test('无效 UTF-8 与二进制控制字符在技能和资源读取时均报错', async (t) => {
  const f = await fixture(t);
  const source = await f.root();
  const directory = await f.skill(source);
  await f.skill(
    source,
    'broken-utf8',
    Buffer.concat([Buffer.from(skillText('broken-utf8')), Buffer.from([0xc3, 0x28])]),
  );
  await f.skill(source, 'binary-text', `${skillText('binary-text')}\0binary`);
  await writeFile(path.join(directory, 'broken.txt'), Buffer.from([0xff, 0xfe]));
  await writeFile(path.join(directory, 'binary.txt'), Buffer.from([0x61, 0, 0x62]));
  const registry = f.registry([source]);
  const result = await registry.list();
  assert.deepEqual(
    result.skills.map((skill) => skill.name),
    ['alpha'],
  );
  assert.deepEqual(
    result.diagnostics.map((item) => item.code),
    ['SKILL_INVALID_TEXT', 'SKILL_INVALID_UTF8'],
  );
  await assert.rejects(registry.load({ name: 'broken-utf8' }), hasCode('SKILL_INVALID_UTF8', 422));
  await assert.rejects(registry.load({ name: 'binary-text' }), hasCode('SKILL_INVALID_TEXT', 422));
  await assert.rejects(
    registry.readResource({ name: 'alpha', path: 'broken.txt' }),
    hasCode('SKILL_INVALID_UTF8'),
  );
  await assert.rejects(
    registry.readResource({ name: 'alpha', path: 'binary.txt' }),
    hasCode('SKILL_INVALID_TEXT'),
  );
});

test('maxEntries 限制实际目录条目遍历，load 不依赖截断的发现结果', async (t) => {
  const f = await fixture(t);
  const source = await f.root();
  const second = await f.root('second');
  for (const name of ['alpha', 'beta', 'gamma', 'delta']) await f.skill(source, name);
  await f.skill(second, 'epsilon');
  const registry = f.registry([source, second], { maxEntries: 2 });
  const result = await registry.list();
  assert.equal(result.skills.length, 2);
  assert.ok(result.diagnostics.some((item) => item.code === 'SKILL_ENTRY_LIMIT'));
  assert.equal((await registry.load({ name: 'gamma' })).name, 'gamma');
  assert.equal((await registry.load({ name: 'epsilon', sourceId: 'second' })).sourceId, 'second');
  const filesSource = await f.root('files');
  await writeFile(path.join(filesSource.directory, 'a.txt'), 'ignored');
  await writeFile(path.join(filesSource.directory, 'b.txt'), 'ignored');
  await f.skill(filesSource, 'alpha');
  const bounded = await f.registry([filesSource], { maxEntries: 1 }).list();
  assert.ok(bounded.skills.length <= 1);
  assert.equal(bounded.diagnostics[0].code, 'SKILL_ENTRY_LIMIT');
});

test('相对路径、父目录、绝对路径、Windows 路径和空组件的穿越输入被拦截', async (t) => {
  const f = await fixture(t);
  const source = await f.root();
  await f.skill(source);
  await writeFile(path.join(source.directory, 'outside.txt'), 'OUTSIDE-SECRET');
  const registry = f.registry([source]);
  const invalid = [
    '',
    '.',
    '..',
    '../outside.txt',
    'references/../../outside.txt',
    '/etc/passwd',
    path.join(source.directory, 'outside.txt'),
    '\\outside.txt',
    'C:\\outside.txt',
    'C:outside.txt',
    'references\\outside.txt',
    'references//note.txt',
    './note.txt',
    'references/.',
    'references/',
    'a\0b',
    'a\nb',
    'a'.repeat(4097),
  ];
  for (const resourcePath of invalid) {
    await assert.rejects(
      registry.readResource({ name: 'alpha', path: resourcePath }),
      hasCode('SKILL_PATH_INVALID', 400),
      JSON.stringify(resourcePath),
    );
  }
  await assert.rejects(
    registry.readResource({ name: 'alpha', path: 'missing.txt' }),
    hasCode('SKILL_NOT_FOUND'),
  );
  for (const name of ['', '../outside', '/root', 'Alpha', 'a--b', 'a'.repeat(65)]) {
    await assert.rejects(registry.load({ name }), hasCode('SKILL_INVALID_REFERENCE'));
  }
  await assert.rejects(
    registry.load({ name: 'alpha', sourceId: 'unknown' }),
    hasCode('SKILL_NOT_FOUND'),
  );
});

test('来源、技能目录、SKILL.md、资源及资源中间目录的符号链接都被检查', async (t) => {
  const f = await fixture(t);
  const source = await f.root();
  const external = await f.root('external');
  const outside = await f.skill(external, 'linked-skill');
  const directory = await f.skill(source);
  await writeFile(path.join(outside, 'secret.txt'), 'OUTSIDE-SECRET');
  await writeFile(path.join(directory, 'inside.txt'), 'inside');
  await symlink(external.directory, path.join(f.temporary, 'linked-root'), 'dir');
  await symlink(outside, path.join(source.directory, 'linked-skill'), 'dir');
  const linkedFileDirectory = path.join(source.directory, 'linked-file');
  await mkdir(linkedFileDirectory);
  await symlink(path.join(outside, 'SKILL.md'), path.join(linkedFileDirectory, 'SKILL.md'));
  await symlink(path.join(outside, 'secret.txt'), path.join(directory, 'outside-link.txt'));
  await symlink(path.join(directory, 'inside.txt'), path.join(directory, 'inside-link.txt'));
  await symlink(outside, path.join(directory, 'references'), 'dir');
  const registry = f.registry([source]);
  const result = await registry.list();
  assert.deepEqual(
    result.skills.map((skill) => skill.name),
    ['alpha'],
  );
  assert.deepEqual(
    result.diagnostics.map((item) => item.code),
    ['SKILL_SYMLINK', 'SKILL_SYMLINK'],
  );
  for (const name of ['linked-file', 'linked-skill']) {
    await assert.rejects(registry.load({ name, sourceId: source.id }), hasCode('SKILL_SYMLINK'));
  }
  for (const resourcePath of ['outside-link.txt', 'inside-link.txt', 'references/secret.txt']) {
    await assert.rejects(
      registry.readResource({ name: 'alpha', path: resourcePath }),
      hasCode('SKILL_SYMLINK'),
    );
  }
  const linkedRoot = f.registry([
    { id: 'linked', directory: path.join(f.temporary, 'linked-root') },
  ]);
  assert.equal((await linkedRoot.list()).diagnostics[0].code, 'SKILL_SYMLINK');
  await assert.rejects(
    linkedRoot.load({ name: 'linked-skill', sourceId: 'linked' }),
    hasCode('SKILL_SYMLINK'),
  );
});

test('发现后替换技能目录或 SKILL.md 为符号链接，load 不沿旧快照读取', async (t) => {
  const f = await fixture(t);
  const source = await f.root();
  const external = await f.root('external');
  const directory = await f.skill(source);
  const outside = await f.skill(external, 'alpha');
  const registry = f.registry([source]);
  const ref = (await registry.list()).skills[0].reference;
  await rm(path.join(directory, 'SKILL.md'));
  await symlink(path.join(outside, 'SKILL.md'), path.join(directory, 'SKILL.md'));
  await assert.rejects(registry.load(ref), hasCode('SKILL_SYMLINK'));
  await rm(directory, { recursive: true });
  await symlink(outside, directory, 'dir');
  await assert.rejects(registry.load(ref), hasCode('SKILL_SYMLINK'));
});

test(
  '目录与 FIFO 等特殊文件类型被排除，不打开无限读取源',
  { skip: process.platform === 'win32' },
  async (t) => {
    const f = await fixture(t);
    const source = await f.root();
    const directory = await f.skill(source);
    await mkdir(path.join(directory, 'resource-dir'));
    const directorySkill = path.join(source.directory, 'directory-file');
    await mkdir(path.join(directorySkill, 'SKILL.md'), { recursive: true });
    const fifoSkill = path.join(source.directory, 'fifo-file');
    await mkdir(fifoSkill);
    for (const target of [path.join(fifoSkill, 'SKILL.md'), path.join(directory, 'fifo.txt')]) {
      const result = spawnSync('mkfifo', [target], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
    }
    await symlink('/dev/zero', path.join(directory, 'infinite.txt'));
    const registry = f.registry([source]);
    const result = await registry.list();
    assert.deepEqual(
      result.skills.map((skill) => skill.name),
      ['alpha'],
    );
    assert.deepEqual(
      result.diagnostics.map((item) => item.code),
      ['SKILL_INVALID_FILE_TYPE', 'SKILL_INVALID_FILE_TYPE'],
    );
    await assert.rejects(
      registry.load({ name: 'fifo-file', sourceId: source.id }),
      hasCode('SKILL_INVALID_FILE_TYPE'),
    );
    for (const resourcePath of ['resource-dir', 'fifo.txt']) {
      await assert.rejects(
        registry.readResource({ name: 'alpha', path: resourcePath }),
        hasCode('SKILL_INVALID_FILE_TYPE'),
      );
    }
    await assert.rejects(
      registry.readResource({ name: 'alpha', path: 'infinite.txt' }),
      hasCode('SKILL_SYMLINK'),
    );
  },
);

test('预先取消和 I/O 期间取消保留 signal.reason，取消不会被转换为 diagnostics', async (t) => {
  const f = await fixture(t);
  const source = await f.root();
  const directory = await f.skill(source);
  await writeFile(path.join(directory, 'note.txt'), 'text');
  const registry = f.registry([source]);
  const operations = [
    (signal) => registry.list({ signal }),
    (signal) => registry.load({ name: 'alpha' }, { signal }),
    (signal) => registry.readResource({ name: 'alpha', path: 'note.txt' }, { signal }),
  ];
  for (const operation of operations) {
    for (const preAborted of [true, false]) {
      const controller = new AbortController();
      const reason = new Error(`cancel-${preAborted}`);
      if (preAborted) controller.abort(reason);
      const pending = operation(controller.signal);
      if (!preAborted) controller.abort(reason);
      await assert.rejects(pending, (error) => error === reason);
    }
  }
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(registry.list({ signal: controller.signal }), { name: 'AbortError' });
  assert.equal((await registry.list()).skills.length, 1);
});

test('构造参数校验、重复来源 ID 与可幂等 close', async (t) => {
  const f = await fixture(t);
  const source = await f.root();
  for (const options of [
    { roots: null },
    { maxBytes: 0 },
    { maxBytes: -1 },
    { maxBytes: 1.5 },
    { maxEntries: 0 },
    { maxEntries: Infinity },
    { roots: [{}] },
    { roots: [source, { ...source }] },
    { roots: [{ ...source, projectId: 1 }] },
    { roots: [{ ...source, directory: '\0' }] },
  ]) {
    assert.throws(() => new SkillRegistry(options), hasCode('SKILL_INVALID_CONFIG', 400));
  }
  const registry = f.registry([source]);
  await registry.close();
  await registry.close();
  assert.deepEqual(await registry.list(), { skills: [], diagnostics: [] });
});
