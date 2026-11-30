// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3p, RR-120: a standalone harness for native/pty-close-fds.inc, the fd marking the patched node-pty runs in its forkpty
// child. The conformance job only ever exercises close_range on a recent kernel, so this forces each path in turn. Built and
// run by fd-fallback.mjs (CI, and locally: it is this repository's own code, not the built module):
//   fd-fallback none|close-range|listed|below
// It opens fds 103 and 5000 (no close-on-exec), lowers the soft open-file limit below 5000 for "listed" (a limit lowered after
// an fd opened must not hide it), forks, runs the chosen path in the child, and execs `ls /proc/self/fd`. "none" marks nothing
// and must show the leaks, so the harness itself cannot pass blind.
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>
#include "../native/pty-close-fds.inc"

int main(int argc, char **argv) {
  if (argc != 2) return 64;
  struct rlimit rl;
  if (getrlimit(RLIMIT_NOFILE, &rl) != 0 || rl.rlim_max < 8192) return 65;
  rl.rlim_cur = 8192;
  if (setrlimit(RLIMIT_NOFILE, &rl) != 0) return 66;
  int base = open("/dev/null", O_RDONLY);
  if (base < 0 || dup2(base, 103) != 103 || dup2(base, 5000) != 5000) return 67;
  close(base);
  const char *mode = argv[1];
  if (strcmp(mode, "listed") == 0) {
    rl.rlim_cur = 1024;
    if (setrlimit(RLIMIT_NOFILE, &rl) != 0) return 68;
  }
  const int limit = axis_fd_limit_now();
  pid_t pid = fork();
  if (pid < 0) return 69;
  if (pid == 0) {
    if (strcmp(mode, "close-range") == 0) axis_close_inherited_fds(limit);
    else if (strcmp(mode, "listed") == 0) { if (axis_mark_listed_fds() != 0) _exit(70); }
    else if (strcmp(mode, "below") == 0) axis_mark_fds_below(limit);
    else if (strcmp(mode, "none") != 0) _exit(71);
    execl("/bin/ls", "ls", "/proc/self/fd", static_cast<char *>(nullptr));
    _exit(72);
  }
  int status = 0;
  if (waitpid(pid, &status, 0) != pid) return 73;
  return WIFEXITED(status) ? WEXITSTATUS(status) : 74;
}
