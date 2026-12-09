import { readFileSync } from 'node:fs';

/**
 * Single source of truth for the M-Aigent version: package.json.
 * Four-segment versioning: small updates bump the last segment
 * (+0.0.0.1, carrying at 10), major changes bump +0.1.
 * Bump package.json before every push; everything else follows.
 */
function readVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    if (typeof pkg?.version === 'string' && pkg.version) return pkg.version;
  } catch {
    // Fall through to the placeholder below.
  }
  return '未知';
}

export const APP_VERSION = readVersion();
