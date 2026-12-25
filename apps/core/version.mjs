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

/**
 * Default client identity on upstream model requests. Without it Node
 * fetch sends a bare `node` User-Agent (direct path) or none at all
 * (Magpie gateway path), and relays classify M-Aigent as a script.
 * A provider's own custom headers still override it.
 */
export const CLIENT_USER_AGENT = `M-Aigent/${APP_VERSION}`;

/**
 * M-Aigent's own identity headers for direct-mode inference requests
 * (3.2.9). The gateway path is Magpie's business — its provider
 * headers are user-configured there — so these only fill in on the
 * direct path, and a provider's custom headers still override each
 * one individually.
 */
export const CLIENT_IDENTITY_HEADERS = {
  'User-Agent': CLIENT_USER_AGENT,
  'X-Title': 'M-Aigent',
  'X-Client': 'M-Aigent',
};

/**
 * Build identity (3.4.5): every slot install stamps a unique
 * buildId into .maigent-build.json at the slot root (host writes
 * it on promote / local update). Health echoes it so the host
 * confirms version AND build — a same-version rebuild (the
 * self-repair case) can no longer pass as the pending slot.
 * Desktop/dev trees have no stamp: buildId is null there.
 */
function readBuildId() {
  if (process.env.MAIGENT_BUILD_ID) return process.env.MAIGENT_BUILD_ID;
  try {
    const stamp = JSON.parse(
      readFileSync(new URL('../../.maigent-build.json', import.meta.url), 'utf8'),
    );
    if (typeof stamp?.buildId === 'string' && stamp.buildId) return stamp.buildId;
  } catch {
    // No stamp (desktop/dev): null, health reports it as such.
  }
  return null;
}

export const BUILD_ID = readBuildId();
