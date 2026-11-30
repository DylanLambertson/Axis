// Axis backport (OS-3p, RR-120) of node-pty 1.2.0-beta.18's pty_close_inherited_fds (src/unix/pty.cc lines 127-146 there,
// called at line 477), inserted into the pinned 1.1.0 source by apps/desktop/scripts/native-patch.mjs. The forkpty child marks
// every fd above 2 close-on-exec right before execvp, so the shell inherits only its terminal (0, 1, 2), never the pty
// process's own fds. Upstream's first step is kept: close_range(3, ~0U, CLOSE_RANGE_CLOEXEC). Where it differs, it is stricter:
// - the syscall number and the flag are defined when the headers lack them (on x86-64 and arm64 only, whose ABI values these
//   are; any other architecture must have them from its headers), so the close_range call is always compiled;
// - if close_range fails (a kernel before 5.11, or a seccomp filter), the fallback walks /proc/self/fd with getdents64 into a
//   stack buffer, so every open fd is marked whatever its number; only if /proc cannot be read does it loop over every fd
//   below the open-file limit (read in the parent, capped at 2^20), with no early exit at a gap. Upstream's fallback stops at
//   the first gap after fd 15;
// - the helper is inlined, and only the Linux build compiles any of it.
// The fds are only marked, not closed, so a failed execvp still reports on fd 2 and _exits as upstream does.
#if defined(__linux__)
#include <sys/resource.h>
#include <sys/syscall.h>
#if defined(__x86_64__) || defined(__aarch64__)
#ifndef SYS_close_range
#define SYS_close_range 436
#endif
#ifndef SYS_getdents64
#if defined(__x86_64__)
#define SYS_getdents64 217
#else
#define SYS_getdents64 61
#endif
#endif
#ifndef CLOSE_RANGE_CLOEXEC
#define CLOSE_RANGE_CLOEXEC (1U << 2)
#endif
#endif
#if !defined(SYS_close_range) || !defined(SYS_getdents64) || !defined(CLOSE_RANGE_CLOEXEC)
#error "close_range, getdents64 or CLOSE_RANGE_CLOEXEC is not known for this architecture"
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

// Everything below runs in the child, after fork and before exec: only open, close, fcntl and raw system calls, no allocation.
static void
axis_mark_cloexec(int fd) {
  int flags = fcntl(fd, F_GETFD);
  if (flags != -1 && !(flags & FD_CLOEXEC))
    fcntl(fd, F_SETFD, flags | FD_CLOEXEC);
}

// Marks every fd listed in /proc/self/fd above 2. Returns 0 only when the whole directory was read.
static int
axis_mark_listed_fds() {
  int dir = open("/proc/self/fd", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (dir == -1)
    return -1;
  alignas(8) char buf[4096];
  long n;
  while ((n = syscall(SYS_getdents64, dir, buf, sizeof buf)) > 0) {
    for (long off = 0; off < n;) {
      // struct linux_dirent64: u64 d_ino, s64 d_off, u16 d_reclen, u8 d_type, then the NUL-terminated name.
      unsigned short reclen;
      memcpy(&reclen, buf + off + 16, sizeof reclen);
      const char *name = buf + off + 19;
      long fd = 0;
      bool digits = *name != '\0';
      for (const char *c = name; *c != '\0' && digits; c++) {
        digits = *c >= '0' && *c <= '9' && fd < (1L << 30);
        fd = fd * 10 + (*c - '0');
      }
      if (digits && fd > 2 && fd != dir)
        axis_mark_cloexec(static_cast<int>(fd));
      if (reclen == 0)
        break;
      off += reclen;
    }
  }
  close(dir);
  return n == 0 ? 0 : -1;
}

// The fallback of the fallback: every fd below the limit, with no early exit at a gap.
static void
axis_mark_fds_below(int limit) {
  for (int fd = 3; fd < limit; fd++)
    axis_mark_cloexec(fd);
}

static void
axis_close_inherited_fds(int limit) {
  if (syscall(SYS_close_range, 3, ~0U, CLOSE_RANGE_CLOEXEC) == 0)
    return;
  if (axis_mark_listed_fds() == 0)
    return;
  axis_mark_fds_below(limit);
}
#endif
