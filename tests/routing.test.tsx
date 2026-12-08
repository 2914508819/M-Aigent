import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost:4173/routing',
  pretendToBeVisual: true,
});
for (const key of [
  'window',
  'document',
  'HTMLElement',
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'Node',
  'Event',
  'MouseEvent',
  'KeyboardEvent',
  'MutationObserver',
  'getComputedStyle',
  'localStorage',
  'sessionStorage',
  'location',
]) {
  Object.defineProperty(globalThis, key, {
    value: (dom.window as any)[key],
    configurable: true,
    writable: true,
  });
}
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
  value: true,
  configurable: true,
  writable: true,
});
const media = () => ({
  matches: false,
  media: '',
  onchange: null,
  addListener() {},
  removeListener() {},
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent() {
    return true;
  },
});
Object.defineProperty(dom.window, 'matchMedia', { value: media });
Object.defineProperty(globalThis, 'matchMedia', { value: media });
dom.window.HTMLElement.prototype.scrollIntoView = () => {};

const { render, screen, within, cleanup, act, waitFor } = await import('@testing-library/react');
const userEvent = (await import('@testing-library/user-event')).default;
const { RoutingPage } = await import('../apps/web/src/pages/Routing');
const { disconnectedGateway } = await import('../apps/web/src/gateway-runtime');

type User = ReturnType<typeof userEvent.setup>;
const TAB_NAMES = ['供应商', '用量', '脱敏', '插件', '设置', '完整 Magpie'] as const;
type TabName = (typeof TAB_NAMES)[number];
const originalFetch = globalThis.fetch;
let requests: { url: string; method: string }[] = [];
let initialLocalStorage: [string, string | null][] = [];
let initialSessionStorage: [string, string | null][] = [];

function storageSnapshot(storage: Storage): [string, string | null][] {
  return Array.from({ length: storage.length }, (_, index) => {
    const key = storage.key(index)!;
    return [key, storage.getItem(key)] as [string, string | null];
  }).sort(([left], [right]) => left.localeCompare(right));
}

beforeEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  // Existing unrelated browser state must survive every local-only editor action.
  localStorage.setItem('routing-test-existing-preference', 'keep-local');
  sessionStorage.setItem('routing-test-existing-session', 'keep-session');
  initialLocalStorage = storageSnapshot(localStorage);
  initialSessionStorage = storageSnapshot(sessionStorage);
  requests = [];
  globalThis.fetch = async (input, options) => {
    const request = input instanceof Request ? input : null;
    requests.push({
      url: request?.url ?? String(input),
      method: options?.method ?? request?.method ?? 'GET',
    });
    // A default, unadapted page must not reach a live server or receive fake success.
    return new Response(JSON.stringify({ error: 'Magpie 未接入' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    });
  };
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  assert.deepEqual(requests, [], '无适配的 RoutingPage 不应请求或写入远端服务');
  assert.deepEqual(storageSnapshot(localStorage), initialLocalStorage, '草稿不得写入本地持久配置');
  assert.deepEqual(storageSnapshot(sessionStorage), initialSessionStorage, '草稿不得写入会话存储');
});

async function start() {
  const user = userEvent.setup({ document: dom.window.document });
  await act(async () => {
    render(<RoutingPage />);
  });
  return user;
}

function activePanel(name: TabName) {
  const list = screen.getByRole('tablist');
  const selected = within(list).getByRole('tab', { name, exact: true, selected: true });
  assert.equal(within(list).getAllByRole('tab', { selected: true }).length, 1);
  for (const tab of within(list).getAllByRole('tab')) {
    assert.equal(tab.getAttribute('aria-selected'), tab === selected ? 'true' : 'false');
  }
  const panel = screen.getByRole('tabpanel', { name, exact: true });
  assert.equal(panel.getAttribute('aria-label'), name);
  assert.equal(screen.getAllByRole('tabpanel').length, 1, '只展示当前页签的面板');
  return panel;
}

async function switchTab(user: User, name: TabName) {
  await user.click(within(screen.getByRole('tablist')).getByRole('tab', { name, exact: true }));
  return activePanel(name);
}

function assertNotConnected() {
  assert.ok(screen.getAllByText('Magpie 未接入', { exact: true }).length > 0);
  assert.equal(screen.queryByText(/^(?:已连接|连接成功|Magpie 已连接|Magpie 连接成功)$/), null);
}

