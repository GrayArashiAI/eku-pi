// landlock-exec: confine a command with Landlock, then exec it.
// Fails closed: any setup error exits 125 before the command runs.
//
// Usage:
//   landlock-exec --probe [--min-abi N]
//   landlock-exec [--min-abi N] [--scope] [--supervise] [--merge-stderr] [--script-fd N]
//                 [--deny-truncate] [--nproc N] [--fsize BYTES] [--oom-adj N] -- PROGRAM [ARGS...]
//
// Paths and ports come from the environment, never from argv: argv is readable in
// /proc/<pid>/cmdline by any process that may read /proc, and the paths name the workspace.
//   LANDLOCK_EXEC_RO, LANDLOCK_EXEC_ROX, LANDLOCK_EXEC_RW, LANDLOCK_EXEC_RWX
//       newline-separated absolute paths granted read, read+execute, read+write, or all three
//       (newline, because it is the one character no path the daemon builds can contain)
//   LANDLOCK_EXEC_SHRINK
//       paths whose contents may be read, executed, written in place, truncated and removed, but
//       where nothing new can be created: files, directories, links, FIFOs and sockets all take
//       space or inodes, so a workspace over its quota gets this instead of RWX
//   LANDLOCK_EXEC_CONNECT_TCP
//       comma-separated TCP ports the command may connect to (Landlock ABI 4+; all other TCP
//       connect and every TCP bind are denied)
// These variables are removed from the environment before PROGRAM runs.
//
// --scope        ABI 6+: deny signals and abstract unix sockets outside the domain
// --supervise    fork; confine only the child; act as subreaper and end every descendant when
//                the main command exits or when this process gets SIGTERM, SIGINT or SIGHUP
//                (also sent when the parent dies); exit with the command's status or
//                128 + signal, once no descendant is left
// --merge-stderr dup2(1, 2) in the command, so stdout and stderr arrive in order on one pipe
// --script-fd N  read fd N to EOF into a memfd and put that at fd N, so `bash /dev/fd/N` can open
//                it: Node's extra stdio pipes are socketpairs, and open() on /dev/fd/N of a socket
//                fails with ENXIO; a memfd also keeps the script out of argv
// --deny-truncate
//                refuse every call that empties a file without having it open for writing:
//                truncate(2) and an open with O_TRUNC but no write access. Below ABI 3 Landlock
//                covers neither, so a command could empty any file of its uid that it can name.
//                ftruncate(2) and an open for writing with O_TRUNC stay allowed. openat2(2) and
//                io_uring fail with ENOSYS, because a filter cannot see how they open a file
// PROGRAM also runs under small seccomp filters for calls that Landlock does not cover. One keeps it
// from setting the resource limits, the priority, the scheduling policy or the CPUs of other
// processes, as the daemon shares its uid. The other keeps it from making btrfs subvolumes and
// snapshots, which would put new files into a directory it may only read, and from setting extended
// attributes, among them the ACLs that new files inherit. The third keeps every TCP connection one
// that the port rules see.
//
// --nproc, --fsize, --oom-adj apply to the command only, never to the supervisor; --fsize also
//                ignores SIGXFSZ, so a write past the limit returns EFBIG
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/ioprio.h>
#include <linux/seccomp.h>
#include <linux/types.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#ifndef SYS_landlock_create_ruleset
#define SYS_landlock_create_ruleset 444
#define SYS_landlock_add_rule 445
#define SYS_landlock_restrict_self 446
#endif

#define LL_CREATE_RULESET_VERSION (1U << 0)
#define LL_RULE_PATH_BENEATH 1
#define LL_RULE_NET_PORT 2

#define FS_EXECUTE (1ULL << 0)
#define FS_WRITE_FILE (1ULL << 1)
#define FS_READ_FILE (1ULL << 2)
#define FS_READ_DIR (1ULL << 3)
#define FS_REMOVE_DIR (1ULL << 4)
#define FS_REMOVE_FILE (1ULL << 5)
#define FS_MAKE_CHAR (1ULL << 6)
#define FS_MAKE_DIR (1ULL << 7)
#define FS_MAKE_REG (1ULL << 8)
#define FS_MAKE_SOCK (1ULL << 9)
#define FS_MAKE_FIFO (1ULL << 10)
#define FS_MAKE_BLOCK (1ULL << 11)
#define FS_MAKE_SYM (1ULL << 12)
#define FS_REFER (1ULL << 13)     /* ABI 2 */
#define FS_TRUNCATE (1ULL << 14)  /* ABI 3 */
#define FS_IOCTL_DEV (1ULL << 15) /* ABI 5 */

#define NET_BIND_TCP (1ULL << 0)    /* ABI 4 */
#define NET_CONNECT_TCP (1ULL << 1) /* ABI 4 */

#define SCOPE_ABSTRACT_UNIX (1ULL << 0) /* ABI 6 */
#define SCOPE_SIGNAL (1ULL << 1)        /* ABI 6 */

struct ruleset_attr {
  __u64 handled_access_fs;
  __u64 handled_access_net;
  __u64 scoped;
};

struct path_beneath_attr {
  __u64 allowed_access;
  __s32 parent_fd;
} __attribute__((packed));

