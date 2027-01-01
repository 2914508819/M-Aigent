// 3.5.6: ML Kit OCR 改走既有下载组件通道（主人原话「当然是走下载
// 组件通道呀，我前面那些库不都是安装后下载组件」）— APK 回到小包，
// 组件未下载时 host_ocr/host_locate 如实报错，不假装能用。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (p) => readFile(new URL(`../${p}`, import.meta.url), 'utf8');
const host = (name) => read(`android/app/src/main/java/com/maigent/host/${name}`);

test('OCR 是可选下载组件，与 Node/Magpie 同通道', async () => {
  const comps = await host('Components.kt');
  assert.match(comps, /Spec\("ocr", "ML Kit 中文 OCR \(arm64\)", "mlkit-ocr-arm64\.zip"/);
  assert.match(comps, /"ocr" -> ocrDir\(context\)/);
  // Android 14 W^X: payload read-only before DexClassLoader.
  assert.match(comps, /ocrPayload\(context\)\.setReadOnly\(\)/);
  const prep = await read('android/scripts/prepare-components.mjs');
  assert.match(prep, /mlkit-ocr-arm64\.zip/);
});

test('APK 内无 ML Kit：无 gradle 依赖、无清单条目、无静态 import', async () => {
  const gradle = await read('android/app/build.gradle.kts');
  assert.ok(!gradle.includes('implementation("com.google.mlkit'));
  const manifest = await read('android/app/src/main/AndroidManifest.xml');
  assert.ok(!manifest.includes('android:name="com.google.mlkit'));
  assert.ok(!manifest.includes('@integer/google_play_services_version'));
  const ocr = await host('OcrEngine.kt');
  assert.ok(!ocr.includes('import com.google'));
  assert.match(ocr, /DexClassLoader/);
  assert.match(ocr, /addAssetPath/);
  assert.match(ocr, /initializeIfNeeded/);
});

test('组件未下载如实报错，health 暴露就绪真相', async () => {
  const ocr = await host('OcrEngine.kt');
  assert.match(ocr, /OCR_COMPONENT_MISSING/);
  assert.match(ocr, /拉取组件/);
  assert.match(ocr, /fun componentReady/);
  const bridge = await host('BridgeServer.kt');
  assert.match(bridge, /put\("ocrComponentReady", OcrEngine\.componentReady\(context\)\)/);
  const own = await read('apps/core/own-bridge.mjs');
  assert.match(own, /OCR_COMPONENT_MISSING/);
});

test('两开关语义不变：总闸默认关、三档默认自动', async () => {
  const prefs = await host('Prefs.kt');
  assert.match(prefs, /getBoolean\("phone_control_enabled", false\)/);
  assert.match(prefs, /getInt\("locate_mode", LOCATE_AUTO\)/);
});

test('版本单一源 3.6.8 / versionCode 365', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.version, '3.7.8');
  const gradle = await read('android/app/build.gradle.kts');
  assert.match(gradle, /versionCode = 378/);
  assert.match(gradle, /versionName = "3\.7\.8"/);
  const manifest = await read('android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /android:versionCode=\"378\"/);
  assert.match(manifest, /android:versionName="3\.7\.8"/);
  const comps = await host('Components.kt');
  assert.match(comps, /APP_VERSION = "3\.7\.8"/);
});
