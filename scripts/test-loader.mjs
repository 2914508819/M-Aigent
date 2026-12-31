// Module customization hooks for scripts/run-tests.mjs (3.6.5).
//
// Why: on Android there is no tsx (native esbuild binary), and the
// old esbuild-wasm path only bundled *.test.tsx entry files. Test
// files written in plain .mjs that import .ts/.tsx sources
// (ai-status.test.mjs -> subagent-monitor.tsx) or .ts sources with
// extensionless relative imports (domain.test.mjs ->
// conversation-runtime.ts -> './domain/project') died with
// ERR_UNKNOWN_FILE_EXTENSION / ERR_MODULE_NOT_FOUND on device
// while desktop tsx resolved them fine.
//
// These hooks give the wasm path the same reach as tsx without
// bundling (bundling would inline apps/ modules into a temp file
// under tests/ and break import.meta.url-relative root math):
//   resolve: extensionless relative/absolute specifiers and
//            .js -> .ts/.tsx probing, like a TS resolver.
//   load:    .ts/.tsx/.jsx transformed per-file by esbuild-wasm;
//            css/asset imports become empty modules (same as the
//            old bundle loaders).
// Registered by run-tests.mjs only when tsx is unavailable.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXTS = ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.cjs', '.json'];
const ASSET_RE = /\.(css|svg|png|jpe?g|gif|webp|woff2?|ttf|eot)$/;

function tryFile(candidate) {
  const options = [
    candidate,
    ...EXTS.map((ext) => candidate + ext),
    ...EXTS.map((ext) => path.join(candidate, 'index' + ext)),
  ];
  // TS convention: './foo.js' may mean foo.ts / foo.tsx on disk.
  if (/\.(js|mjs|cjs)$/.test(candidate)) {
    const stem = candidate.replace(/\.(js|mjs|cjs)$/, '');
    options.push(stem + '.ts', stem + '.tsx');
  }
  for (const option of options) {
    try {
      if (fs.statSync(option).isFile()) return option;
    } catch {
      /* next */
    }
  }
  return null;
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('.') || path.isAbsolute(specifier)) {
    const parentDir = context.parentURL
      ? path.dirname(fileURLToPath(context.parentURL))
      : root;
    const resolved = tryFile(path.resolve(parentDir, specifier));
    if (resolved) return { url: pathToFileURL(resolved).href, shortCircuit: true };
    // Fall through: Node produces its usual honest error.
    return nextResolve(specifier, context);
  }
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    // Bare-specifier fallback (3.7.5): the connector gate may run
    // a tree (--root) that has no node_modules of its own while
    // this runner's tree (the slot) has the full closure
    // installed by pull-build. Retry resolution as if imported
    // from the runner root so react/jsdom/etc. load from there
    // instead of dying with ERR_MODULE_NOT_FOUND. Only on
    // not-found; a package that exists but is broken still
    // reports its real error.
    if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    return nextResolve(specifier, {
      ...context,
      parentURL: pathToFileURL(path.join(root, 'package.json')).href,
    });
  }
}

let esbuildReady = null;
async function loadEsbuild() {
  if (!esbuildReady) {
    esbuildReady = (async () => {
      const entry = path.join(root, 'node_modules', 'esbuild-wasm', 'esm', 'browser.js');
      const wasmPath = path.join(root, 'node_modules', 'esbuild-wasm', 'esbuild.wasm');
      globalThis.self = globalThis; // browser build expects a worker-ish global
      const esbuild = await import(pathToFileURL(entry).href);
      await esbuild.initialize({
        wasmModule: await WebAssembly.compile(fs.readFileSync(wasmPath)),
        worker: false,
      });
      return esbuild;
    })();
  }
  return esbuildReady;
}

export async function load(url, context, nextLoad) {
  if (ASSET_RE.test(url)) {
    return { format: 'module', source: 'export default {};', shortCircuit: true };
  }
  if (url.endsWith('.json') && url.startsWith('file:')) {
    // TS sources import package.json without import attributes;
    // tsx/esbuild bundling handled that, plain Node does not.
    const json = fs.readFileSync(fileURLToPath(url), 'utf8');
    return {
      format: 'module',
      source: `export default ${json};`,
      shortCircuit: true,
    };
  }
  const match = url.match(/\.(tsx|ts|jsx)$/);
  if (match && url.startsWith('file:')) {
    const file = fileURLToPath(url);
    const esbuild = await loadEsbuild();
    const result = await esbuild.transform(fs.readFileSync(file, 'utf8'), {
      loader: match[1],
      format: 'esm',
      jsx: 'automatic',
      target: 'es2022',
      sourcefile: file,
    });
    return { format: 'module', source: result.code, shortCircuit: true };
  }
  return nextLoad(url, context);
}