struct net_port_attr {
  __u64 allowed_access;
  __u64 port;
};

#define FILE_ONLY (FS_EXECUTE | FS_WRITE_FILE | FS_READ_FILE | FS_TRUNCATE | FS_IOCTL_DEV)
#define RO (FS_READ_FILE | FS_READ_DIR)
#define ROX (RO | FS_EXECUTE)
#define RW                                                                             \
  (RO | FS_WRITE_FILE | FS_REMOVE_DIR | FS_REMOVE_FILE | FS_MAKE_DIR | FS_MAKE_REG |  \
   FS_MAKE_SYM | FS_MAKE_FIFO | FS_MAKE_SOCK | FS_REFER | FS_TRUNCATE)
#define RWX (RW | FS_EXECUTE)
// No MAKE_* and no REFER: rename and link into a directory need MAKE_* there, so they are denied
// too, and nothing can grow except existing files, which --fsize 0 stops.
#define SHRINK (ROX | FS_WRITE_FILE | FS_TRUNCATE | FS_REMOVE_FILE | FS_REMOVE_DIR)

static const char *const CONFIG_VARS[] = {
    "LANDLOCK_EXEC_RO",     "LANDLOCK_EXEC_ROX",         "LANDLOCK_EXEC_RW", "LANDLOCK_EXEC_RWX",
    "LANDLOCK_EXEC_SHRINK", "LANDLOCK_EXEC_CONNECT_TCP", NULL,
};

// How long the supervisor keeps stopping a run's processes before it kills them regardless; a
// process in uninterruptible sleep cannot stop until it wakes, and must not hold up the kill.
#define FREEZE_LIMIT_MS 500
// Pause between two freeze passes, so signalled processes get the CPU time to stop.
#define FREEZE_PAUSE_NS 1000000L
// While ending a run, the supervisor walks /proc again this often: a process that escaped one
// walk sends no SIGCHLD of its own until it dies.
#define RESCAN_PERIOD_NS 20000000L

static void die(const char *what) {
  fprintf(stderr, "landlock-exec: %s: %s\n", what, strerror(errno));
  _exit(125);
}

static void fail(const char *msg, const char *detail) {
  if (detail)
    fprintf(stderr, "landlock-exec: %s: %s\n", msg, detail);
  else
    fprintf(stderr, "landlock-exec: %s\n", msg);
  _exit(125);
}

// Decimal digits only, no sign, no whitespace, no overflow.
static unsigned long long parse_uint(const char *s, unsigned long long max, const char *what) {
  if (s == NULL || *s == '\0') fail("empty number for", what);
  for (const char *p = s; *p; p++) {
    if (*p < '0' || *p > '9') fail("not a decimal number for", what);
  }
  errno = 0;
  char *end = NULL;
  unsigned long long v = strtoull(s, &end, 10);
  if (errno != 0 || end == NULL || *end != '\0' || v > max) fail("number out of range for", what);
  return v;
}

static __u64 handled_fs_for(int abi) {
  __u64 fs = FS_EXECUTE | FS_WRITE_FILE | FS_READ_FILE | FS_READ_DIR | FS_REMOVE_DIR |
             FS_REMOVE_FILE | FS_MAKE_CHAR | FS_MAKE_DIR | FS_MAKE_REG | FS_MAKE_SOCK |
             FS_MAKE_FIFO | FS_MAKE_BLOCK | FS_MAKE_SYM;
  if (abi >= 2) fs |= FS_REFER;
  if (abi >= 3) fs |= FS_TRUNCATE;
  if (abi >= 5) fs |= FS_IOCTL_DEV;
  return fs;
}

static void add_path(int ruleset, const char *path, __u64 access, __u64 handled) {
  int fd = open(path, O_PATH | O_CLOEXEC);
  if (fd < 0) die(path);
  struct stat st;
  if (fstat(fd, &st) != 0) die(path);
  if (!S_ISDIR(st.st_mode)) access &= FILE_ONLY;
  struct path_beneath_attr attr = {.allowed_access = access & handled, .parent_fd = fd};
  if (syscall(SYS_landlock_add_rule, ruleset, LL_RULE_PATH_BENEATH, &attr, 0) != 0) die(path);
  close(fd);
}

// Calls fn for each item of a separated list; empty items are rejected, so "a::b" is an error
// rather than a silently skipped rule.
static void for_each_item(const char *var, char sep,
                          void (*fn)(const char *item, void *ctx), void *ctx) {
  const char *value = getenv(var);
  if (value == NULL || *value == '\0') return;
  char *copy = strdup(value);
  if (copy == NULL) die("strdup");
  char *item = copy;
  for (;;) {
    char *next = strchr(item, sep);
    if (next) *next = '\0';
    if (*item == '\0') fail("empty item in", var);
    fn(item, ctx);
    if (!next) break;
    item = next + 1;
  }
  free(copy);
}

struct path_ctx {
  int ruleset;
  __u64 access;
  __u64 handled;
  const char *var;
};

static void add_path_item(const char *item, void *ctx) {
  struct path_ctx *c = ctx;
  if (item[0] != '/') fail("relative path in", c->var);
  add_path(c->ruleset, item, c->access, c->handled);
}

