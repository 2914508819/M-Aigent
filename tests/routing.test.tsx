import { JSDOM } from 'jsdom';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { readFileSync } from 'node:fs';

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
Object.defineProperty(dom.window, 'matchMedia', { value: media, configurable: true, writable: true });
Object.defineProperty(globalThis, 'matchMedia', { value: media, configurable: true, writable: true });
dom.window.HTMLElement.prototype.scrollIntoView = () => {};

const { render, cleanup, act, getQueriesForElement } = await import('@testing-library/react');
const userEvent = (await import('@testing-library/user-event')).default;
// isolation:'none' runs both .tsx suites in one process; the
// library's `screen` binds to the document present at first
// import, so query the current document.body dynamically.
const screen: any = new Proxy(
  {},
  { get: (_target, prop) => (getQueriesForElement(document.body) as any)[prop] },
);
const { RoutingPage } = await import('../apps/web/src/pages/Routing');

afterEach(() => cleanup());

test('路由页直接全幅内嵌 Magpie，无页签、标题说明和新标签链接', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('<html></html>', { status: 200 });
  try {
    await act(async () => {
      render(<RoutingPage />);
    });
    const frame = document.querySelector('iframe.routing-magpie-frame');
    assert.ok(frame, '应直接渲染 Magpie iframe');
    assert.equal(frame.getAttribute('src'), '/magpie/');
    assert.equal(screen.queryByRole('tablist'), null);
    assert.equal(screen.queryByRole('tabpanel'), null);
    for (const label of ['供应商', '用量', '脱敏', '插件', '设置', '完整 Magpie', '新标签打开']) {
      assert.equal(screen.queryByText(label, { exact: true }), null, label);
    }
    assert.equal(document.querySelector('.page-container'), null);
    assert.equal(document.querySelector('.full-magpie-bar'), null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Magpie iframe 加载失败时给简短提示并可重试', async () => {
  const user = userEvent.setup({ document: dom.window.document });
  const originalFetch = globalThis.fetch;
  let reachable = false;
  globalThis.fetch = async () =>
    new Response(reachable ? '<html></html>' : 'unavailable', {
      status: reachable ? 200 : 503,
    });
  try {
    await act(async () => {
      render(<RoutingPage />);
    });
    await act(async () => {});
    assert.ok(screen.getByText('Magpie 界面加载失败。', { exact: true }));
    reachable = true;
    await user.click(screen.getByRole('button', { name: '重试', exact: true }));
    const retried = document.querySelector('iframe.routing-magpie-frame');
    assert.ok(retried, '重试后应重新渲染 iframe');
    assert.equal(retried.getAttribute('src'), '/magpie/');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('路由页高度链不被移动端样式打断，iframe 铺满内容区', () => {
  const css = readFileSync(new URL('../apps/web/src/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.routing-main \{[^}]*display: flex;[^}]*flex-direction: column;/s);
  assert.match(css, /\.routing-page \{[^}]*flex: 1;[^}]*height: 100%;[^}]*min-height: 0;/s);
  assert.match(css, /\.routing-magpie-frame \{[^}]*height: 100%;[^}]*min-height: 0;/s);
  assert.doesNotMatch(css, /\.routing-page \{[^}]*height: auto;/s);
  // Floating frosted pill menu at every resolution, content kept clear of it.
  assert.match(css, /\.floating-nav \{[^}]*position: fixed;[^}]*border-radius: 999px;/s);
  assert.match(css, /\.floating-nav \{[^}]*backdrop-filter: blur\(18px\) saturate\(1\.5\);/s);
  assert.match(
    css,
    /\.floating-nav \{[^}]*bottom: calc\(13px \+ env\(safe-area-inset-bottom\)\);/s,
  );
  assert.match(css, /\.routing-main \{[^}]*padding-bottom: var\(--floating-nav-space\);/s);
  assert.match(
    css,
    /\.composer-area \{[^}]*padding-bottom: calc\(10px \+ var\(--floating-nav-space\)\);/s,
  );
  assert.doesNotMatch(css, /\.mobile-nav/);
  // UI scale via CSS variables / root font size, default one notch smaller.
  assert.match(css, /--ui-scale: 0\.9;/);
  assert.match(css, /:root\[data-ui-scale='standard'\] \{[^}]*--ui-scale: 1;/s);
  assert.match(css, /:root\[data-ui-scale='large'\] \{[^}]*--ui-scale: 1\.1;/s);
  assert.match(css, /font-size: calc\(16px \* var\(--ui-scale\)\);/);
  assert.doesNotMatch(css, /\.app-shell[^}]*transform: scale\(/s);
});
