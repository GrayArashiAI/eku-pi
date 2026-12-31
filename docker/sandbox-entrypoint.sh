#!/bin/sh
# Runs as root only long enough to install the egress firewall, hand the RPC token to the daemon
# uid and prepare /workspaces; then drops to that uid (group included) with every capability gone
# for good.
set -eu

SANDBOX_UID=10001
TOKEN_SRC=/run/secrets/sandbox_token
TOKEN_DIR=/run/eku
TOKEN_FILE="$TOKEN_DIR/sandbox_token"
WORKSPACES="${WORKSPACES_DIR:-/workspaces}"
# Parent of every run's TMPDIR; the daemon uses the same name (RUN_TMP_DIR_NAME in config.ts).
RUN_TMP="$WORKSPACES/.run-tmp"
# The files every chat reads, under the name the daemon has for them (SHARED_PLACE).
SHARED="$WORKSPACES/shared"
PORTS="${SANDBOX_EGRESS_TCP_PORTS-80,443}"
# iptables -m multiport takes at most 15 ports.
MAX_EGRESS_PORTS=15

fail() {
  echo "sandbox-entrypoint: $*" >&2
  exit 1
}

# An inline token would sit in PID 1's environment; the daemon reads it from the secret file only.
[ -z "${SANDBOX_TOKEN+x}" ] || fail "SANDBOX_TOKEN must not be set; mount the sandbox_token secret instead"

# The rootfs is read-only, so iptables-legacy cannot take its default lock under /run.
export XTABLES_LOCKFILE=/tmp/xtables.lock

# Compose bind-mounts the secret with the host file's owner and mode, which the daemon uid may not
# be able to read. The copy lives on the /run/eku tmpfs and belongs to that uid alone.
[ -f "$TOKEN_SRC" ] || fail "missing secret $TOKEN_SRC (create docker/secrets/sandbox_token)"
cp "$TOKEN_SRC" "$TOKEN_FILE" || fail "cannot copy $TOKEN_SRC"
chmod 0400 "$TOKEN_FILE" || fail "cannot chmod $TOKEN_FILE"
chmod 0700 "$TOKEN_DIR" || fail "cannot chmod $TOKEN_DIR"
chown "$SANDBOX_UID:$SANDBOX_UID" "$TOKEN_FILE" "$TOKEN_DIR" || fail "cannot chown $TOKEN_FILE"

# Only these three: entity and run directories below are created by the daemon with its own uid.
# Bash runs share that uid, and Landlock does not cover chmod, so none of these may belong to it: a
# run could chmod it to 000 and lock the daemon out of every workspace, or every chat out of the
# shared files. Root owns them and the group gets what the daemon needs: creating entries, listing
# the run root to clear what runs left behind when the daemon died, and listing the shared files.
mkdir -p "$WORKSPACES" "$RUN_TMP" "$SHARED" ||
  fail "cannot create $WORKSPACES, $RUN_TMP and $SHARED"
chown "root:$SANDBOX_UID" "$WORKSPACES" "$RUN_TMP" "$SHARED" ||
  fail "cannot chown $WORKSPACES, $RUN_TMP and $SHARED"
chmod 0730 "$WORKSPACES" || fail "cannot chmod $WORKSPACES"
chmod 0770 "$RUN_TMP" "$SHARED" || fail "cannot chmod $RUN_TMP and $SHARED"

case "$PORTS" in
  "") ;;
  *[!0-9,]* | ,* | *, | *,,*) fail "SANDBOX_EGRESS_TCP_PORTS must be comma-separated ports: $PORTS" ;;
esac
PORT_COUNT=$(printf '%s' "$PORTS" | awk -F, '{ print NF }')
[ "${PORT_COUNT:-0}" -le "$MAX_EGRESS_PORTS" ] ||
  fail "SANDBOX_EGRESS_TCP_PORTS lists more than $MAX_EGRESS_PORTS ports"

# The daemon never opens outbound connections, so everything new leaving the container comes from a
# bash run: DNS through Docker's resolver on loopback, then TCP to public addresses on the listed
# ports only. Without these rules a run could reach the LAN, the host and cloud metadata, so a
# failure here stops the container instead of starting without them.
command -v iptables >/dev/null 2>&1 || fail "iptables is not installed"
ipt() {
  iptables -w "$@" || fail "iptables $* failed (is NET_ADMIN granted?)"
}
# Where Docker has DNS servers of its own (dns in daemon.json or in the Compose file), its resolver
# asks them from inside this container. It does so under another uid than the runs, which still
# reach no DNS server themselves. A kernel without the owner match goes without the exception.
allow_docker_dns() {
  for protocol in udp tcp; do
    "$1" -w -A OUTPUT -p "$protocol" --dport 53 -m owner ! --uid-owner "$SANDBOX_UID" -j ACCEPT ||
      echo "sandbox-entrypoint: $1 cannot let Docker's DNS queries through" >&2
  done
}
ipt -F OUTPUT
ipt -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
# Loopback carries Docker's DNS (127.0.0.11) and the daemon port; Landlock keeps runs off the
# daemon port (ABI 4+).
ipt -A OUTPUT -o lo -j ACCEPT
allow_docker_dns iptables
ipt -A OUTPUT -p udp -j REJECT
for range in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 \
  192.0.0.0/24 192.168.0.0/16 198.18.0.0/15 224.0.0.0/4 240.0.0.0/4; do
  ipt -A OUTPUT -d "$range" -j REJECT
done
if [ -n "$PORTS" ]; then
  ipt -A OUTPUT -p tcp -m multiport --dports "$PORTS" -j ACCEPT
fi
ipt -A OUTPUT -j REJECT

# No IPv6 egress at all: a global v6 address can still be a LAN host, and v4 rules do not see it.
if [ -e /proc/net/if_inet6 ]; then
  command -v ip6tables >/dev/null 2>&1 || fail "ip6tables is not installed"
  ip6t() {
    ip6tables -w "$@" || fail "ip6tables $* failed"
  }
  ip6t -F OUTPUT
  ip6t -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  ip6t -A OUTPUT -o lo -j ACCEPT
  allow_docker_dns ip6tables
  ip6t -A OUTPUT -j REJECT
fi

exec setpriv --reuid="$SANDBOX_UID" --regid="$SANDBOX_UID" --clear-groups --no-new-privs \
  --inh-caps=-all --ambient-caps=-all --bounding-set=-all \
  env SANDBOX_TOKEN_FILE="$TOKEN_FILE" node /app/apps/sandbox/dist/index.js
