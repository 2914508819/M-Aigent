import { test, expect, type Page, type Locator } from '@playwright/test';
import {
  disconnectedGateway,
  type GatewayStatus,
  type GatewayUsage,
} from '../../apps/web/src/gateway-runtime';

async function watchGatewayBoundary(page: Page, baseURL: string) {
  const origin = new URL(baseURL).origin;
  const requests: { url: string; method: string }[] = [];
  const mutations: { url: string; method: string }[] = [];
  const directRequests: string[] = [];
  const isDirect = (url: URL) =>
    (['http:', 'https:'].includes(url.protocol) && url.origin !== origin) ||
    /^\/(?:v1(?:\/|$)|api\/(?:providers?|plugins|masking|groups)(?:\/|$))/.test(url.pathname);
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/model-gateway'))
      requests.push({ url: request.url(), method: request.method() });
    if (url.pathname.startsWith('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(request.method()))
      mutations.push({ url: request.url(), method: request.method() });
    if (isDirect(url)) directRequests.push(request.url());
  });
  await page.route(isDirect, (route) => route.abort('blockedbyclient'));
  return { origin, requests, directRequests, mutations };
}

async function browserStorage(page: Page) {
  return page.evaluate(() => ({
    local: Object.entries(localStorage).sort(([left], [right]) => left.localeCompare(right)),
    session: Object.entries(sessionStorage).sort(([left], [right]) => left.localeCompare(right)),
  }));
}

async function navigate(page: Page, label: string) {
  const mobile = page.viewportSize()!.width <= 760;
  await page
    .getByRole('navigation', { name: mobile ? '移动端导航' : '主导航', exact: true })
    .getByRole('button', { name: new RegExp(`^${label}`) })
    .click();
}
async function openProjects(page: Page) {
  if (page.viewportSize()!.width <= 760)
    await page.getByRole('button', { name: '展开导航', exact: true }).click();
}

async function expectFeatureChrome(page: Page, name: '状态' | '工具' | '路由' | '设置') {
  const content = page.locator('#main-content > .page-container');
  await expect(content.getByRole('heading', { name, level: 1, exact: true })).toHaveClass(
    /\bsr-only\b/,
  );
  await expect(content.locator('h1')).toHaveCount(1);
  await expect(content.locator('.page-heading, .tools-banner, .eyebrow')).toHaveCount(0);
  await expect(content).not.toContainText(
    /每件事，都心中有数。|让能力，自然接入。|让合适的模型，有序相遇。|按你的习惯，刚刚好。/,
  );
  const firstContent = content.locator(':scope > :not(h1.sr-only)').first();
  if (name === '设置') {
    await expect(firstContent).toHaveClass(/\bsettings-section\b/);
    await expect(content.locator('.settings-section-heading p')).toHaveCount(0);
    await expect(content.getByText('偏好保存在此浏览器', { exact: true })).toBeVisible();
    return;
  }
  await expect(firstContent).toHaveClass(/\bpage-toolbar\b/);
  await expect(firstContent).toHaveCSS('flex-wrap', 'wrap');
  await expect(
    firstContent.getByRole('tablist', { name: `${name}分类`, exact: true }),
  ).toBeVisible();
  if (name === '工具') {
    await expect(
      firstContent.getByRole('button', { name: '添加MCP 服务', exact: true }),
    ).toBeVisible();
  } else {
    await expect(
      firstContent.getByText(name === '状态' ? '演示数据' : 'Magpie 未接入', { exact: true }),
    ).toBeVisible();
  }
}

async function expectSelectedButton(list: Locator, selected: Locator) {
  await expect(list.getByRole('tab', { selected: true })).toHaveCount(1);
  await expect(list.locator('.tab.active')).toHaveCount(1);
  await expect(selected).toHaveAttribute('aria-selected', 'true');
  await expect(selected).toHaveClass(/\bactive\b/);
  const styles = await selected.evaluate((element) => {
    const style = getComputedStyle(element);
    const other = element.parentElement!.querySelector('[role="tab"][aria-selected="false"]')!;
    return {
      radius: parseFloat(style.borderTopLeftRadius),
      background: style.backgroundColor,
      inactiveBackground: getComputedStyle(other).backgroundColor,
      borders: [
        style.borderTopWidth,
        style.borderRightWidth,
        style.borderBottomWidth,
        style.borderLeftWidth,
      ],
      after: getComputedStyle(element, '::after').content,
    };
  });
  expect(styles.radius).toBeGreaterThan(0);
  expect(styles.background).not.toBe('rgba(0, 0, 0, 0)');
  expect(styles.background).not.toBe(styles.inactiveBackground);
  expect(styles.borders.every((border) => parseFloat(border) > 0)).toBe(true);
  expect(['none', 'normal']).toContain(styles.after);
}

