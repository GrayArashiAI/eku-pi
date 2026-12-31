#!/bin/bash
# Checks landlock-exec against the kernel. Linux with Landlock, gcc, bash and procps are required.
# Usage: test.sh [path/to/landlock-exec.c]
# As root, every process of the test runs as uid 65534 (setpriv), like the daemon and its runs
# share one uid in the container, so DAC never masks a Landlock gap. Landlock applies to root
# as well; the drop is about realism, not about Landlock needing it.
set -u

for tool in gcc ps pgrep pkill; do
  command -v "$tool" >/dev/null || { echo "$tool is required" >&2; exit 1; }
done

SRC="${1:-$(dirname "$0")/landlock-exec.c}"
T="$(mktemp -d /tmp/eku-native-test.XXXXXX)"
HELPER="$T/bin/landlock-exec"
FAILURES=0
OUTSIDE_PID=""

BOMB_MARKER=eku-forkbomb

# Stops, then kills, every process of the fork-bomb checks, however fast the tree regrows.
kill_bombs() {
  local i
  for i in $(seq 50); do
    pgrep -f "$BOMB_MARKER" >/dev/null || return 0
    pkill -STOP -f "$BOMB_MARKER"
    pkill -KILL -f "$BOMB_MARKER"
    sleep 0.1
  done
}

cleanup() {
  [ -n "$OUTSIDE_PID" ] && kill "$OUTSIDE_PID" 2>/dev/null
  kill_bombs
  rm -rf "$T"
}
trap cleanup EXIT

mkdir -p "$T/bin" "$T/ws/a/.tmp/run" "$T/ws/b" "$T/ws/c"
gcc -O2 -Wall -Wextra -Werror -o "$HELPER" "$SRC" || { echo "FAIL: compile"; exit 1; }
echo TOP_SECRET_B > "$T/ws/b/secret"
echo keep > "$T/ws/c/keep"
echo trunc > "$T/ws/c/trunc"
head -c 5000 /dev/zero > "$T/ws/c/big"
mkdir "$T/ws/c/olddir"
# A tree that keeps forking into new process groups, regrowing as fast as RLIMIT_NPROC allows.
cat > "$T/ws/a/$BOMB_MARKER.pl" <<'EOF'
sub spawn { while (1) { my $p = fork(); if (defined $p && $p == 0) { setpgrp(0, 0); spawn(); } } }
spawn();
EOF

if [ "$(id -u)" = 0 ]; then
  chown -R 65534:65534 "$T/ws"
  # The workspaces root belongs to root, as the entrypoint sets it up, so a run cannot chmod it.
  # Group read is granted here on purpose, so that Landlock, not DAC, is what denies listing it.
  chown root:65534 "$T/ws"
  chmod 0770 "$T/ws"
  chmod 755 "$T" "$T/bin"
  RUN_AS=(setpriv --reuid=65534 --regid=65534 --clear-groups --no-new-privs)
  RUN_UID=65534
else
  RUN_AS=()
  RUN_UID="$(id -u)"
fi
# RLIMIT_NPROC counts every process of the uid, so the fork-bomb limit sits above what it already
# runs; as root the uid is 65534, which is otherwise nearly idle, like the daemon's uid.
BOMB_NPROC=$(($(ps -L -u "$RUN_UID" --no-headers | wc -l) + 128))

ABI="$("$HELPER" --probe)" || { echo "FAIL: Landlock unavailable on this kernel"; exit 1; }
echo "landlock ABI $ABI"

nl=$'\n'
ROX="/usr${nl}/bin${nl}/lib"
[ -e /lib64 ] && ROX="$ROX${nl}/lib64"
WS="$T/ws/a"
FLAGS=(--min-abi 2 --scope --supervise --merge-stderr --nproc 4096 --fsize 1048576 --oom-adj 1000)

# A process outside every run, same uid, with a marker in its environment.
"${RUN_AS[@]}" env -i EKU_OUTSIDE_MARKER=outside-secret sleep 300 &
OUTSIDE_PID=$!

