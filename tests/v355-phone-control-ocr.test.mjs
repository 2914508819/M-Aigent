// 3.5.5: Skydive 借架构一期（DeepSeek 路线）—
// (1) 「允许操作手机」总闸默认关，宿主侧强制拒绝所有手机操作类
//     能力（含 root，防绕过），只读观察不受影响；
// (2) 定位模式三档滑动开关 控件树 | 自动（默认） | OCR识别；
// (3) ML Kit 中文 OCR（bundled 离线）定位兜底，找不到如实报错。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (p) => readFile(new URL(`../${p}`, import.meta.url), 'utf8');
const host = (name) => read(`android/app/src/main/java/com/maigent/host/${name}`);

test('总闸默认关，Prefs 持久化', async () => {
  const prefs = await host('Prefs.kt');
  assert.match(prefs, /getBoolean\("phone_control_enabled", false\)/);
  assert.match(prefs, /fun setPhoneControlEnabled/);
});

test('定位模式三档，默认自动', async () => {
  const prefs = await host('Prefs.kt');
  assert.match(prefs, /LOCATE_TREE = 0/);
  assert.match(prefs, /LOCATE_AUTO = 1/);
  assert.match(prefs, /LOCATE_OCR = 2/);
  assert.match(prefs, /getInt\("locate_mode", LOCATE_AUTO\)/);
});

test('phoneOps 覆盖点按/滑动/输入/按键/启动/root/虚拟屏动作', async () => {
  const caps = await host('Capabilities.kt');
  for (const id of [
    'host.ui.tap',
    'host.ui.swipe',
    'host.ui.input',
    'host.ui.key',
    'host.app.launch',
    'host.root.exec',
    'host.vscreen.tap',
    'host.vscreen.type',
    'host.vscreen.launch',
  ])
    assert.ok(caps.includes(`"${id}"`), id);
  const phoneOps = caps.slice(caps.indexOf('val phoneOps'));
  // Read-only looking must stay outside the gate.
  for (const id of ['host.ui.dump', 'host.ui.screenshot', 'host.ui.ocr', 'host.ui.locate'])
    assert.ok(!phoneOps.includes(`"${id}"`), id);
});

test('桥 invoke 总闸拦截在分发之前，health 暴露开关真相', async () => {
  const bridge = await host('BridgeServer.kt');
  assert.match(bridge, /capability in Capabilities\.phoneOps/);
  assert.match(bridge, /PHONE_CONTROL_DISABLED/);
  assert.ok(bridge.indexOf('PHONE_CONTROL_DISABLED') < bridge.indexOf('return when (capability)'));
  assert.match(bridge, /put\("phoneControlEnabled", Prefs\.phoneControlEnabled\(context\)\)/);
  assert.match(bridge, /put\("locateMode", Prefs\.locateMode\(context\)\)/);
});

test('ML Kit 中文 OCR 走下载组件，不进 APK（3.5.6）', async () => {
  const gradle = await read('android/app/build.gradle.kts');
  assert.ok(!gradle.includes('implementation("com.google.mlkit'));
  const comps = await host('Components.kt');
  assert.match(comps, /"mlkit-ocr-arm64\.zip"/);
  const ocr = await host('OcrEngine.kt');
  assert.match(ocr, /DexClassLoader/);
  assert.match(ocr, /OCR_COMPONENT_MISSING/);
  assert.ok(!ocr.includes('import com.google.mlkit'));
  assert.match(ocr, /fun match\(/);
  // Honest miss: no invented coordinates.
  assert.match(ocr, /firstOrNull\(\)\?\.second/);
});

test('定位链路按档位：控件树不跑 OCR，OCR档不查树，自动兜底', async () => {
  const svc = await host('HostAccessibilityService.kt');
  assert.match(svc, /fun locateByText\(text: String, mode: Int\)/);
  assert.match(svc, /mode == Prefs\.LOCATE_TREE/);
  assert.match(svc, /mode != Prefs\.LOCATE_OCR/);
  assert.match(svc, /LOCATE_NOT_FOUND/);
  assert.match(svc, /fun tapByTextLocate/);
});

test('设置页：总闸开关 + 三档选择器（3.5.9 三按钮）', async () => {
  const main = await host('MainActivity.kt');
  assert.match(main, /允许操作手机/);
  assert.match(main, /Prefs\.setPhoneControlEnabled/);
  assert.match(main, /listOf\("控件树", "自动", "OCR识别"\)/);
  assert.match(main, /locateButtonRow/);
  assert.doesNotMatch(main, /SeekBar/);
  assert.match(main, /Prefs\.setLocateMode/);
});

test('Node 工具：host_ocr/host_locate 注册，总闸语义进描述，岛上看屏幕', async () => {
  const bridge = await read('apps/core/own-bridge.mjs');
  assert.match(bridge, /capability: 'host\.ui\.ocr'/);
  assert.match(bridge, /tool: 'host_ocr'/);
  assert.match(bridge, /capability: 'host\.ui\.locate'/);
  assert.match(bridge, /tool: 'host_locate'/);
  assert.match(bridge, /PHONE_CONTROL_DISABLED/);
  const bg = await read('apps/server/background-tasks.mjs');
  assert.match(bg, /'host_ocr',/);
  assert.match(bg, /'host_locate',/);
});

test('版本单一源 3.6.8 / versionCode 365', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.version, '3.6.8');
  const gradle = await read('android/app/build.gradle.kts');
  assert.match(gradle, /versionCode = 368/);
  assert.match(gradle, /versionName = "3\.6\.8"/);
  const components = await host('Components.kt');
  assert.match(components, /APP_VERSION = "3\.6\.8"/);
});