struct port_ctx {
  int ruleset;
  int abi;
};

static void add_port_item(const char *item, void *ctx) {
  struct port_ctx *c = ctx;
  unsigned long long port = parse_uint(item, 65535, "LANDLOCK_EXEC_CONNECT_TCP");
  if (port == 0) fail("port 0 in", "LANDLOCK_EXEC_CONNECT_TCP");
  // Below ABI 4 TCP is not handled at all; --min-abi decides whether that is acceptable.
  if (c->abi < 4) return;
  struct net_port_attr np = {.allowed_access = NET_CONNECT_TCP, .port = port};
  if (syscall(SYS_landlock_add_rule, c->ruleset, LL_RULE_NET_PORT, &np, 0) != 0) die("net rule");
}

// Copies everything readable from fd into a memfd that replaces it at the same number.
static void script_to_memfd(int fd) {
  int mfd = memfd_create("eku-script", MFD_CLOEXEC);
  if (mfd < 0) die("memfd_create");
  char buf[8192];
  for (;;) {
    ssize_t n = read(fd, buf, sizeof(buf));
    if (n < 0) {
      if (errno == EINTR) continue;
      die("read script");
    }
    if (n == 0) break;
    for (ssize_t off = 0; off < n;) {
      ssize_t w = write(mfd, buf + off, (size_t)(n - off));
      if (w < 0) {
        if (errno == EINTR) continue;
        die("write script");
      }
      off += w;
    }
  }
  if (lseek(mfd, 0, SEEK_SET) < 0) die("lseek script");
  // dup2 leaves FD_CLOEXEC clear on the new descriptor, so the command inherits it.
  if (dup2(mfd, fd) < 0) die("dup2 script");
  close(mfd);
}

struct options {
  int merge_stderr;
  int deny_truncate;
  const char *nproc;
  const char *fsize;
  const char *oom_adj;
};

static void set_limit(int resource, const char *value, const char *what) {
  rlim_t v = (rlim_t)parse_uint(value, (unsigned long long)RLIM_INFINITY - 1, what);
  struct rlimit rl = {.rlim_cur = v, .rlim_max = v};
  if (setrlimit(resource, &rl) != 0) die("setrlimit");
}

// The calls the filter looks at: prlimit64, setpriority, ioprio_set, sched_setparam,
// sched_setscheduler, sched_setattr and sched_setaffinity, in this order. A 64-bit kernel also
// takes the 32-bit calls of its architecture, under other numbers.
#define NATIVE_CALLS                                                                     \
  SYS_prlimit64, SYS_setpriority, SYS_ioprio_set, SYS_sched_setparam, SYS_sched_setscheduler, \
      SYS_sched_setattr, SYS_sched_setaffinity
#if defined(__x86_64__)
#define ARCH_NATIVE AUDIT_ARCH_X86_64
#define ARCH_COMPAT AUDIT_ARCH_I386
#define COMPAT_CALLS 340, 97, 289, 154, 156, 351, 241
#elif defined(__aarch64__)
#define ARCH_NATIVE AUDIT_ARCH_AARCH64
#define ARCH_COMPAT AUDIT_ARCH_ARM
#define COMPAT_CALLS 369, 97, 314, 154, 156, 380, 241
#else
#error "the filters need this architecture's audit values and 32-bit call numbers"
#endif
// Set in the number of an x32 call, which otherwise looks like an x86-64 one.
#define X32_CALL_BIT 0x40000000U

#define LOAD(field_offset) BPF_STMT(BPF_LD | BPF_W | BPF_ABS, field_offset)
#define IF_EQ(value, then_skip, else_skip) \
  BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, value, then_skip, else_skip)
#define ARG_LOW(n) (offsetof(struct seccomp_data, args) + (n) * sizeof(__u64))
#define ARG_HIGH(n) (ARG_LOW(n) + sizeof(__u32))
#define ALLOW BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW)
#define REFUSE BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM)

// Each rule stands alone: it decides about its call, or falls through to the next rule. Ids are
// ints, so the kernel ignores the high half of their arguments.
#define IF_CALL(call, length)                   \
  LOAD(offsetof(struct seccomp_data, nr)),      \
      BPF_STMT(BPF_ALU | BPF_AND | BPF_K, ~X32_CALL_BIT), IF_EQ(call, 0, length)
// prlimit64(pid, resource, new_limit, old_limit): new_limit is NULL when the call only reads.
#define LIMITS_RULE(call)                                                                 \
  IF_CALL(call, 8), LOAD(ARG_LOW(0)), IF_EQ(0, 4, 0), LOAD(ARG_LOW(2)), IF_EQ(0, 0, 3),   \
      LOAD(ARG_HIGH(2)), IF_EQ(0, 0, 1), ALLOW, REFUSE
// call(which, who, ...): only one process, the caller itself.
#define WHICH_WHO_RULE(call, one_process)                                                 \
  IF_CALL(call, 6), LOAD(ARG_LOW(0)), IF_EQ(one_process, 0, 3), LOAD(ARG_LOW(1)),         \
      IF_EQ(0, 0, 1), ALLOW, REFUSE
// call(pid, ...)
#define PID_RULE(call) IF_CALL(call, 4), LOAD(ARG_LOW(0)), IF_EQ(0, 0, 1), ALLOW, REFUSE