# confined [extra-ro-path] -- command...: runs a command the way the daemon does.
confined() {
  local extra_ro=""
  if [ "$1" != "--" ]; then extra_ro="$nl$1"; shift; fi
  shift
  "${RUN_AS[@]}" env -i PATH=/usr/bin:/bin HOME="$WS" TMPDIR="$WS/.tmp/run" \
    LANDLOCK_EXEC_ROX="$ROX" \
    LANDLOCK_EXEC_RO="/etc${nl}/dev/urandom$extra_ro" \
    LANDLOCK_EXEC_RW="/dev/null${nl}$WS/.tmp/run" \
    LANDLOCK_EXEC_RWX="$WS" \
    LANDLOCK_EXEC_CONNECT_TCP="80,443" \
    "$HELPER" "${FLAGS[@]}" -- "$@"
}

# shrink_confined -- command...: a run in workspace c while it is over quota.
SHRINK_WS="$T/ws/c"
shrink_confined() {
  shift
  (cd "$SHRINK_WS" && "${RUN_AS[@]}" env -i PATH=/usr/bin:/bin HOME="$SHRINK_WS" \
    LANDLOCK_EXEC_ROX="$ROX" \
    LANDLOCK_EXEC_RO="/etc${nl}/dev/urandom" \
    LANDLOCK_EXEC_RW="/dev/null" \
    LANDLOCK_EXEC_SHRINK="$SHRINK_WS" \
    "$HELPER" --min-abi 2 --scope --supervise --merge-stderr --nproc 4096 --fsize 0 -- "$@")
}

# check NAME ok|fail PATTERN -- command...: the exit status must match, and the output must
# match PATTERN (an extended regex, per line) when it is not empty.
check() {
  local name="$1" expect="$2" pattern="$3"
  shift 4
  local out rc
  out="$(cd "$WS" && "$@" 2>&1)"
  rc=$?
  local good=1
  if [ "$expect" = ok ] && [ "$rc" -ne 0 ]; then good=0; fi
  if [ "$expect" = fail ] && [ "$rc" -eq 0 ]; then good=0; fi
  if [ -n "$pattern" ] && ! printf '%s\n' "$out" | grep -qE -- "$pattern"; then good=0; fi
  if [ "$good" = 1 ]; then
    echo "ok   $name"
  else
    echo "FAIL $name (rc=$rc): $(printf '%s' "$out" | tr '\n' ' ' | cut -c1-200)"
    FAILURES=$((FAILURES + 1))
  fi
}

stdout_only_merged() {
  confined -- /bin/bash -c 'echo one; echo two >&2; echo three' 2>/dev/null | tr '\n' ' '
}

# The daemon hands the script over a socket; a socket cannot be opened through /dev/fd, so the
# helper copies it into a memfd. python3 provides the socketpair when it is installed, and a
# pipe stands in otherwise.
script_on_fd3() {
  local script='echo from-fd3'
  if command -v python3 >/dev/null 2>&1; then
    "${RUN_AS[@]}" env WS="$WS" ROX="$ROX" HELPER="$HELPER" SCRIPT="$script" python3 -c '
import os, socket, subprocess
a, b = socket.socketpair()
sender = a.dup()
a.close()
if b.fileno() != 3:
    os.dup2(b.fileno(), 3)
    b.close()
else:
    os.set_inheritable(3, True)
    b.detach()
env = {"PATH": "/usr/bin:/bin", "LANDLOCK_EXEC_ROX": os.environ["ROX"], "LANDLOCK_EXEC_RO": "/etc",
       "LANDLOCK_EXEC_RW": "/dev/null", "LANDLOCK_EXEC_RWX": os.environ["WS"]}
p = subprocess.Popen([os.environ["HELPER"], "--scope", "--supervise", "--merge-stderr", "--script-fd", "3",
                      "--", "/bin/bash", "--noprofile", "--norc", "/dev/fd/3"],
                     cwd=os.environ["WS"], env=env, pass_fds=(3,))
os.close(3)
sender.sendall(os.environ["SCRIPT"].encode())
sender.shutdown(socket.SHUT_WR)
raise SystemExit(p.wait())'
  else
    "${RUN_AS[@]}" env WS="$WS" ROX="$ROX" HELPER="$HELPER" SCRIPT="$script" /bin/bash -c '
      exec 3< <(printf "%s" "$SCRIPT")
      cd "$WS" && exec env -i PATH=/usr/bin:/bin LANDLOCK_EXEC_ROX="$ROX" LANDLOCK_EXEC_RO=/etc \
        LANDLOCK_EXEC_RW=/dev/null LANDLOCK_EXEC_RWX="$WS" "$HELPER" --scope --supervise \
        --merge-stderr --script-fd 3 -- /bin/bash --noprofile --norc /dev/fd/3'
  fi
}

