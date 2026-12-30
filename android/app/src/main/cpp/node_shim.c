// libnodeshim.so — tiny PIE executable in nativeLibraryDir (3.6.5),
// same extraction trick as libbunwrap.so. It gives embedded Node a
// real `node` child-process entry on Android:
//
//   spawn(process.execPath, [script])   // tests, fixtures, MCP stdio
//
// process.execPath inside embedded Node is /system/bin/app_process64,
// and spawning it bare as Node crashed natively in the 3.6.4 full
// suite (dalvik-cache ownership / ANDROID_DATA unset, 6 SIGABRTs).
// The host points MAIGENT_NODE_SHIM at this file; run-tests and the
// bootstrap set process.execPath to it. The shim re-execs
// app_process with the host APK on CLASSPATH and a writable
// ANDROID_DATA (app files dir, so dalvik-cache lands somewhere the
// app uid owns), entering com.maigent.host.NodeExecMain, which runs
// the embedded Node bootstrap in CLI mode with inherited stdio.
//
// Required env (set by NodeService / NodeExecService, propagated
// by spawn parents): MAIGENT_APK_PATH, MAIGENT_FILES_DIR,
// MAIGENT_NODE_DIR. Missing env = honest 127, never a fake node.
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/types.h>

int main(int argc, char **argv) {
  const char *apk = getenv("MAIGENT_APK_PATH");
  const char *files = getenv("MAIGENT_FILES_DIR");
  const char *nodeDir = getenv("MAIGENT_NODE_DIR");
  if (!apk || !*apk || !files || !*files || !nodeDir || !*nodeDir) {
    fprintf(stderr,
            "libnodeshim: MAIGENT_APK_PATH/MAIGENT_FILES_DIR/MAIGENT_NODE_DIR "
            "未设置，无法启动独立 Node 子进程。\n");
    return 127;
  }
  // Own session/process group (3.6.7): the resident supervisor
  // kills the whole group on timeout; grandchildren spawned by
  // tests share the group unless they setsid themselves.
  setsid();
  setenv("CLASSPATH", apk, 1);
  setenv("ANDROID_DATA", files, 1);
  setenv("ANDROID_ROOT", "/system", 1);
  setenv("MAIGENT_NODE_CLI", "1", 1);
  // app_process64 /system/bin <class> <user argv...>
  char **args = malloc(sizeof(char *) * (argc + 4));
  if (!args) return 126;
  args[0] = "/system/bin/app_process64";
  args[1] = "/system/bin";
  args[2] = "com.maigent.host.NodeExecMain";
  for (int i = 1; i < argc; i++) args[i + 2] = argv[i];
  args[argc + 2] = NULL;
  execv(args[0], args);
  fprintf(stderr, "libnodeshim: exec app_process64 failed: %s\n",
          strerror(errno));
  return 126;
}