#define ARCH_RULES(audit_arch, length, rules, ...)                                      \
  LOAD(offsetof(struct seccomp_data, arch)), IF_EQ(audit_arch, 0, length), rules(__VA_ARGS__)
#define RULES_FOR(limits, priority, io_priority, param, scheduler, attr, affinity)      \
  LIMITS_RULE(limits), WHICH_WHO_RULE(priority, PRIO_PROCESS),                          \
      WHICH_WHO_RULE(io_priority, IOPRIO_WHO_PROCESS), PID_RULE(param),                 \
      PID_RULE(scheduler), PID_RULE(attr), PID_RULE(affinity)
#define RULES_LENGTH (11 + 2 * 9 + 4 * 7)

static void add_filter(struct sock_filter *code, size_t length) {
  struct sock_fprog program = {.len = (unsigned short)length, .filter = code};
  if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program, 0, 0) != 0) die("PR_SET_SECCOMP");
}

// A process may change these settings of any other process of its uid, the daemon and its
// supervisors included, and no Landlock right or scope covers that. With the wrong ones the daemon
// is killed, accepts no connection, or gets too little CPU time to answer or to end a run at its
// timeout. The filter refuses every such call that names a pid, a process group or a user; a
// process still changes its own settings with pid 0, as `ulimit`, `nice` and `taskset COMMAND` do,
// and still reads those of others. A call with the caller's own pid or thread id is refused too:
// the filter cannot tell it from another one. Needs PR_SET_NO_NEW_PRIVS.
static void deny_changing_others(void) {
  struct sock_filter code[] = {
      ARCH_RULES(ARCH_NATIVE, RULES_LENGTH, RULES_FOR, NATIVE_CALLS),
      ARCH_RULES(ARCH_COMPAT, RULES_LENGTH, RULES_FOR, COMPAT_CALLS),
      ALLOW,
  };
  _Static_assert(sizeof(code) / sizeof(code[0]) == 2 * (2 + RULES_LENGTH) + 1, "RULES_LENGTH");
  add_filter(code, sizeof(code) / sizeof(code[0]));
}

// truncate, truncate64, open and openat, in this order; NO_CALL where there is no such call.
#define NO_CALL (~X32_CALL_BIT)
#if defined(__x86_64__)
#define NATIVE_FILE_CALLS SYS_truncate, NO_CALL, SYS_open, SYS_openat
#define COMPAT_FILE_CALLS 92, 193, 5, 295
#else
#define NATIVE_FILE_CALLS SYS_truncate, NO_CALL, NO_CALL, SYS_openat
#define COMPAT_FILE_CALLS 92, 193, 5, 322
#endif

// ioctl, the one of x32, setxattr, lsetxattr and fsetxattr, in this order.
#if defined(__x86_64__)
#define NATIVE_CHANGE_CALLS SYS_ioctl, 514, SYS_setxattr, SYS_lsetxattr, SYS_fsetxattr
#else
#define NATIVE_CHANGE_CALLS SYS_ioctl, NO_CALL, SYS_setxattr, SYS_lsetxattr, SYS_fsetxattr
#endif
#define COMPAT_CHANGE_CALLS 54, NO_CALL, 226, 227, 228

#define REFUSE_RULE(call, error) \
  IF_CALL(call, 1), BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (error))
// With write access, O_WRONLY or O_RDWR, Landlock decides. The fourth access mode, which is all of
// O_ACCMODE, gives neither read nor write access, and still truncates.
#define OPEN_RULE(call, flags_arg)                                                         \
  IF_CALL(call, 6), LOAD(ARG_LOW(flags_arg)),                                              \
      BPF_STMT(BPF_ALU | BPF_AND | BPF_K, O_TRUNC | O_ACCMODE),                            \
      IF_EQ(O_TRUNC | O_RDONLY, 1, 0), IF_EQ(O_TRUNC | O_ACCMODE, 0, 1), REFUSE, ALLOW
// The two calls that came after the numbers were unified have the same one everywhere.
#define FILE_RULES_FOR(truncate, truncate64, open, openat)                                 \
  REFUSE_RULE(truncate, EPERM), REFUSE_RULE(truncate64, EPERM), OPEN_RULE(open, 1),        \
      OPEN_RULE(openat, 2), REFUSE_RULE(SYS_openat2, ENOSYS),                              \
      REFUSE_RULE(SYS_io_uring_setup, ENOSYS)
#define FILE_RULES_LENGTH (4 * 4 + 2 * 9)

// ioctl(fd, request, ...): every request of btrfs is refused but the three that share the data of
// files, FICLONE, FICLONERANGE and FIDEDUPERANGE. Other file systems took those over, and `cp` uses
// them.
#define IOCTL_RULE(call)                                                                   \
  IF_CALL(call, 10), LOAD(ARG_LOW(1)), BPF_STMT(BPF_ALU | BPF_AND | BPF_K, 0xff00),        \
      IF_EQ(0x9400, 0, 5), LOAD(ARG_LOW(1)), BPF_STMT(BPF_ALU | BPF_AND | BPF_K, 0xff),    \
      IF_EQ(9, 2, 0), IF_EQ(13, 1, 0), IF_EQ(54, 0, 1), ALLOW, REFUSE