check "probe rejects a higher minimum ABI" fail "required 99" -- "$HELPER" --probe --min-abi 99
check "unknown option fails before exec" fail "unknown or incomplete option" -- \
  "$HELPER" --ro / -- true
check "relative path in the environment fails" fail "relative path" -- \
  env LANDLOCK_EXEC_RO=etc "$HELPER" -- true
check "empty list item fails" fail "empty item" -- \
  env LANDLOCK_EXEC_RO="/etc${nl}${nl}/usr" "$HELPER" -- true
check "bad port fails" fail "LANDLOCK_EXEC_CONNECT_TCP" -- \
  env LANDLOCK_EXEC_CONNECT_TCP=80,x "$HELPER" -- true

check "write, mkdir and rename inside the workspace" ok "^x$" -- \
  confined -- /bin/bash -c 'echo x > f && mkdir -p d && mv f d/f && cat d/f'
check "read another workspace is denied" fail "Permission denied" -- \
  confined -- /bin/cat "$T/ws/b/secret"
check "list the workspaces root is denied" fail "Permission denied" -- \
  confined -- /bin/ls "$T/ws"
check "symlink to another workspace is not readable" fail "Permission denied" -- \
  confined -- /bin/bash -c "ln -sf $T/ws/b/secret link && cat link"
check "write to /tmp is denied" fail "Permission denied" -- \
  confined -- /bin/bash -c 'echo x > /tmp/eku-native-escape'
check "outside environ is denied with /proc granted" fail "Permission denied" -- \
  confined /proc -- /bin/cat "/proc/$OUTSIDE_PID/environ"
check "helper config is not in the command environment" ok "^clean$" -- \
  confined -- /bin/bash -c 'env | grep -q LANDLOCK_EXEC && echo leaked || echo clean'
# The path is read from a file: putting it in this command's argv would itself place it in the
# supervisor's command line, which ends with the command.
printf '%s\n' "$WS" > "$WS/expected-path"
check "workspace path is not in the supervisor command line" ok "^clean$" -- \
  confined /proc -- /bin/bash -c \
  "tr '\\0' ' ' < /proc/\$PPID/cmdline | grep -qF -f expected-path && echo leaked || echo clean"
check "script on fd 3 without /proc" ok "^from-fd3$" -- script_on_fd3
check "stdout and stderr stay in order" ok "^one two three $" -- stdout_only_merged
check "file size limit fails the write, not the script" ok "^rc=1 size=1048576$" -- \
  confined -- /bin/bash -c 'head -c 2000000 /dev/urandom > big 2>/dev/null; echo "rc=$? size=$(stat -c %s big)"'
check "oom_score_adj applies to the command" ok "^1000$" -- \
  confined /proc -- /bin/cat /proc/self/oom_score_adj
check "exit status passes through" fail "" -- confined -- /bin/bash -c 'exit 7'
check "nested helper cannot widen access" fail "" -- \
  confined -- "$HELPER" -- /bin/cat "$T/ws/b/secret"

# The limit of the core file size, which nothing here depends on, stands for all of them.
core_limit_of() { awk '/^Max core file size/ { print $5, $6 }' "/proc/$1/limits"; }
core_limit="$(core_limit_of "$OUTSIDE_PID")"
check "setting the limits of a process outside the run is denied" fail "Operation not permitted" -- \
  confined -- /usr/bin/prlimit --pid "$OUTSIDE_PID" --core=0:0
check "its limits stay as they were" ok "^same$" -- \
  /bin/bash -c "$(declare -f core_limit_of); [ \"\$(core_limit_of $OUTSIDE_PID)\" = '$core_limit' ] && echo same"
check "a run still sets its own limits" ok "^64 32$" -- \
  confined -- /bin/bash -c 'ulimit -n 64 && echo "$(ulimit -n) $(prlimit --nofile=32:32 bash -c "ulimit -n")"'

