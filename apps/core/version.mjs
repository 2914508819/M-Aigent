import { readFileSync } from 'node:fs';

/**
 * Single source of truth for the M-Aigent version: package.json.
 * Three-segment versioning (major.minor.patch, each segment
 * carrying at 10): small updates bump +0.0.1, major changes +0.1.
 * (Renamed from the old four-segment scheme at 0.2.7.0 -> 2.7.0.)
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
