// JNI bridge into the embedded Node.js runtime (libnode.so).
//
// Node runs in its own Android process (:node / :build). The runtime
// can only be started once per process, so when node::Start returns
// the caller kills the process and the watchdog starts a fresh one.
//
// Symbol visibility (0.2.5.1): System.load() loads libnode.so into
// the app classloader namespace with RTLD_LOCAL, so its napi_*
// exports are NOT in the global scope. Native addons dlopen()ed by
// Node later (rolldown/lightningcss bindings during vite build)
// resolve undefined napi_* against the global scope only, fail, and
// napi-rs stubs spam "Node-API symbol ... has not been loaded".
// Fix: dlopen libnode again with RTLD_GLOBAL before node::Start to
// promote it, then verify via dlsym(RTLD_DEFAULT, ...). The symbols
// themselves exist (179 napi_* in .dynsym; strip --strip-all keeps
// the dynamic table), this was purely a visibility problem.
#include <jni.h>
#include <dlfcn.h>
#include <fcntl.h>
#include <unistd.h>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <thread>
#include <vector>

namespace node {
int Start(int argc, char** argv);
}

namespace {

// Promote libnode.so to the global symbol scope so Node-API addons
// can resolve napi_* when Node dlopen()s them.
void promoteLibnodeGlobal() {
    Dl_info info{};
    const char* path = nullptr;
    if (dladdr(reinterpret_cast<void*>(&node::Start), &info) && info.dli_fname) {
        path = info.dli_fname;
    }
    void* handle = dlopen(path ? path : "libnode.so", RTLD_NOW | RTLD_GLOBAL);
    if (!handle) {
        fprintf(stderr, "[bridge] dlopen RTLD_GLOBAL 失败：%s\n", dlerror());
        return;
    }
    void* sym = dlsym(RTLD_DEFAULT, "napi_create_function");
    fprintf(stderr, "[bridge] libnode 已提升到全局符号域，napi_create_function %s\n",
            sym ? "可见" : "仍不可见");
}

// stdout/stderr go through a pipe + filter thread: drop repeated
// napi-rs stub spam ("Node-API symbol ... has not been loaded"),
// count it, and emit one summary line when the stream closes.
std::thread g_logThread;
bool g_logRedirected = false;
void redirectLogFiltered(const char* path) {
    // Assigning to a joinable std::thread calls std::terminate;
    // a second redirect (repeat nativeStart in one process) must
    // be a no-op, not a native crash.
    if (g_logRedirected) return;
    g_logRedirected = true;
    int logFd = open(path, O_WRONLY | O_CREAT | O_APPEND, 0600);
    if (logFd < 0) return;
    int pipeFds[2];
    if (pipe(pipeFds) != 0) {
        dup2(logFd, STDOUT_FILENO);
        dup2(logFd, STDERR_FILENO);
        if (logFd > STDERR_FILENO) close(logFd);
        return;
    }
    dup2(pipeFds[1], STDOUT_FILENO);
    dup2(pipeFds[1], STDERR_FILENO);
    close(pipeFds[1]);
    if (logFd > STDERR_FILENO) { /* keep logFd for the thread */ }
    g_logThread = std::thread([readFd = pipeFds[0], logFd]() {
        std::string pending;
        long suppressed = 0;
        char buf[4096];
        auto emit = [&](const std::string& line) {
            if (line.find("Node-API symbol") != std::string::npos &&
                line.find("has not been loaded") != std::string::npos) {
                suppressed++;
                return;
            }
            std::string out = line + "\n";
            (void)!write(logFd, out.data(), out.size());
        };
        ssize_t n;
        while ((n = read(readFd, buf, sizeof(buf))) > 0) {
            pending.append(buf, static_cast<size_t>(n));
            size_t pos;
            while ((pos = pending.find('\n')) != std::string::npos) {
                emit(pending.substr(0, pos));
                pending.erase(0, pos + 1);
            }
        }
        if (!pending.empty()) emit(pending);
        if (suppressed > 0) {
            char msg[128];
            int len = snprintf(msg, sizeof(msg),
                "[bridge] 已抑制 %ld 行 Node-API 符号未加载刷屏\n", suppressed);
            (void)!write(logFd, msg, static_cast<size_t>(len));
        }
        close(readFd);
        close(logFd);
    });
}

}  // namespace

extern "C" JNIEXPORT jint JNICALL
Java_com_maigent_host_NodeRuntime_nativeStart(JNIEnv* env, jobject /*thiz*/,
                                              jobjectArray args, jstring logPath) {
    if (args == nullptr) {
        fprintf(stderr, "[bridge] nativeStart 参数为空，拒绝启动\n");
        return 1;
    }
    if (logPath != nullptr) {
        const char* path = env->GetStringUTFChars(logPath, nullptr);
        if (path != nullptr) {
            redirectLogFiltered(path);
            env->ReleaseStringUTFChars(logPath, path);
        }
    }
    setvbuf(stdout, nullptr, _IOLBF, 0);
    setvbuf(stderr, nullptr, _IOLBF, 0);

    promoteLibnodeGlobal();

    const jsize count = env->GetArrayLength(args);
    std::vector<std::string> storage;
    storage.reserve(count);
    for (jsize i = 0; i < count; i++) {
        auto item = static_cast<jstring>(env->GetObjectArrayElement(args, i));
        const char* chars = item ? env->GetStringUTFChars(item, nullptr) : nullptr;
        storage.emplace_back(chars ? chars : "");
        if (chars) env->ReleaseStringUTFChars(item, chars);
        if (item) env->DeleteLocalRef(item);
        // A pending JNI exception (OOM etc.) must not leak into
        // node::Start or back to the caller as a phantom throw.
        if (env->ExceptionCheck()) env->ExceptionClear();
    }
    std::vector<char*> argv;
    argv.reserve(storage.size() + 1);
    for (auto& s : storage) argv.push_back(s.data());
    argv.push_back(nullptr);
    int code = node::Start(static_cast<int>(storage.size()), argv.data());
    fflush(stdout);
    fflush(stderr);
    if (g_logThread.joinable()) {
        // Close our ends so the filter thread drains, prints its
        // suppression summary, and finishes before the caller exits.
        // Only when a redirect actually happened: without one these
        // fds are the host process's own stdout/stderr.
        close(STDOUT_FILENO);
        close(STDERR_FILENO);
        g_logThread.join();
    }
    return code;
}