# The same for the settings that decide how much CPU time a process gets.
schedule_of() { echo "$(chrt -p "$1" | awk '{ print $NF }' | xargs) $(ps -o ni= -p "$1" | xargs) $(taskset -p "$1" | awk '{ print $NF }') $(ionice -p "$1")"; }
schedule="$(schedule_of "$OUTSIDE_PID")"
check "setting the priority of a process outside the run is denied" fail "Operation not permitted" -- \
  confined -- /usr/bin/renice -n 5 -p "$OUTSIDE_PID"
check "setting the priority of every process of the uid is denied" fail "Operation not permitted" -- \
  confined -- /bin/bash -c 'renice -n 5 -u "$(id -u)"'
check "setting the scheduling policy of a process outside the run is denied" fail "Operation not permitted" -- \
  confined -- /usr/bin/chrt --idle --pid 0 "$OUTSIDE_PID"
check "setting the CPUs of a process outside the run is denied" fail "Operation not permitted" -- \
  confined -- /usr/bin/taskset --pid 1 "$OUTSIDE_PID"
check "setting the I/O priority of a process outside the run is denied" fail "Operation not permitted" -- \
  confined -- /usr/bin/ionice --class 3 --pid "$OUTSIDE_PID"
check "its schedule stays as it was" ok "^same$" -- \
  /bin/bash -c "$(declare -f schedule_of); [ \"\$(schedule_of $OUTSIDE_PID)\" = '$schedule' ] && echo same"
check "a run still sets its own schedule" ok "^5 idle SCHED_IDLE 1$" -- \
  confined -- /bin/bash -c \
  'cpu="$(taskset -cp $$ | sed "s/.*: *//; s/[,-].*//")"; echo "$(nice -n 5 nice) $(ionice -c 3 ionice) $(chrt --idle 0 chrt -p 0 | sed -n "s/.*policy: //p") $(taskset -c "$cpu" nproc)"'

if [ "$(id -u)" = 0 ]; then
  # Landlock does not cover chmod; only ownership keeps a run from locking every workspace.
  check "a run cannot chmod the workspaces root" fail "Operation not permitted" -- \
    confined -- /bin/chmod 000 "$T/ws"
  check "the daemon uid can still create a workspace" ok "" -- \
    "${RUN_AS[@]}" mkdir "$T/ws/d"
fi

check "over quota: reading, deleting and truncating work" ok "^0$" -- \
  shrink_confined -- /bin/bash -c 'cat keep >/dev/null && rm big && rmdir olddir && : > trunc && stat -c %s trunc'
check "over quota: a new file is denied" fail "Permission denied" -- \
  shrink_confined -- /bin/bash -c 'echo x > new'
check "over quota: an empty file is denied" fail "Permission denied" -- \
  shrink_confined -- /usr/bin/touch empty
check "over quota: a directory is denied" fail "Permission denied" -- \
  shrink_confined -- /bin/mkdir dir
check "over quota: a symlink is denied" fail "Permission denied" -- \
  shrink_confined -- /bin/ln -s keep link
check "over quota: a hard link is denied" fail "Permission denied" -- \
  shrink_confined -- /bin/ln keep hard
check "over quota: a FIFO is denied" fail "Permission denied" -- \
  shrink_confined -- /usr/bin/mkfifo fifo
check "over quota: a rename is denied" fail "Permission denied" -- \
  shrink_confined -- /bin/mv keep moved

if [ "$ABI" -ge 4 ]; then
  check "TCP to a port outside the list is denied" fail "Permission denied" -- \
    confined -- /bin/bash -c 'exec 3<>/dev/tcp/127.0.0.1/4100'
  out="$(cd "$WS" && confined -- /bin/bash -c 'exec 3<>/dev/tcp/127.0.0.1/443' 2>&1)"
  if printf '%s' "$out" | grep -q "Permission denied"; then
    echo "FAIL TCP to a listed port is allowed: $out"
    FAILURES=$((FAILURES + 1))
  else
    echo "ok   TCP to a listed port is allowed"
  fi
fi
if [ "$ABI" -ge 6 ]; then
  check "signalling a process outside the run is denied" fail "" -- \
    confined -- /bin/bash -c "kill -0 $OUTSIDE_PID"
fi

