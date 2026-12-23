// libbunwrap.so — a tiny PIE executable shipped in the APK's
// lib/arm64-v8a so Android extracts it into nativeLibraryDir, the
// one place an app may exec from. It is NOT a shared library; the
// .so name is how it gets extracted (same trick as libmagpie.so).
//
// Why: Magpie downloads its Bun runtime into the app data dir
// (.../files/data/magpie/cache/magpie/bun/<ver>/magpie-bun) and
// execs it to install/run plugins. Android W^X forbids exec from
// the data dir (targetSdk 34), so plugin installs died with
// "fork/exec .../magpie-bun: permission denied" — chmod cannot fix
// that. The server points Magpie at this wrapper via $MAGPIE_BUN;
// the wrapper re-execs the real Bun through the system linker,
// exactly how the server itself spawns the downloaded Magpie.
//
// The real Bun path comes from $MAIGENT_BUN_REAL; if that is stale
// (Magpie updated its Bun), fall back to scanning $MAIGENT_BUN_ROOT
// (<cache>/magpie/bun) for the newest <version>/magpie-bun.
#include <dirent.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static int is_file(const char *path) {
  struct stat st;
  return path && stat(path, &st) == 0 && S_ISREG(st.st_mode);
}

// Compare dotted numeric versions ("1.4.2" vs "1.10.0"): >0 if a>b.
static int version_cmp(const char *a, const char *b) {
  while (*a || *b) {
    long na = strtol(a, (char **)&a, 10);
    long nb = strtol(b, (char **)&b, 10);
    if (na != nb) return na > nb ? 1 : -1;
    if (*a == '.') a++;
    if (*b == '.') b++;
  }
  return 0;
}

static int scan_bun_root(const char *root, char *out, size_t out_size) {
  DIR *dir = opendir(root);
  if (!dir) return 0;
  char best_version[64] = "";
  int found = 0;
  struct dirent *entry;
  while ((entry = readdir(dir)) != NULL) {
    if (entry->d_name[0] == '.') continue;
    char candidate[1024];
    if (snprintf(candidate, sizeof(candidate), "%s/%s/magpie-bun", root,
                 entry->d_name) >= (int)sizeof(candidate))
      continue;
    if (!is_file(candidate)) continue;
    if (!found || version_cmp(entry->d_name, best_version) > 0) {
      snprintf(best_version, sizeof(best_version), "%s", entry->d_name);
      snprintf(out, out_size, "%s", candidate);
      found = 1;
    }
  }
  closedir(dir);
  return found;
}

int main(int argc, char **argv) {
  char bun[1024] = "";
  const char *real = getenv("MAIGENT_BUN_REAL");
  if (is_file(real)) {
    snprintf(bun, sizeof(bun), "%s", real);
  } else {
    const char *root = getenv("MAIGENT_BUN_ROOT");
    if (!root || !scan_bun_root(root, bun, sizeof(bun))) {
      fprintf(stderr,
              "libbunwrap: magpie-bun not found (MAIGENT_BUN_REAL=%s, "
              "MAIGENT_BUN_ROOT=%s); restart M-Aigent so the server can "
              "fetch Bun, then retry the plugin install\n",
              real ? real : "(unset)", root ? root : "(unset)");
      return 127;
    }
  }
  char **args = malloc(sizeof(char *) * (argc + 3));
  if (!args) return 126;
  args[0] = "/system/bin/linker64";
  args[1] = bun;
  for (int i = 1; i < argc; i++) args[i + 1] = argv[i];
  args[argc + 1] = NULL;
  execv(args[0], args);
  fprintf(stderr, "libbunwrap: exec linker64 %s failed: %s\n", bun,
          strerror(errno));
  return 126;
}
