#!/usr/bin/env node
// Builds the downloadable runtime components for a GitHub Release:
//   node-runtime-arm64.zip  (libnode.so + libnodebridge.so + libc++_shared.so)
//   magpie-arm64.zip        (magpie)
//   mlkit-ocr-arm64.zip     (ML Kit 中文 OCR, via build-ocr-component.sh)
//   components.json         ({file: {size, sha256}} for in-app verification)
// Upload all three to the release tagged v<version>; the APK downloads
// from https://github.com/2914508819/M-Aigent/releases/download/v<version>/
// (configurable in-app via Prefs download_base_url).
// Since 0.2.5.0 the service code is pulled + built by the APK from a
// configurable source (git archive or the user's own server), so no
// server bundle is published here anymore. prepare-native still
// produces maigent-server.zip, which doubles as a prebuilt source
// bundle for the own-server pull source (contains dist + deps).
// Inputs default to the gitignored prepare-native outputs; override with
// JNILIBS_DIR / OUT_DIR.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const jni = process.env.JNILIBS_DIR ||
  path.join(root, 'android/app/src/main/jniLibs/arm64-v8a');
const out = process.env.OUT_DIR || path.join(root, 'android/dist-components');
fs.mkdirSync(out, { recursive: true });

function zip(files, dest) {
  const staging = fs.mkdtempSync(path.join(out, '.stage-'));
  for (const [src, name] of files) {
    if (!fs.existsSync(src)) throw new Error(`missing input: ${src}`);
    fs.copyFileSync(src, path.join(staging, name));
  }
  execFileSync('zip', ['-q', '-9', '-j', dest, ...files.map(([, n]) => path.join(staging, n))]);
  fs.rmSync(staging, { recursive: true, force: true });
}

zip(
  ['libnode.so', 'libnodebridge.so', 'libc++_shared.so'].map((n) => [path.join(jni, n), n]),
  path.join(out, 'node-runtime-arm64.zip'),
);
zip([[path.join(jni, 'libmagpie.so'), 'magpie']], path.join(out, 'magpie-arm64.zip'));

const manifest = {};
// mlkit-ocr-arm64.zip (3.5.6, optional OCR component) is built by
// scripts/build-ocr-component.sh into the same out dir; include it
// in the manifest when present so the app verifies size + SHA-256.
const names = ['node-runtime-arm64.zip', 'magpie-arm64.zip'];
if (fs.existsSync(path.join(out, 'mlkit-ocr-arm64.zip'))) names.push('mlkit-ocr-arm64.zip');
for (const name of names) {
  const file = path.join(out, name);
  const data = fs.readFileSync(file);
  manifest[name] = {
    size: data.length,
    sha256: createHash('sha256').update(data).digest('hex'),
  };
  console.log(name, `${(data.length / 1048576).toFixed(1)} MB`, manifest[name].sha256);
}
fs.writeFileSync(path.join(out, 'components.json'), JSON.stringify(manifest, null, 2));
console.log('components.json written to', out);