function assertToolsAreSeparate(panel: HTMLElement) {
  assert.equal(within(panel).queryByRole('tab', { name: /^MCP/ }), null);
  assert.equal(within(panel).queryByRole('tab', { name: /^HTTP API/ }), null);
  assert.equal(within(panel).queryByRole('button', { name: '添加MCP 服务', exact: true }), null);
  assert.equal(within(panel).queryByRole('button', { name: '添加HTTP API', exact: true }), null);
  assert.equal(within(panel).queryByRole('button', { name: '保存配置示例', exact: true }), null);
  assert.equal(
    within(panel).queryByRole('textbox', { name: '启动命令（仅作为文本保存）', exact: true }),
    null,
  );
}

test('路由无参渲染精确展示六个页签，默认供应商且面板同名', async () => {
  await start();
  const list = screen.getByRole('tablist');
  const tabs = within(list).getAllByRole('tab');
  assert.equal(tabs.length, TAB_NAMES.length);
  TAB_NAMES.forEach((name, index) => {
    assert.equal(within(list).getByRole('tab', { name, exact: true }), tabs[index]);
  });
  const heading = screen.getByRole('heading', { name: '路由', level: 1, exact: true });
  assert.ok(heading.classList.contains('sr-only'));
  assert.equal(heading.closest('.routing-page')?.querySelectorAll('h1').length, 1);
  const toolbar = list.closest<HTMLElement>('.page-toolbar');
  assert.ok(toolbar);
  assert.ok(within(toolbar).getByText('Magpie 未接入', { exact: true }));
  activePanel('供应商');
  assertNotConnected();
});

test('六页签可切换，当前选中项与可访问面板名称一致且始终明确未接入', async () => {
  const user = await start();
  for (const name of [...TAB_NAMES.slice(1), '供应商'] as TabName[]) {
    await switchTab(user, name);
    assertNotConnected();
  }
});

test('六面板移除标语和简介，目录卡工具栏保留添加、候选与时间范围操作', async () => {
  const user = await start();
  const removedCopy: Record<TabName, [string, string]> = {
    供应商: ['模型连接，都在这里。', '供应商与模型交给网关管理，保持一个清楚的入口。'],
    用量: ['每一次调用，都心中有数。', '请求、Token 与费用，从 Magpie 的真实记录读取。'],
    脱敏: ['发出去之前，留一点分寸。', '在网关侧处理需要隐藏的内容，规则与效果清楚可见。'],
    插件: ['为网关，接入更多可能。', '管理 Magpie 的模型供应商与网关扩展。'],
    设置: ['连接清楚，使用从容。', '这里管理模型网关，不改变 M·Aigent 的全局偏好。'],
    '完整 Magpie': ['完整版 Magpie 原生界面', '账号池、供应商全部字段'],
  };
  const actions: Partial<Record<TabName, string[]>> = {
    供应商: ['添加供应商', '编辑候选顺序'],
    脱敏: ['添加脱敏规则'],
    插件: ['安装插件'],
  };
  for (const name of TAB_NAMES) {
    const panel = await switchTab(user, name);
    const view = within(panel);
    assert.equal(panel.querySelector('.gateway-section-heading'), null);
    for (const text of removedCopy[name]) {
      if (name === '完整 Magpie')
        assert.ok(panel.textContent?.includes(text), `完整 Magpie 面板应说明${text}`);
      else assert.equal(view.queryByText(text, { exact: true }), null);
    }
    if (name === '完整 Magpie') {
      const frame = panel.querySelector('iframe.full-magpie-frame');
      assert.equal(frame?.getAttribute('src'), '/magpie/');
      assert.equal(frame?.getAttribute('title'), '完整 Magpie 界面');
    }
    for (const label of actions[name] ?? []) {
      const button = view.getByRole('button', { name: label, exact: true });
      const toolbar = button.closest('.gateway-card-toolbar');
      assert.ok(toolbar, `${label}应位于卡片工具栏`);
      assert.ok(toolbar.closest('.gateway-card'), `${label}应保留在对应目录卡内`);
      assert.equal((button as HTMLButtonElement).disabled, false);
    }
    if (name === '用量') {
      const range = view.getByRole('group', { name: '统计范围', exact: true });
      const toolbar = range.closest('.gateway-card-toolbar');
      assert.ok(toolbar, '时间范围应位于用量卡工具栏');
      assert.ok(toolbar.closest('.gateway-card'));
      for (const label of ['近 7 天', '近 30 天', '今日']) {
        const selected = within(range).getByRole('button', { name: label, exact: true });
        await user.click(selected);
        for (const button of within(range).getAllByRole('button')) {
          assert.equal(button.getAttribute('aria-pressed'), button === selected ? 'true' : 'false');
        }
        assert.ok(view.getByRole('heading', { name: '等待第一份用量记录', exact: true }));
      }
    }
    assertNotConnected();
  }
});