// setxattrat has the same number everywhere. ENOTSUP is what a file system without extended
// attributes answers, and programs that only want to keep them go on.
#define CHANGE_RULES_FOR(ioctl, x32_ioctl, setxattr, lsetxattr, fsetxattr)                 \
  IOCTL_RULE(ioctl), IOCTL_RULE(x32_ioctl), REFUSE_RULE(setxattr, ENOTSUP),                \
      REFUSE_RULE(lsetxattr, ENOTSUP), REFUSE_RULE(fsetxattr, ENOTSUP), REFUSE_RULE(463, ENOTSUP)
#define CHANGE_RULES_LENGTH (2 * 13 + 4 * 4)

// Changes to files a run may only read. Its uid owns them, and that is all the kernel checks here.
static void deny_unseen_changes(void) {
  struct sock_filter code[] = {
      ARCH_RULES(ARCH_NATIVE, CHANGE_RULES_LENGTH, CHANGE_RULES_FOR, NATIVE_CHANGE_CALLS),
      ARCH_RULES(ARCH_COMPAT, CHANGE_RULES_LENGTH, CHANGE_RULES_FOR, COMPAT_CHANGE_CALLS),
      ALLOW,
  };
  _Static_assert(sizeof(code) / sizeof(code[0]) == 2 * (2 + CHANGE_RULES_LENGTH) + 1,
                 "CHANGE_RULES_LENGTH");
  add_filter(code, sizeof(code) / sizeof(code[0]));
}

// socket, setsockopt, sendto, sendmsg and sendmmsg, then what setsockopt, sendmsg and sendmmsg are in
// x32, then socketcall, through which i386 makes all of them.
#if defined(__x86_64__)
#define NATIVE_SOCKET_CALLS \
  SYS_socket, SYS_setsockopt, SYS_sendto, SYS_sendmsg, SYS_sendmmsg, 541, 518, 538, NO_CALL
#define COMPAT_SOCKET_CALLS 359, 366, 369, 370, 345, NO_CALL, NO_CALL, NO_CALL, 102
#else
#define NATIVE_SOCKET_CALLS                                                                \
  SYS_socket, SYS_setsockopt, SYS_sendto, SYS_sendmsg, SYS_sendmmsg, NO_CALL, NO_CALL, NO_CALL, \
      NO_CALL
#define COMPAT_SOCKET_CALLS 281, 294, 290, 296, 374, NO_CALL, NO_CALL, NO_CALL, NO_CALL
#endif
// Older libc headers lack these.
#define FAMILY_SMC 43
#define PROTOCOL_SMC 256
#define PROTOCOL_MPTCP 262

#define REFUSE_WITH(error) BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (error))
// socket(family, type, protocol). The error is the one of a kernel without the protocol, where
// programs go on with plain TCP.
#define SOCKET_RULE(call)                                                                  \
  IF_CALL(call, 7), LOAD(ARG_LOW(0)), IF_EQ(FAMILY_SMC, 3, 0), LOAD(ARG_LOW(2)),           \
      IF_EQ(PROTOCOL_MPTCP, 1, 0), IF_EQ(PROTOCOL_SMC, 0, 1), REFUSE_WITH(EPROTONOSUPPORT), ALLOW
// setsockopt(fd, level, option, ...): TCP_ULP can turn a TCP socket into one of SMC. The filter
// cannot read which protocol is named; the error is the one for a protocol the kernel lacks.
#define OPTION_RULE(call)                                                                  \
  IF_CALL(call, 6), LOAD(ARG_LOW(1)), IF_EQ(IPPROTO_TCP, 0, 3), LOAD(ARG_LOW(2)),          \
      IF_EQ(TCP_ULP, 0, 1), REFUSE_WITH(ENOENT), ALLOW
// The error is the one of a kernel with TCP Fast Open switched off.
#define SEND_RULE(call, flags_arg)                                                         \
  IF_CALL(call, 4), LOAD(ARG_LOW(flags_arg)),                                              \
      BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, MSG_FASTOPEN, 0, 1), REFUSE_WITH(EOPNOTSUPP), ALLOW
#define SOCKET_RULES_FOR(socket, setsockopt, sendto, sendmsg, sendmmsg, x32_setsockopt,    \
                         x32_sendmsg, x32_sendmmsg, socketcall)                            \
  SOCKET_RULE(socket), OPTION_RULE(setsockopt), OPTION_RULE(x32_setsockopt),               \
      SEND_RULE(sendto, 3), SEND_RULE(sendmsg, 2), SEND_RULE(x32_sendmsg, 2),              \
      SEND_RULE(sendmmsg, 3), SEND_RULE(x32_sendmmsg, 3), REFUSE_RULE(socketcall, ENOSYS), \
      REFUSE_RULE(SYS_io_uring_setup, ENOSYS)
#define SOCKET_RULES_LENGTH (10 + 2 * 9 + 5 * 7 + 2 * 4)