# Supervisor: background processes of every kind end with the run.
(cd "$WS" && confined -- /bin/bash -c \
  'sleep 4001 & setsid sleep 4002 & (sleep 4003 &); nohup sleep 4004 >/dev/null 2>&1 & echo started' \
  >/dev/null 2>&1)
sleep 0.3
left="$(pgrep -fc '^sleep 400[1-4]$')"
if [ "$left" = 0 ]; then
  echo "ok   background processes end with the run"
else
  echo "FAIL background processes end with the run (left: $left)"
  FAILURES=$((FAILURES + 1))
fi

# Supervisor: SIGTERM mid-run kills the tree, setsid escapees included, and reports 128+9.
# exec keeps one pid from setpriv through env to the helper, so $! is the supervisor.
(
  cd "$WS" && exec "${RUN_AS[@]}" env -i PATH=/usr/bin:/bin LANDLOCK_EXEC_ROX="$ROX" \
    LANDLOCK_EXEC_RO=/etc LANDLOCK_EXEC_RW=/dev/null LANDLOCK_EXEC_RWX="$WS" \
    "$HELPER" "${FLAGS[@]}" -- /bin/bash -c 'sleep 4011 & setsid sleep 4012 & sleep 4013'
) >/dev/null 2>&1 &
supervisor=$!
sleep 0.5
running="$(pgrep -fc '^sleep 401[1-3]$')"
kill -TERM "$supervisor"
wait "$supervisor"
rc=$?
sleep 0.3
left="$(pgrep -fc '^sleep 401[1-3]$')"
if [ "$running" = 3 ] && [ "$left" = 0 ] && [ "$rc" = 137 ]; then
  echo "ok   SIGTERM to the supervisor kills the whole run"
else
  echo "FAIL SIGTERM to the supervisor kills the whole run (rc=$rc, running: $running, left: $left)"
  FAILURES=$((FAILURES + 1))
fi

# bomb_run NAME TERM_AFTER COMMAND...: runs COMMAND confined with the daemon's NPROC limit, sends
# SIGTERM to the supervisor after TERM_AFTER seconds unless that is 0, and requires the supervisor
# to finish within 10 s with no process of the tree left. A SIGKILL watchdog keeps the test from
# hanging when it does not.
bomb_run() {
  local name="$1" term_after="$2"
  shift 2
  local started=$SECONDS
  (
    cd "$WS" && exec "${RUN_AS[@]}" env -i PATH=/usr/bin:/bin LANDLOCK_EXEC_ROX="$ROX" \
      LANDLOCK_EXEC_RO=/etc LANDLOCK_EXEC_RW=/dev/null LANDLOCK_EXEC_RWX="$WS" \
      "$HELPER" --min-abi 2 --scope --supervise --merge-stderr --nproc "$BOMB_NPROC" -- "$@"
  ) >/dev/null 2>&1 &
  local supervisor=$!
  # Its output is dropped because killing the subshell leaves the sleep running, which would hold
  # a pipe that captures this script open.
  (sleep 30 && kill -KILL "$supervisor") >/dev/null 2>&1 &
  local watchdog=$!
  if [ "$term_after" != 0 ]; then
    sleep "$term_after"
    kill -TERM "$supervisor"
  fi
  wait "$supervisor"
  local took=$((SECONDS - started))
  kill "$watchdog" 2>/dev/null
  wait "$watchdog" 2>/dev/null
  sleep 0.3
  local left
  left="$(pgrep -fc "$BOMB_MARKER")"
  if [ "$took" -le 10 ] && [ "$left" = 0 ]; then
    echo "ok   $name"
  else
    echo "FAIL $name (took ${took}s, left: $left)"
    FAILURES=$((FAILURES + 1))
    kill_bombs
  fi
}

# exec, because the tree may have taken every process by then, and bash tries a fork again for 15 s.
bomb_run "a fork tree in new process groups ends with the run" 0 \
  /bin/bash -c "perl $BOMB_MARKER.pl & exec sleep 1"
bomb_run "SIGTERM ends a fork tree in new process groups" 1 /usr/bin/perl "$BOMB_MARKER.pl"

if [ "$FAILURES" -ne 0 ]; then
  echo "$FAILURES native check(s) failed"
  exit 1
fi
echo "all native checks passed"
