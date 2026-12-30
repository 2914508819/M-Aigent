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
//
// Silent-no-run guard (3.7.0): app_process also needs the Android
// runtime environment (BOOTCLASSPATH etc., normally inherited from
// the zygote). With a slim spawn env it exited 0 with no output and
// the script body never ran (3.6.9 device probe) — a fake success
// no caller can distinguish from a quiet script. JS spawn sites
// now pass the runtime env through (android-node-env.mjs), and as
// a backstop the shim forks instead of exec-ing: it hands
// NodeExecMain a job dir via MAIGENT_NODE_JOBDIR, waits, and
// verifies the bootstrap actually wrote result.json there. Exit 0
// without a result = the script never ran: report honestly on
// stderr and exit 127. Signal deaths are re-raised as-is so
// parents see real Node child semantics.
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/prctl.h>
#include <sys/wait.h>
#include <unistd.h>

static pid_t child_pid = -1;

static void forward_signal(int sig) {
  if (child_pid > 0) kill(child_pid, sig);
}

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
  // tests share the group unless they setsid themselves. The shim
  // parent stays in the group as group leader so group kills and
  // signal forwarding both reach the real child.
  setsid();

  // Job dir the bootstrap must leave result.json in. Unique per
  // shim pid; clear any stale result from a recycled pid first.
  char job_dir[1024];
  char result_path[1088];
  snprintf(job_dir, sizeof(job_dir), "%s/node-exec-cli/%ld", files,
           (long)getpid());
  snprintf(result_path, sizeof(result_path), "%s/result.json", job_dir);
  char parent_dir[1024];
  snprintf(parent_dir, sizeof(parent_dir), "%s/node-exec-cli", files);
  mkdir(parent_dir, 0700);
  mkdir(job_dir, 0700);
  unlink(result_path);

  pid_t pid = fork();
  if (pid < 0) {
    fprintf(stderr, "libnodeshim: fork failed: %s\n", strerror(errno));
    return 126;
  }
  if (pid == 0) {
    // Die with the shim parent (3.7.2): parents record the SHIM pid
    // as the child pid (Magpie runtime, own-bridge guardian). When
    // that pid is SIGKILLed, signal forwarding never runs and the
    // app_process child orphaned — still holding the Magpie data
    // lock / bridge port, so restart hit DATA_BUSY / same-pid
    // health (device 3.7.1 magpie-runtime + own-bridge failures).
    // PR_SET_PDEATHSIG makes the kernel kill us with the parent,
    // whatever killed it; the getppid race check covers a parent
    // that died before prctl landed.
    prctl(PR_SET_PDEATHSIG, SIGKILL);
    if (getppid() == 1) _exit(126);
    // Child: become app_process -> NodeExecMain -> embedded Node.
    setenv("CLASSPATH", apk, 1);
    setenv("ANDROID_DATA", files, 1);
    setenv("ANDROID_ROOT", "/system", 1);
    setenv("MAIGENT_NODE_CLI", "1", 1);
    setenv("MAIGENT_NODE_JOBDIR", job_dir, 1);
    // app_process64 /system/bin <class> <user argv...>
    char **args = malloc(sizeof(char *) * (argc + 4));
    if (!args) _exit(126);
    args[0] = "/system/bin/app_process64";
    args[1] = "/system/bin";
    args[2] = "com.maigent.host.NodeExecMain";
    for (int i = 1; i < argc; i++) args[i + 2] = argv[i];
    args[argc + 2] = NULL;
    execv(args[0], args);
    fprintf(stderr, "libnodeshim: exec app_process64 failed: %s\n",
            strerror(errno));
    _exit(126);
  }

  child_pid = pid;
  // Forward termination signals to the real child; the parent
  // keeps waiting so the exit status stays truthful.
  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = forward_signal;
  sigemptyset(&sa.sa_mask);
  sigaction(SIGTERM, &sa, NULL);
  sigaction(SIGINT, &sa, NULL);
  sigaction(SIGHUP, &sa, NULL);

  int status = 0;
  pid_t waited;
  do {
    waited = waitpid(pid, &status, 0);
  } while (waited < 0 && errno == EINTR);
  if (waited < 0) {
    fprintf(stderr, "libnodeshim: waitpid failed: %s\n", strerror(errno));
    return 126;
  }
  if (WIFSIGNALED(status)) {
    // Real signal death (timeout kill, SIGKILL, crash): die the
    // same way so the parent observes the same signal.
    int sig = WTERMSIG(status);
    signal(sig, SIG_DFL);
    raise(sig);
    return 128 + sig;
  }
  int code = WIFEXITED(status) ? WEXITSTATUS(status) : 126;
  if (code == 0 && access(result_path, F_OK) != 0) {
    fprintf(stderr,
            "libnodeshim: app_process 退出 0 但脚本未执行（无 result.json），"
            "多为精简环境缺 Android 运行时变量（BOOTCLASSPATH 等）；"
            "按启动失败 127 处理，不冒充成功。\n");
    return 127;
  }
  return code;
}