for (const dismiss of ['取消', '关闭弹窗']) {
  test(`添加供应商展示必填配置，${dismiss}后没有已保存供应商`, async () => {
    const user = await start();
    const panel = activePanel('供应商');
    await user.click(within(panel).getByRole('button', { name: '添加供应商', exact: true }));
    const dialog = screen.getByRole('dialog', { name: '添加供应商', exact: true });
    const name = within(dialog).getByRole('textbox', { name: '供应商名称', exact: true });
    assert.ok(within(dialog).getByRole('combobox', { name: '协议', exact: true }));
    const endpoint = within(dialog).getByRole('textbox', { name: '服务地址', exact: true });
    const draftName = `仅编辑未保存的供应商-${dismiss}`;
    await user.type(name, draftName);
    await user.type(endpoint, 'https://gateway.example.test/v1');
    const save = within(dialog).getByRole('button', {
      name: '保存到 Magpie',
      exact: true,
    }) as HTMLButtonElement;
    assert.equal(save.disabled, true, '缺少管理适配时不得真正保存供应商');
    await user.click(save);
    assert.ok(screen.getByRole('dialog', { name: '添加供应商', exact: true }));
    await user.click(within(dialog).getByRole('button', { name: dismiss, exact: true }));
    assert.equal(screen.queryByRole('dialog'), null);
    assert.equal(within(activePanel('供应商')).queryByText(draftName, { exact: true }), null);
    assertNotConnected();
  });
}

