import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';

// Stamp dist with the version it was built from (3.5.4): a package
// whose version was bumped without rebuilding dist otherwise ships
// a stale UI forever — the 新版本 banner's refresh reloads the same
// old bundle and never clears. Host needsBuild / android-build
// compare this stamp against package.json and rebuild on mismatch.
function versionStamp(): Plugin {
  return {
    name: 'm-aigent-version-stamp',
    generateBundle() {
      const pkg = JSON.parse(
        readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8'),
      );
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: JSON.stringify({ version: pkg.version }),
      });
    },
  };
}

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react(), versionStamp()],
  server: {
    host: '127.0.0.1',
    port: 4174,
    strictPort: true,
    proxy: {
      '/api': { target: 'http://127.0.0.1:4173', changeOrigin: false },
    },
  },
  preview: { host: '127.0.0.1', port: 4175, strictPort: true },
  build: { target: 'es2022', outDir: 'dist', emptyOutDir: true },
});