test('首页三个四字入口、简洁状态与自适应无横向溢出', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/');
  await expect(
    page.getByRole('heading', { name: '开始对话', level: 1, exact: true }),
  ).toBeVisible();
  await expect(
    page.locator('.welcome-visual, .welcome-description, .build-note, .eyebrow'),
  ).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '把想法，交给可能。', exact: true })).toHaveCount(
    0,
  );
  await expect(page.getByText('从想法，到你的日常', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '原型说明', exact: true })).toHaveCount(1);
  await expect(page.getByRole('button', { name: '原型说明', exact: true })).toBeVisible();
  await expect(page.locator('.welcome-footnote')).toContainText('新建会话使用');
  await expect(page.locator('.welcome-footnote')).toContainText('新建项目会创建独立目录');
  await expect(page.getByRole('textbox', { name: '消息内容', exact: true })).toBeVisible();
  await expect(page.getByText('会话保存在服务端', { exact: true })).toBeVisible();
  await expect(page.getByText(/尚无可用模型|模型列表不可用|读取模型中/)).toBeVisible();
  await expect(page.locator('.preview-indicator')).toHaveText('已连接');
  await expect(page.locator('.migration-notice, .legacy-chat-note')).toHaveCount(0);
  await expect(page.getByText('模型待接入', { exact: true })).toHaveCount(0);
  await expect(page.locator('.suggestion-card strong')).toHaveText([
    '新建项目',
    '新建会话',
    '继续推进',
  ]);
  await expect(
    page.getByRole('button', { name: '在 root 目录新建会话', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeDisabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});

test('项目目录校验、新建、消息回执与刷新恢复', async ({ page }) => {
  await page.goto('/');
  await openProjects(page);
  await page.getByRole('button', { name: '添加项目', exact: true }).click();
  await page.getByLabel('项目名称', { exact: true }).fill('../outside');
  await page.getByRole('button', { name: '创建项目并开始对话', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('名称');
  await page.getByLabel('项目名称', { exact: true }).fill('测试新项目');
  await page.getByRole('button', { name: '创建项目并开始对话', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('项目目录已就绪');
  await page
    .getByRole('textbox', { name: '消息内容' })
    .fill('这是一条测试消息 <script>test</script>');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(page.getByText('存储回执', { exact: true })).toBeVisible();
  await expect(page.getByText('服务端已保存', { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/尚未调用 AI、读取附件或启动任务/)).toBeVisible();
  await expect(
    page.getByText('这是一条测试消息 <script>test</script>', { exact: true }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByText('这是一条测试消息 <script>test</script>', { exact: true }),
  ).toBeVisible();
  const directory = await page.evaluate(() => {
    const s = JSON.parse(localStorage.getItem('m-aigent.ui-preview.v1')!);
    return s.projects.find((p: { id: string }) => p.id === s.activeProjectId).directory;
  });
  const { rootDirectory } = await (await page.request.get('/api/health')).json();
  expect(directory.startsWith(`${rootDirectory}/`)).toBe(true);
  expect(directory).toMatch(/测试新项目(?:-\d+)?$/);
});

test('清空浏览器缓存并刷新后，服务端会话与消息仍可恢复且没有重复', async ({ page }) => {
  await page.goto('/');
  await openProjects(page);
  await page.getByRole('button', { name: '添加项目', exact: true }).click();
  const name = `跨浏览器恢复-${test.info().project.name}`;
  await page.getByLabel('项目名称', { exact: true }).fill(name);
  await page.getByRole('button', { name: '创建项目并开始对话', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('项目目录已就绪');
  const text = `清缓存仍保留这条消息-${test.info().project.name}`;
  await page.getByRole('textbox', { name: '消息内容' }).fill(text);
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  const message = page
    .locator('.messages article')
    .filter({ has: page.getByText(text, { exact: true }) });
  await expect(message.getByText('服务端已保存', { exact: true })).toBeVisible();
  const saved = await page.evaluate(() => {
    const state = JSON.parse(localStorage.getItem('m-aigent.ui-preview.v1')!);
    return { projectId: state.activeProjectId, conversationId: state.activeConversationId };
  });
  const response = await page.request.get(
    `/api/conversations/${encodeURIComponent(saved.conversationId)}`,
  );
  expect(response.ok()).toBe(true);
  const { conversation: before } = await response.json();
  expect(before.projectId).toBe(saved.projectId);
  expect(before.messages.filter((item: { role: string }) => item.role === 'user')).toHaveLength(1);
  expect(before.messages.filter((item: { kind: string }) => item.kind === 'receipt')).toHaveLength(
    1,
  );
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.reload();
  await openProjects(page);
  await page.getByRole('button', { name, exact: true }).click();
  await expect(page.getByText(text, { exact: true })).toBeVisible();
  await expect(message.getByText('服务端已保存', { exact: true })).toBeVisible();
  await expect(page.getByText('存储回执', { exact: true })).toHaveCount(1);
  const afterResponse = await page.request.get(
    `/api/conversations/${encodeURIComponent(saved.conversationId)}`,
  );
  expect(afterResponse.ok()).toBe(true);
  const { conversation: after } = await afterResponse.json();
  expect(after).toEqual(before);
  expect(
    await page.evaluate(() => {
      const state = JSON.parse(localStorage.getItem('m-aigent.ui-preview.v1')!);
      return state.projects
        .find((project: { id: string }) => project.id === state.activeProjectId)
        .conversations.find((chat: { id: string }) => chat.id === state.activeConversationId)
        .storage;
    }),
  ).toBe('server');
});

test('状态顶栏、演示授权、设备规划及记忆增删', async ({ page }) => {
  await page.goto('/');
  await navigate(page, '状态');
  await expectFeatureChrome(page, '状态');
  await expect(page.getByRole('tab', { name: /^任务/ })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('button', { name: '暂停演示 构思我的专属助手' }).click();
  await expect(page.getByRole('button', { name: '继续演示 构思我的专属助手' })).toBeVisible();
  await page.getByRole('tab', { name: '授权', exact: true }).click();
  const control = page.getByRole('switch', { name: '命令执行演示授权' });
  await control.click();
  await expect(control).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('tab', { name: '设备', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Linux 工作节点', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: '记忆', exact: true }).click();
  await page.getByRole('button', { name: '添加记忆', exact: true }).click();
  await page.getByLabel('记忆标题', { exact: true }).fill('测试偏好');
  await page.getByLabel('记忆内容', { exact: true }).fill('喜欢干净的界面');
  await page.getByRole('button', { name: '保存到本地', exact: true }).click();
  await expect(page.getByRole('heading', { name: '测试偏好', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '移除记忆 测试偏好', exact: true }).click();
  await expect(page.getByRole('heading', { name: '测试偏好', exact: true })).toHaveCount(0);
});

test('工具分类、配置草稿与 URL 校验，不发起真实工具请求', async ({ page }) => {
  await page.goto('/');
  await navigate(page, '工具');
  await expectFeatureChrome(page, '工具');
  await expect(page.getByText('配置示例，尚未绑定后端工具目录。', { exact: true })).toBeVisible();
  await expect(
    page
      .locator('.tool-card .badge')
      .filter({ hasText: /^未接入$/ })
      .first(),
  ).toBeVisible();
  await page.getByRole('button', { name: '添加MCP 服务', exact: true }).click();
  await page.getByLabel('显示名称', { exact: true }).fill('我的测试服务');
  await page.getByLabel('启动命令（仅作为文本保存）', { exact: true }).fill('node mock-server.mjs');
  await page.getByRole('button', { name: '保存配置示例', exact: true }).click();
  await expect(page.getByRole('heading', { name: '我的测试服务', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: /^HTTP API/ }).click();
  await page.getByRole('button', { name: '添加HTTP API', exact: true }).click();
  await page.getByLabel('显示名称', { exact: true }).fill('测试接口');
  await page.getByLabel('服务地址', { exact: true }).fill('file:///etc/passwd');
  await page.getByRole('button', { name: '保存配置示例', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('http://');
  await page.getByLabel('服务地址', { exact: true }).fill('https://example.com/api');
  await page.getByRole('button', { name: '保存配置示例', exact: true }).click();
  await expect(page.getByRole('heading', { name: '测试接口', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: /^脚本/ }).click();
  await expect(page.getByRole('heading', { name: '项目脚本', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: /^内置能力/ }).click();
  await expect(page.getByRole('heading', { name: '记忆管理', exact: true })).toBeVisible();
});

test('浅深主题的状态和工具分类采用实底圆角按钮，切换后仅一项选中', async ({ page }) => {
  await page.goto('/');
  for (const theme of ['明亮', '深色']) {
    await navigate(page, '设置');
    await page.getByRole('radio', { name: theme, exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute(
      'data-theme',
      theme === '深色' ? 'dark' : 'light',
    );
    await navigate(page, '状态');
    const status = page.getByRole('tablist', { name: '状态分类', exact: true });
    for (const label of [/^任务/, /^授权$/, /^设备$/, /^记忆$/]) {
      const tab = status.getByRole('tab', { name: label });
      await tab.click();
      await expectSelectedButton(status, tab);
    }
    await navigate(page, '工具');
    const tools = page.getByRole('tablist', { name: '工具分类', exact: true });
    for (const label of [/^MCP/, /^HTTP API/, /^脚本/, /^内置能力/]) {
      const tab = tools.getByRole('tab', { name: label });
      await tab.click();
      await expectSelectedButton(tools, tab);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  }
});

test('本地记录提示收敛为只读入口，迁移仍在设置中显式确认', async ({ page }) => {
  await page.goto('/');
  await openProjects(page);
  await page.getByRole('button', { name: '日常灵感', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '消息内容', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeDisabled();
  await expect(page.locator('.migration-notice, .legacy-chat-note')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '查看迁移', exact: true })).toHaveCount(0);
  const manage = page.getByRole('button', { name: '在设置中管理旧会话', exact: true });
  await expect(manage).toHaveText('只读记录');
  await manage.click();
  await expectFeatureChrome(page, '设置');
  await expect(page.getByRole('button', { name: '迁移旧对话', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('路由页直接全幅内嵌 Magpie 原生界面，无页签栏且窄屏不溢出', async ({ page }) => {
  await page.goto('/');
  await navigate(page, '路由');
  await expectFeatureChrome(page, '路由');
  const frame = page.locator('iframe.routing-magpie-frame');
  await expect(frame).toHaveCount(1);
  await expect(frame).toHaveAttribute('src', '/magpie/');
  await expect(page.getByRole('tablist', { name: '路由分类', exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const heights = await page.evaluate(() => {
    const main = document.querySelector('main.routing-main')!.getBoundingClientRect();
    const frame = document.querySelector('iframe.routing-magpie-frame')!.getBoundingClientRect();
    return { main: main.height, frame: frame.height, frameBottom: frame.bottom, mainBottom: main.bottom };
  });
  expect(Math.abs(heights.frame - heights.main)).toBeLessThanOrEqual(1);
  expect(Math.abs(heights.frameBottom - heights.mainBottom)).toBeLessThanOrEqual(1);
});

test('主题、紧凑布局、数据导出与重置确认', async ({ page }) => {
  await page.goto('/');
  await navigate(page, '设置');
  await expectFeatureChrome(page, '设置');
  await page.getByRole('radio', { name: '深色', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.getByRole('switch', { name: '紧凑布局', exact: true }).click();
  await expect(page.locator('.app-shell')).toHaveClass(/is-compact/);
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出数据', exact: true }).click();
  expect((await download).suggestedFilename()).toBe('m-aigent-ui-preview.json');
  await page.getByRole('button', { name: '重置演示', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('button', { name: '确认重置演示', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
});

test('损坏的浏览器缓存可恢复，不使页面白屏', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('m-aigent.ui-preview.v1', '{broken-json'));
  await page.goto('/');
  await expect(
    page.getByRole('heading', { name: '开始对话', level: 1, exact: true }),
  ).toBeVisible();
});