test('供应商草稿检查报告缺名称和非法地址，有效格式仍未提交且保存禁用', async () => {
  const user = await start();
  await user.click(
    within(activePanel('供应商')).getByRole('button', { name: '添加供应商', exact: true }),
  );
  const dialog = screen.getByRole('dialog', { name: '添加供应商', exact: true });
  const view = within(dialog);
  const name = view.getByRole('textbox', { name: '供应商名称', exact: true });
  const endpoint = view.getByRole('textbox', { name: '服务地址', exact: true });
  const check = view.getByRole('button', { name: '检查草稿格式', exact: true });
  const save = view.getByRole('button', {
    name: '保存到 Magpie',
    exact: true,
  }) as HTMLButtonElement;
  assert.equal(save.disabled, true);

  await user.type(endpoint, 'https://gateway.example.test/v1');
  await user.click(check);
  assert.match(view.getByRole('alert').textContent ?? '', /供应商名称/);

  const draftName = '仅校验未提交的供应商';
  await user.type(name, draftName);
  await user.clear(endpoint);
  await user.type(endpoint, 'file:///tmp/not-a-gateway');
  await user.click(check);
  assert.match(view.getByRole('alert').textContent ?? '', /http:\/\/.*https:\/\//);

  await user.clear(endpoint);
  await user.type(endpoint, 'https://gateway.example.test/v1');
  await user.selectOptions(view.getByRole('combobox', { name: '协议', exact: true }), 'responses');
  await user.type(
    view.getByRole('textbox', { name: '模型 ID', exact: true }),
    'draft/model-one\ndraft/model-two',
  );
  await user.click(check);
  assert.equal(view.queryByRole('alert'), null);
  assert.equal(view.getByRole('status').textContent, '草稿格式有效；尚未提交到 Magpie。');
  assert.equal(save.disabled, true, '本地格式有效不会启用远端保存');
  await user.click(save);
  assert.ok(screen.getByRole('dialog', { name: '添加供应商', exact: true }));
  await user.click(view.getByRole('button', { name: '取消', exact: true }));
  assert.equal(within(activePanel('供应商')).queryByText(draftName, { exact: true }), null);
  assertNotConnected();
});

test('候选顺序草稿可添加、移动、去重、移除及固定指定，关闭后不保留', async () => {
  const user = await start();
  await user.click(
    within(activePanel('供应商')).getByRole('button', { name: '编辑候选顺序', exact: true }),
  );
  const dialog = screen.getByRole('dialog', { name: '编辑候选顺序', exact: true });
  const view = within(dialog);
  const strategy = view.getByRole('combobox', {
    name: '选择方式',
    exact: true,
  }) as HTMLSelectElement;
  const input = view.getByRole('textbox', { name: '候选模型 ID', exact: true });
  const add = view.getByRole('button', { name: '添加候选', exact: true });
  function assertOrder(expected: string[]) {
    const items = within(
      view.getByRole('list', { name: '候选顺序草稿', exact: true }),
    ).queryAllByRole('listitem');
    assert.equal(items.length, expected.length);
    expected.forEach((id, index) => {
      assert.ok(within(items[index]).getByText(id, { exact: true }));
    });
  }
  assert.equal(strategy.value, 'order');
  assertOrder([]);
  for (const id of ['a/one', 'b/two']) {
    await user.clear(input);
    await user.type(input, id);
    await user.click(add);
  }
  assertOrder(['a/one', 'b/two']);
  assert.equal(
    (view.getByRole('button', { name: '上移 a/one', exact: true }) as HTMLButtonElement).disabled,
    true,
  );
  assert.equal(
    (view.getByRole('button', { name: '下移 b/two', exact: true }) as HTMLButtonElement).disabled,
    true,
  );
  await user.click(view.getByRole('button', { name: '上移 b/two', exact: true }));
  assertOrder(['b/two', 'a/one']);
  await user.click(view.getByRole('button', { name: '下移 b/two', exact: true }));
  assertOrder(['a/one', 'b/two']);

  await user.type(input, 'a/one');
  await user.click(add);
  assert.match(view.getByRole('alert').textContent ?? '', /候选已经在列表中/);
  assertOrder(['a/one', 'b/two']);
  await user.click(view.getByRole('button', { name: '移除 a/one', exact: true }));
  assert.equal(view.queryByRole('alert'), null);
  assertOrder(['b/two']);

  await user.selectOptions(strategy, 'manual');
  assert.equal(strategy.value, 'manual');
  assert.ok(view.getByText('固定指定不自动切换到其他候选。', { exact: true }));
  const save = view.getByRole('button', {
    name: '保存到 Magpie',
    exact: true,
  }) as HTMLButtonElement;
  assert.equal(save.disabled, true);
  await user.click(save);
  assert.ok(screen.getByRole('dialog', { name: '编辑候选顺序', exact: true }));
  await user.click(view.getByRole('button', { name: '关闭弹窗', exact: true }));
  assert.equal(screen.queryByRole('dialog'), null);
  await user.click(
    within(activePanel('供应商')).getByRole('button', { name: '编辑候选顺序', exact: true }),
  );
  const reopened = within(screen.getByRole('dialog', { name: '编辑候选顺序', exact: true }));
  assert.equal(
    within(reopened.getByRole('list', { name: '候选顺序草稿', exact: true })).queryAllByRole(
      'listitem',
    ).length,
    0,
  );
  assert.equal(
    (reopened.getByRole('textbox', { name: '候选模型 ID', exact: true }) as HTMLInputElement).value,
    '',
  );
  assert.equal(
    (reopened.getByRole('combobox', { name: '选择方式', exact: true }) as HTMLSelectElement).value,
    'order',
  );
  assertNotConnected();
});

test('用量展示未知指标和空态，不伪造 token、费用或成功请求', async () => {
  const user = await start();
  const panel = await switchTab(user, '用量');
  const view = within(panel);
  assert.ok(view.getAllByText('—', { exact: true }).length >= 2, '未知用量和费用使用破折号');
  assert.ok(view.getByRole('heading', { name: /(?:等待|暂无|尚无).*用量(?:记录|数据)/ }));
  assert.equal(view.queryByText(/^(?:调用成功|请求成功|成功)$/), null);
  assert.doesNotMatch(panel.textContent ?? '', /\d[\d,.]*\s*(?:[kmb]\s*)?tokens?\b/i);
  assert.doesNotMatch(panel.textContent ?? '', /(?:[¥￥$]\s*\d|\d[\d,.]*\s*(?:USD|CNY|元))/i);
  assertNotConnected();
});

test('脱敏是独立路由面板，可编辑真实 kind/prefix 草稿但未接入时不得保存', async () => {
  const user = await start();
  const panel = await switchTab(user, '脱敏');
  assertToolsAreSeparate(panel);
  await user.click(within(panel).getByRole('button', { name: '添加脱敏规则', exact: true }));
  const dialog = screen.getByRole('dialog', { name: '添加脱敏规则', exact: true });
  const kind = within(dialog).getByLabelText('内容类型', { exact: true }) as HTMLInputElement;
  assert.equal(kind.value, 'CUSTOM');
  await user.type(
    within(dialog).getByRole('textbox', { name: '匹配前缀', exact: true }),
    'local_draft_',
  );
  const save = within(dialog).getByRole('button', {
    name: '保存到 Magpie',
    exact: true,
  }) as HTMLButtonElement;
  assert.equal(save.disabled, true);
  await user.click(save);
  assert.ok(screen.getByRole('dialog', { name: '添加脱敏规则', exact: true }));
  await user.click(within(dialog).getByRole('button', { name: '取消', exact: true }));
  assert.equal(screen.queryByRole('dialog'), null);
  assert.equal(within(activePanel('脱敏')).queryByText('local_draft_', { exact: true }), null);
  assertNotConnected();
});

test('脱敏只匹配至少八位 ASCII 后缀的字面前缀，不执行正则或 HTML，关闭后清空草稿', async () => {
  const user = await start();
  const panel = await switchTab(user, '脱敏');
  await user.click(within(panel).getByRole('button', { name: '添加脱敏规则', exact: true }));
  const dialog = screen.getByRole('dialog', { name: '添加脱敏规则', exact: true });
  const view = within(dialog);
  const kind = view.getByLabelText('内容类型', { exact: true }) as HTMLInputElement;
  const prefix = view.getByRole('textbox', { name: '匹配前缀', exact: true });
  const input = view.getByRole('textbox', { name: '待预览文本', exact: true });
  assert.equal(kind.value, 'CUSTOM');
  await user.type(prefix, 'a.*');
  await user.type(
    input,
    'prefix a.*abcdefgh suffix aZZabcdefgh a.*abcdefg <img src=x alt="本地预览文本">',
  );
  assert.equal(view.queryByRole('region', { name: '脱敏预览结果', exact: true }), null);
  await user.click(view.getByRole('button', { name: '本地预览', exact: true }));
  const result = view.getByRole('region', { name: '脱敏预览结果', exact: true });
  assert.ok(
    within(result).getByText(
      'prefix 【CUSTOM】 suffix aZZabcdefgh a.*abcdefg <img src=x alt="本地预览文本">',
      { exact: true },
    ),
    '字面前缀后八位 ASCII 应被遮盖，非字面匹配和七位后缀应保留',
  );
  assert.doesNotMatch(result.textContent ?? '', /a\.\*abcdefgh/);
  assert.equal(within(result).queryByRole('img'), null, '预览结果必须按文本呈现');
  assert.ok(view.getByText('仅本地前缀预览，未调用 Magpie。', { exact: true }));
  assertNotConnected();

  await user.clear(kind);
  await user.type(kind, 'API_KEY');
  await user.clear(prefix);
  await user.type(prefix, 'key_');
  await user.clear(input);
  await user.type(input, 'key_ABCd01_- key_short key_七八九十');
  await user.click(view.getByRole('button', { name: '本地预览', exact: true }));
  const updatedResult = view.getByRole('region', { name: '脱敏预览结果', exact: true });
  assert.ok(
    within(updatedResult).getByText('【API_KEY】 key_short key_七八九十', { exact: true }),
    '编辑 kind/prefix 后预览随草稿变化，_ 和 - 计入 ASCII 后缀，短文本及非 ASCII 保留',
  );
  assert.doesNotMatch(updatedResult.textContent ?? '', /key_ABCd01_-/);
  await user.click(view.getByRole('button', { name: '关闭弹窗', exact: true }));
  assert.equal(screen.queryByRole('dialog'), null);
  await user.click(
    within(activePanel('脱敏')).getByRole('button', { name: '添加脱敏规则', exact: true }),
  );
  const reopened = within(screen.getByRole('dialog', { name: '添加脱敏规则', exact: true }));
  assert.equal(
    (reopened.getByLabelText('内容类型', { exact: true }) as HTMLInputElement).value,
    'CUSTOM',
  );
  for (const name of ['匹配前缀', '待预览文本']) {
    assert.equal(
      (
        reopened.getByRole('textbox', { name, exact: true }) as
          HTMLInputElement | HTMLTextAreaElement
      ).value,
      '',
      `${name}不应在重新打开时成为已保存配置`,
    );
  }
  assert.equal(reopened.queryByRole('region', { name: '脱敏预览结果', exact: true }), null);
  assertNotConnected();
});

test('插件与 MCP 配置隔离，无适配时安装草稿不执行安装或保存', async () => {
  const user = await start();
  const panel = await switchTab(user, '插件');
  assertToolsAreSeparate(panel);
  await user.click(within(panel).getByRole('button', { name: '安装插件', exact: true }));
  const dialog = screen.getByRole('dialog', { name: '安装插件', exact: true });
  await user.type(
    within(dialog).getByRole('textbox', { name: '插件包名', exact: true }),
    '@routing-test/local-only-plugin',
  );
  const install = within(dialog).getByRole('button', {
    name: '安装到 Magpie',
    exact: true,
  }) as HTMLButtonElement;
  assert.equal(install.disabled, true);
  await user.click(install);
  assert.ok(screen.getByRole('dialog', { name: '安装插件', exact: true }));
  await user.click(within(dialog).getByRole('button', { name: '取消', exact: true }));
  assert.equal(screen.queryByRole('dialog'), null);
  assert.equal(
    within(activePanel('插件')).queryByText('@routing-test/local-only-plugin', { exact: true }),
    null,
  );
  assertNotConnected();
});

test('设置说明内置 Magpie，不提供外接地址或密钥表单', async () => {
  const user = await start();
  const panel = await switchTab(user, '设置');
  assert.ok(within(panel).getByRole('heading', { name: '内置 Magpie', exact: true }));
  assert.match(panel.textContent ?? '', /无需填写网关地址或管理密钥/);
  assert.equal(within(panel).queryByRole('textbox', { name: '网关地址', exact: true }), null);
  assert.equal(within(panel).queryByLabelText(/密钥/), null);
  const startButton = within(panel).getByRole('button', {
    name: '启动内置 Magpie',
    exact: true,
  }) as HTMLButtonElement;
  assert.equal(startButton.disabled, true, '未注入客户端的预览不得假装启动');
  assertNotConnected();
});

test('内置 Magpie 已运行时供应商、脱敏、插件与设置走真实管理读写并刷新', async () => {
  const calls: string[] = [];
  const providers: any[] = [];
  const groups: any[] = [];
  let rules: any[] = [];
  let plugins: any[] = [
    { id: '@scope/plugin', spec: '@scope/plugin', on: true, title: '示例插件', error: null },
  ];
  let settings: any = {
    theme: '',
    lang: 'zh',
    redact: false,
    redactPersonal: false,
    redactShape: false,
    hideRequestText: false,
    noStats: false,
    noUsageStats: false,
    groupSink: false,
    groupFirstToken: 20,
    groupPatience: 45,
  };
  const ready = { state: 'ready' as const, error: null };
  const client: any = {
    status: async () => {
      calls.push('status');
      return {
        ...disconnectedGateway(),
        connected: true,
        state: 'running',
        version: 'test',
        checkedAt: new Date().toISOString(),
        channels: { models: ready, usage: ready, management: ready },
        capabilities: {
          modelsRead: true,
          usageRead: true,
          providersRead: true,
          groupsRead: true,
          redactionRead: true,
          pluginsRead: true,
          write: true,
        },
      };
    },
    connect: async () => client.status(),
    disconnect: async () => disconnectedGateway(),
    models: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
    providers: async () => ({ providers: [...providers], fetchedAt: new Date().toISOString() }),
    groups: async () => ({ groups: [...groups], fetchedAt: new Date().toISOString() }),
    usage: async () => ({
      period: 'today',
      since: null,
      calls: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
      unpriced: 0,
      series: [],
      byProvider: [],
      byModel: [],
      fetchedAt: new Date().toISOString(),
      scope: 'gateway',
    }),
    saveProvider: async (value: any) => {
      calls.push('saveProvider');
      providers.push({
        id: value.id || 'live-provider',
        name: value.name,
        enabled: !value.off,
        protocols: ['chat'],
        models: value.models,
      });
      return {};
    },
    deleteProvider: async () => ({}),
    saveGroup: async () => ({}),
    deleteGroup: async () => ({}),
    settings: async () => ({
      settings: { ...settings },
      redactRules: [...rules],
      fetchedAt: new Date().toISOString(),
    }),
    saveSettings: async (value: any) => {
      calls.push('saveSettings');
      settings = { ...settings, ...value };
      return {};
    },
    saveRedactRules: async (value: any) => {
      calls.push('saveRedactRules');
      rules = value.rules;
      return {};
    },
    plugins: async () => ({ plugins: [...plugins], fetchedAt: new Date().toISOString() }),
    pluginAction: async (value: any) => {
      calls.push(`plugin:${value.action}`);
      if (value.action === 'toggle')
        plugins = plugins.map((plugin) =>
          plugin.id === value.id ? { ...plugin, on: value.on } : plugin,
        );
      return {};
    },
  };
  const user = userEvent.setup({ document: dom.window.document });
  await act(async () => {
    render(<RoutingPage modelGatewayClient={client} />);
  });
  await waitFor(() => assert.ok(screen.getByText('Magpie 运行中', { exact: true })));

  await user.click(screen.getByRole('button', { name: '添加供应商', exact: true }));
  const providerDialog = within(screen.getByRole('dialog', { name: '添加供应商', exact: true }));
  await user.type(
    providerDialog.getByRole('textbox', { name: '供应商名称', exact: true }),
    '真实供应商',
  );
  await user.type(
    providerDialog.getByRole('textbox', { name: '服务地址', exact: true }),
    'https://api.example.test/v1',
  );
  await user.type(providerDialog.getByRole('textbox', { name: '模型 ID', exact: true }), 'model-a');
  await user.click(providerDialog.getByRole('button', { name: '保存到 Magpie', exact: true }));
  await waitFor(() => assert.equal(screen.queryByRole('dialog'), null));
  await waitFor(() => assert.ok(screen.getByText('真实供应商', { exact: true })));
  assert.ok(calls.includes('saveProvider'));

  await switchTab(user, '脱敏');
  await waitFor(() =>
    assert.equal(
      (screen.getByRole('button', { name: '添加脱敏规则', exact: true }) as HTMLButtonElement)
        .disabled,
      false,
    ),
  );
  await user.click(screen.getByRole('button', { name: '添加脱敏规则', exact: true }));
  const ruleDialog = within(screen.getByRole('dialog', { name: '添加脱敏规则', exact: true }));
  await user.type(ruleDialog.getByRole('textbox', { name: '匹配前缀', exact: true }), 'test_');
  await user.click(ruleDialog.getByRole('button', { name: '保存到 Magpie', exact: true }));
  await waitFor(() => assert.equal(screen.queryByRole('dialog'), null));
  await waitFor(() => assert.ok(screen.getByText('test_', { exact: true })));
  assert.ok(calls.includes('saveRedactRules'));

  await switchTab(user, '插件');
  await waitFor(() => assert.ok(screen.getByText('示例插件', { exact: true })));
  await user.click(screen.getByRole('button', { name: '停用', exact: true }));
  await waitFor(() => assert.ok(screen.getByRole('button', { name: '启用', exact: true })));
  assert.ok(calls.includes('plugin:toggle'));

  await switchTab(user, '设置');
  const redact = await screen.findByRole('checkbox', { name: '启用脱敏', exact: true });
  await user.click(redact);
  await user.click(screen.getByRole('button', { name: '保存设置', exact: true }));
  await waitFor(() => assert.ok(calls.includes('saveSettings')));
  await waitFor(() =>
    assert.equal(
      (screen.getByRole('checkbox', { name: '启用脱敏', exact: true }) as HTMLInputElement).checked,
      true,
    ),
  );
  assert.ok(calls.filter((call) => call === 'status').length > 1, '保存后应重新读取状态');
});