// The port rules of Landlock look at connect() on a plain TCP socket. MPTCP and SMC reach a TCP
// port through sockets of their own, and in kernels from before July 2026 a send with MSG_FASTOPEN
// connects without being looked at. io_uring makes the same calls where no filter sees them.
static void deny_unseen_connections(void) {
  struct sock_filter code[] = {
      ARCH_RULES(ARCH_NATIVE, SOCKET_RULES_LENGTH, SOCKET_RULES_FOR, NATIVE_SOCKET_CALLS),
      ARCH_RULES(ARCH_COMPAT, SOCKET_RULES_LENGTH, SOCKET_RULES_FOR, COMPAT_SOCKET_CALLS),
      ALLOW,
  };
  _Static_assert(sizeof(code) / sizeof(code[0]) == 2 * (2 + SOCKET_RULES_LENGTH) + 1,
                 "SOCKET_RULES_LENGTH");
  add_filter(code, sizeof(code) / sizeof(code[0]));
}

// See --deny-truncate. A filter of its own, as the kernel takes the strictest answer of all.
static void deny_truncate(void) {
  struct sock_filter code[] = {
      ARCH_RULES(ARCH_NATIVE, FILE_RULES_LENGTH, FILE_RULES_FOR, NATIVE_FILE_CALLS),
      ARCH_RULES(ARCH_COMPAT, FILE_RULES_LENGTH, FILE_RULES_FOR, COMPAT_FILE_CALLS),
      ALLOW,
  };
  _Static_assert(sizeof(code) / sizeof(code[0]) == 2 * (2 + FILE_RULES_LENGTH) + 1,
                 "FILE_RULES_LENGTH");
  add_filter(code, sizeof(code) / sizeof(code[0]));
}

// Runs in the process that becomes PROGRAM. Limits are set here so the supervisor keeps the
// daemon's limits and OOM score: an OOM kill must pick the command, not the supervisor.
static void confine_and_exec(int ruleset, const struct options *o, char **cmdv) {
  if (o->nproc) set_limit(RLIMIT_NPROC, o->nproc, "--nproc");
  if (o->fsize) {
    set_limit(RLIMIT_FSIZE, o->fsize, "--fsize");
    // An ignored SIGXFSZ survives exec, so a write past the limit fails with EFBIG instead of
    // killing the writer. With a limit of 0 (workspace over quota) the default action would end
    // a script at its first redirect, before it could delete anything.
    if (signal(SIGXFSZ, SIG_IGN) == SIG_ERR) die("SIGXFSZ");
  }
  if (o->oom_adj) {
    int fd = open("/proc/self/oom_score_adj", O_WRONLY | O_CLOEXEC);
    if (fd < 0) die("oom_score_adj");
    if (write(fd, o->oom_adj, strlen(o->oom_adj)) < 0) die("oom_score_adj");
    close(fd);
  }
  for (int k = 0; CONFIG_VARS[k]; k++) {
    if (unsetenv(CONFIG_VARS[k]) != 0) die("unsetenv");
  }
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) die("PR_SET_NO_NEW_PRIVS");
  if (syscall(SYS_landlock_restrict_self, ruleset, 0) != 0) die("landlock_restrict_self");
  deny_changing_others();
  deny_unseen_changes();
  deny_unseen_connections();
  if (o->deny_truncate) deny_truncate();
  close(ruleset);
  if (o->merge_stderr && dup2(STDOUT_FILENO, STDERR_FILENO) < 0) die("dup2");
  execvp(cmdv[0], cmdv);
  die(cmdv[0]);
}

struct proc_info {
  pid_t pid;
  pid_t ppid;
  char state;
};

static struct proc_info *procs = NULL;
static size_t procs_cap = 0;

static int compare_pid(const void *a, const void *b) {
  pid_t x = ((const struct proc_info *)a)->pid, y = ((const struct proc_info *)b)->pid;
  return (x > y) - (x < y);
}

// Snapshots pid, parent and state of every process into procs, sorted by pid. Returns the count,
// or -1 when /proc cannot be read or memory runs out; the caller then tries again on its next pass.
static long read_processes(void) {
  DIR *d = opendir("/proc");
  if (!d) return -1;
  size_t n = 0;
  struct dirent *e;
  while ((e = readdir(d)) != NULL) {
    char *end = NULL;
    long pid = strtol(e->d_name, &end, 10);
    if (!end || *end != '\0' || pid <= 0) continue;
    char path[64], buf[512];
    snprintf(path, sizeof(path), "/proc/%ld/stat", pid);
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) continue;
    ssize_t len = read(fd, buf, sizeof(buf) - 1);
    close(fd);
    if (len <= 0) continue;
    buf[len] = '\0';
    char *rp = strrchr(buf, ')'); /* comm may contain spaces and parentheses */
    if (!rp) continue;
    char state;
    long ppid;
    if (sscanf(rp + 1, " %c %ld", &state, &ppid) != 2) continue;
    if (n == procs_cap) {
      size_t cap = procs_cap ? procs_cap * 2 : 256;
      struct proc_info *grown = realloc(procs, cap * sizeof(*procs));
      if (!grown) {
        closedir(d);
        return -1;
      }
      procs = grown;
      procs_cap = cap;
    }
    procs[n].pid = (pid_t)pid;
    procs[n].ppid = (pid_t)ppid;
    procs[n].state = state;
    n++;
  }
  closedir(d);
  qsort(procs, n, sizeof(*procs), compare_pid);
  return (long)n;
}

