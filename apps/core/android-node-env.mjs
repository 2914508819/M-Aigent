// Android Node child-process environment (3.7.0).
//
// spawn(process.execPath) on Android lands on libnodeshim.so, which
// re-execs /system/bin/app_process64 into NodeExecMain. app_process
// is not a plain binary: ART/linker initialization reads the
// Android runtime environment the zygote normally provides
// (BOOTCLASSPATH and friends). Device evidence (3.6.9 probe): with
// only the four MAIGENT_* shim paths + PATH/HOME/TMPDIR, the child
// exited 0 with no stdout/stderr and the script body never ran —
// a silent fake success. With the full inherited environment the
// same script ran normally.
//
// So every slim-env spawn site that can launch `node` children must
// pass through BOTH the MAIGENT shim paths and the Android runtime
// variables below. This is still an allowlist: no other parent env
// (credentials, provider keys, ...) leaks into children.
export const ANDROID_NODE_ENV_NAMES = Object.freeze([
  // Shim re-exec paths (set by NodeService / NodeExecService).
  'MAIGENT_NODE_SHIM',
  'MAIGENT_APK_PATH',
  'MAIGENT_FILES_DIR',
  'MAIGENT_NODE_DIR',
  // Android runtime environment app_process/ART needs to start.
  'BOOTCLASSPATH',
  'DEX2OATBOOTCLASSPATH',
  'SYSTEMSERVERCLASSPATH',
  'ANDROID_ROOT',
  'ANDROID_DATA',
  'ANDROID_ART_ROOT',
  'ANDROID_I18N_ROOT',
  'ANDROID_TZDATA_ROOT',
  'LD_LIBRARY_PATH',
]);

/**
 * Pick the allowlisted Android Node env from `source` (defaults to
 * process.env). Empty on non-Android platforms, where process.execPath
 * is a real node binary and needs none of this.
 */
export function androidNodeEnv(source = process.env, platform = process.platform) {
  if (platform !== 'android') return {};
  return Object.fromEntries(
    ANDROID_NODE_ENV_NAMES.filter((name) => source[name]).map((name) => [name, source[name]]),
  );
}
