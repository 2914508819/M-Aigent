// JNI bridge into the embedded Node.js runtime (libnode.so).
//
// Node runs in its own Android process (:node, see NodeService). The
// runtime can only be started once per process, so when node::Start
// returns (server exited / crashed) the caller kills the process and
// the foreground-service watchdog starts a fresh one.
#include <jni.h>
#include <fcntl.h>
#include <unistd.h>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

namespace node {
int Start(int argc, char** argv);
}

extern "C" JNIEXPORT jint JNICALL
Java_com_maigent_host_NodeRuntime_nativeStart(JNIEnv* env, jobject /*thiz*/,
                                              jobjectArray args, jstring logPath) {
    // Redirect stdout/stderr to a log file in the app private dir so
    // server crashes are diagnosable on-device.
    if (logPath != nullptr) {
        const char* path = env->GetStringUTFChars(logPath, nullptr);
        if (path != nullptr) {
            int fd = open(path, O_WRONLY | O_CREAT | O_APPEND, 0600);
            if (fd >= 0) {
                dup2(fd, STDOUT_FILENO);
                dup2(fd, STDERR_FILENO);
                if (fd > STDERR_FILENO) close(fd);
            }
            env->ReleaseStringUTFChars(logPath, path);
        }
    }
    setvbuf(stdout, nullptr, _IOLBF, 0);
    setvbuf(stderr, nullptr, _IOLBF, 0);

    const jsize count = env->GetArrayLength(args);
    std::vector<std::string> storage;
    storage.reserve(count);
    for (jsize i = 0; i < count; i++) {
        auto item = static_cast<jstring>(env->GetObjectArrayElement(args, i));
        const char* chars = item ? env->GetStringUTFChars(item, nullptr) : nullptr;
        storage.emplace_back(chars ? chars : "");
        if (chars) env->ReleaseStringUTFChars(item, chars);
        if (item) env->DeleteLocalRef(item);
    }
    std::vector<char*> argv;
    argv.reserve(storage.size() + 1);
    for (auto& s : storage) argv.push_back(s.data());
    argv.push_back(nullptr);
    return node::Start(static_cast<int>(storage.size()), argv.data());
}