static long find_process(long n, pid_t pid) {
  long lo = 0, hi = n - 1;
  while (lo <= hi) {
    long mid = lo + (hi - lo) / 2;
    if (procs[mid].pid == pid) return mid;
    if (procs[mid].pid < pid) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

// Follows parent links in the snapshot. Every process of the run descends from the supervisor:
// it is a subreaper, so an orphan is reparented to it (or to a subreaper below it), never out of
// the tree. The step bound guards against a cycle made of reused pids in a torn snapshot.
static int is_descendant(long n, long i, pid_t self) {
  for (long steps = 0; steps <= n; steps++) {
    if (procs[i].ppid == self) return 1;
    i = find_process(n, procs[i].ppid);
    if (i < 0) return 0;
  }
  return 0;
}

// Sends sig to every descendant in a fresh snapshot; with only_running, to those not already
// stopped or dead. Returns how many were signalled, or -1 when no snapshot could be taken.
static int signal_descendants(pid_t self, int sig, int only_running) {
  long n = read_processes();
  if (n < 0) return -1;
  int count = 0;
  for (long i = 0; i < n; i++) {
    if (procs[i].pid == self || !is_descendant(n, i, self)) continue;
    char s = procs[i].state;
    if (only_running && (s == 'T' || s == 't' || s == 'Z' || s == 'X')) continue;
    if (kill(procs[i].pid, sig) == 0) count++;
  }
  return count;
}

static long elapsed_ms(const struct timespec *since) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return (now.tv_sec - since->tv_sec) * 1000L + (now.tv_nsec - since->tv_nsec) / 1000000L;
}

// Ends every process of the run. A plain SIGKILL walk loses against a tree that forks faster than
// one walk: survivors refill the RLIMIT_NPROC slots the dead free. So every descendant is first
// stopped, pass after pass, until a pass finds none still running: a stopped process cannot fork,
// and only a running one could continue it. Then all of them get SIGKILL. The main process group
// is not signalled: once the main process is reaped, that number can name an unrelated process
// group of the same uid.
static void kill_tree(pid_t self) {
  struct timespec start;
  clock_gettime(CLOCK_MONOTONIC, &start);
  for (;;) {
    int running = signal_descendants(self, SIGSTOP, 1);
    if (running == 0 || elapsed_ms(&start) >= FREEZE_LIMIT_MS) break;
    struct timespec pause = {0, FREEZE_PAUSE_NS};
    nanosleep(&pause, NULL);
  }
  signal_descendants(self, SIGKILL, 0);
}

static int supervise(int ruleset, const struct options *o, char **cmdv) {
  // Signals are blocked and taken with sigwaitinfo, so a SIGTERM that arrives between two
  // checks stays pending instead of being lost.
  sigset_t waitset, oldmask;
  sigemptyset(&waitset);
  sigaddset(&waitset, SIGCHLD);
  sigaddset(&waitset, SIGTERM);
  sigaddset(&waitset, SIGINT);
  sigaddset(&waitset, SIGHUP);
  if (sigprocmask(SIG_BLOCK, &waitset, &oldmask) != 0) die("sigprocmask");

  pid_t parent = getppid();
  // The daemon dying must not leave the run behind.
  if (prctl(PR_SET_PDEATHSIG, SIGTERM, 0, 0, 0) != 0) die("PR_SET_PDEATHSIG");
  if (getppid() != parent) fail("parent exited during setup", NULL);
  if (prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0) die("PR_SET_CHILD_SUBREAPER");
  // Ending the run walks /proc; without it a background process would outlive the run.
  if (read_processes() < 0) die("/proc");

  pid_t self = getpid();
  pid_t child = fork();
  if (child < 0) die("fork");
  if (child == 0) {
    if (sigprocmask(SIG_SETMASK, &oldmask, NULL) != 0) die("sigprocmask");
    // Its own process group: kill(0, ...) in the run must not reach the daemon's group, which
    // signal scoping does not cover below ABI 6.
    if (setpgid(0, 0) != 0) die("setpgid");
    if (prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0) != 0) die("PR_SET_PDEATHSIG");
    if (getppid() != self) _exit(125);
    confine_and_exec(ruleset, o, cmdv);
  }
  close(ruleset);

  int main_status = -1, main_done = 0, got_term = 0;
  for (;;) {
    int st;
    pid_t p;
    while ((p = waitpid(-1, &st, WNOHANG)) > 0) {
      if (p == child) {
        main_status = st;
        main_done = 1;
      }
    }
    if (p < 0) {
      if (errno == ECHILD) break;
      if (errno != EINTR) die("waitpid");
      continue;
    }
    int ending = main_done || got_term;
    int sig;
    if (ending) {
      kill_tree(self);
      // A process that escaped the walk sends no SIGCHLD while it lives, so walk again soon.
      struct timespec period = {0, RESCAN_PERIOD_NS};
      sig = sigtimedwait(&waitset, NULL, &period);
      if (sig < 0 && errno == EAGAIN) continue;
    } else {
      sig = sigwaitinfo(&waitset, NULL);
    }
    if (sig < 0) {
      if (errno == EINTR) continue;
      die("sigwaitinfo");
    }
    if (sig == SIGTERM || sig == SIGINT || sig == SIGHUP) got_term = 1;
  }
  if (main_status < 0) return 125;
  if (WIFEXITED(main_status)) return WEXITSTATUS(main_status);
  if (WIFSIGNALED(main_status)) return 128 + WTERMSIG(main_status);
  return 125;
}

