// Axis backport (OS-3p, RR-120) of node-pty 1.2.0-beta.18's pty_close_inherited_fds (src/unix/pty.cc lines 127-146 there, called at line 477),
// applied to the pinned 1.1.0 source by apps/desktop/scripts/build-native.mjs. The forkpty child marks every fd above 2
// close-on-exec right before execvp, so the shell inherits only its terminal (0, 1, 2), never the pty process's own fds.
// Two differences from upstream, both stricter: the macros are defined when the headers lack them (the kernel's x86-64 ABI
// values), so the close_range path is always compiled; and the fallback walks every fd below the limit with no gap bail-out.
#if defined(__linux__)
#include <sys/resource.h>
#include <sys/syscall.h>
#ifndef SYS_close_range
#define SYS_close_range 436
#endif
#ifndef CLOSE_RANGE_CLOEXEC
#define CLOSE_RANGE_CLOEXEC (1U << 2)
#endif

// In the parent, before forkpty: getrlimit is not on POSIX's async-signal-safe list. An unlimited or very large limit is capped.
static int
axis_fd_limit_now() {
  const rlim_t cap = static_cast<rlim_t>(1) << 20;
  struct rlimit rl;
  if (getrlimit(RLIMIT_NOFILE, &rl) != 0 || rl.rlim_cur == RLIM_INFINITY || rl.rlim_cur > cap)
    return static_cast<int>(cap);
  return static_cast<int>(rl.rlim_cur);
}

// In the child, after fork and before exec: only syscall(2) and fcntl(2) (fcntl is async-signal-safe; syscall is the raw
// system call wrapper upstream uses too). EBADF on a closed fd is ignored; there is no early exit, so a gap cannot hide a
// higher fd. If execvp then fails, the child reports it and _exits as upstream does (the fds are only marked, not closed).
static void
axis_close_inherited_fds(int limit) {
  if (syscall(SYS_close_range, 3, ~0U, CLOSE_RANGE_CLOEXEC) == 0)
    return;
  for (int fd = 3; fd < limit; fd++) {
    int flags = fcntl(fd, F_GETFD);
    if (flags != -1 && !(flags & FD_CLOEXEC))
      fcntl(fd, F_SETFD, flags | FD_CLOEXEC);
  }
}
#endif