int main(int argc, char **argv) {
  int min_abi = 2;
  int probe = 0, want_scope = 0, want_supervise = 0, script_fd = -1;
  struct options o = {0};
  int cmd = -1;

  for (int i = 1; i < argc; i++) {
    const char *a = argv[i];
    int has_value = i + 1 < argc;
    if (strcmp(a, "--") == 0) {
      cmd = i + 1;
      break;
    } else if (strcmp(a, "--probe") == 0) {
      probe = 1;
    } else if (strcmp(a, "--scope") == 0) {
      want_scope = 1;
    } else if (strcmp(a, "--supervise") == 0) {
      want_supervise = 1;
    } else if (strcmp(a, "--merge-stderr") == 0) {
      o.merge_stderr = 1;
    } else if (strcmp(a, "--deny-truncate") == 0) {
      o.deny_truncate = 1;
    } else if (strcmp(a, "--script-fd") == 0 && has_value) {
      script_fd = (int)parse_uint(argv[++i], 1023, "--script-fd");
      if (script_fd <= STDERR_FILENO) fail("--script-fd must be above 2", argv[i]);
    } else if (strcmp(a, "--min-abi") == 0 && has_value) {
      min_abi = (int)parse_uint(argv[++i], 1000, "--min-abi");
    } else if (strcmp(a, "--nproc") == 0 && has_value) {
      o.nproc = argv[++i];
      parse_uint(o.nproc, (unsigned long long)RLIM_INFINITY - 1, "--nproc");
    } else if (strcmp(a, "--fsize") == 0 && has_value) {
      o.fsize = argv[++i];
      parse_uint(o.fsize, (unsigned long long)RLIM_INFINITY - 1, "--fsize");
    } else if (strcmp(a, "--oom-adj") == 0 && has_value) {
      // Raising the score needs no privilege; lowering it below the parent's would.
      o.oom_adj = argv[++i];
      parse_uint(o.oom_adj, 1000, "--oom-adj");
    } else {
      fail("unknown or incomplete option", a);
    }
  }

  int abi = (int)syscall(SYS_landlock_create_ruleset, NULL, 0, LL_CREATE_RULESET_VERSION);
  if (abi < 0) {
    fprintf(stderr, "landlock-exec: Landlock unavailable: %s\n", strerror(errno));
    return 125;
  }
  if (abi < min_abi) {
    fprintf(stderr, "landlock-exec: Landlock ABI %d < required %d\n", abi, min_abi);
    return 125;
  }
  if (probe) {
    if (cmd >= 0) fail("--probe takes no command", NULL);
    printf("%d\n", abi);
    return 0;
  }
  if (cmd < 0 || cmd >= argc) fail("missing -- PROGRAM", NULL);

  struct ruleset_attr ra = {0};
  size_t ra_size = sizeof(ra.handled_access_fs);
  ra.handled_access_fs = handled_fs_for(abi);
  if (abi >= 4) {
    ra.handled_access_net = NET_BIND_TCP | NET_CONNECT_TCP;
    ra_size = sizeof(ra.handled_access_fs) + sizeof(ra.handled_access_net);
  }
  if (want_scope && abi >= 6) {
    ra.scoped = SCOPE_ABSTRACT_UNIX | SCOPE_SIGNAL;
    ra_size = sizeof(ra);
  }
  int ruleset = (int)syscall(SYS_landlock_create_ruleset, &ra, ra_size, 0);
  if (ruleset < 0) die("landlock_create_ruleset");

  struct path_ctx pc = {.ruleset = ruleset, .handled = ra.handled_access_fs};
  pc.access = RO;
  pc.var = "LANDLOCK_EXEC_RO";
  for_each_item(pc.var, '\n', add_path_item, &pc);
  pc.access = ROX;
  pc.var = "LANDLOCK_EXEC_ROX";
  for_each_item(pc.var, '\n', add_path_item, &pc);
  pc.access = RW;
  pc.var = "LANDLOCK_EXEC_RW";
  for_each_item(pc.var, '\n', add_path_item, &pc);
  pc.access = RWX;
  pc.var = "LANDLOCK_EXEC_RWX";
  for_each_item(pc.var, '\n', add_path_item, &pc);
  pc.access = SHRINK;
  pc.var = "LANDLOCK_EXEC_SHRINK";
  for_each_item(pc.var, '\n', add_path_item, &pc);
  struct port_ctx tc = {.ruleset = ruleset, .abi = abi};
  for_each_item("LANDLOCK_EXEC_CONNECT_TCP", ',', add_port_item, &tc);

  if (script_fd >= 0) script_to_memfd(script_fd);
  if (!want_supervise) confine_and_exec(ruleset, &o, &argv[cmd]);
  return supervise(ruleset, &o, &argv[cmd]);
}
