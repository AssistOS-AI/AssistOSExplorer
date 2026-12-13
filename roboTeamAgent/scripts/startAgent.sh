#!/bin/sh
set -eu

# Required source mounts must be usable before either readiness surface opens.
required_skills_check="${ROBOTEAM_REQUIRED_SKILLS_CHECK:-/code/scripts/check-required-skills.mjs}"
node "$required_skills_check"

# Fresh per launch, shared only by AgentServer callbacks and the HTTP service.
ROBOTEAM_INTERNAL_TOKEN=$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')
export ROBOTEAM_INTERNAL_TOKEN

export ROBOTEAM_SERVICE_HOST="${ROBOTEAM_SERVICE_HOST:-0.0.0.0}"
export ROBOTEAM_SERVICE_PORT="${ROBOTEAM_SERVICE_PORT:-3001}"
export ROBOTEAM_MCP_PORT="${ROBOTEAM_MCP_PORT:-${PORT:-7000}}"

agent_server_script="${ROBOTEAM_AGENT_SERVER_SCRIPT:-/Agent/server/AgentServer.sh}"
service_main="${ROBOTEAM_SERVICE_MAIN:-/code/server/main.mjs}"
service_check="${ROBOTEAM_SERVICE_CHECK:-/code/scripts/check-service.mjs}"

# The service prepares every robot through RoboWork before it listens, about half a second per robot, so the wait
# for it cannot be a fixed few seconds: a workspace with many robots would never start. Both children are watched
# during the wait, so a service that dies still fails the container at once; the limit only ends a start that hangs.
# A leading zero would be read as octal and a very long value would overflow, so both are refused here, before
# either child starts.
startup_wait_seconds="${ROBOTEAM_STARTUP_WAIT_SECONDS:-600}"
case "$startup_wait_seconds" in
    ''|*[!0-9]*|0*|???????*)
        echo "ROBOTEAM_STARTUP_WAIT_SECONDS must be a whole number of seconds from 1 to 999999, without a leading zero" >&2
        exit 1 ;;
esac

# Tool cancellation and container shutdown both use TERM. Share the lifecycle
# state before signalling children so MCP launchers can distinguish them.
ROBOTEAM_LIFECYCLE_FILE=$(mktemp)
export ROBOTEAM_LIFECYCLE_FILE

# Exit notices: each child runs under a watcher subshell that writes its role to this FIFO when the child ends,
# so the steady-state loop blocks in one read instead of polling. The FIFO is opened read-write on fd 3, so a read
# never sees end of file, and its directory is removed at once. Children are started with fd 3 closed.
notice_dir=$(mktemp -d)
mkfifo "$notice_dir/n"
exec 3<>"$notice_dir/n"
rm -rf "$notice_dir"

# start_watched <role> <command...> sets WATCHED_PID to the watcher and WATCHED_DIR to its state directory. The watcher
# has no TERM handler: a signal handler can interrupt its wait, and bash 5.3 then loses the exit status of a child that
# was reaped at that moment, so a clean exit could be reported as 143. TERM goes to the child instead, through
# stop_watched; the watcher only waits, so its exit status is the child's. A child that was not yet started when a stop
# was requested is never started (marker "t"), and the claim directory "k" keeps the TERM to one.
start_watched() {
    watched_role="$1"
    shift
    WATCHED_DIR=$(mktemp -d)
    (
        set +e
        d="$WATCHED_DIR"
        ( [ -e "$d/t" ] && exit 143; exec "$@" ) 3>&- &
        c=$!
        printf '%s\n' "$c" > "$d/pid.tmp"
        mv "$d/pid.tmp" "$d/pid"
        # A stop requested before the pid was published did not see it: it is forwarded here, once.
        if [ -e "$d/t" ] && mkdir "$d/k" 2>/dev/null; then
            kill -TERM "$c" 2>/dev/null
        fi
        wait "$c"
        s=$?
        # Emptied, not removed: a stop that reads it now finds no pid, and one that reads later never signals a recycled one.
        : > "$d/pid"
        printf '%s\n' "$watched_role" >&3
        exit "$s"
    ) &
    WATCHED_PID=$!
}

# stop_watched <state directory> sends one TERM to the watched child, or has the watcher send it once it knows the pid.
stop_watched() {
    : > "$1/t"
    if [ -s "$1/pid" ] && mkdir "$1/k" 2>/dev/null; then
        stop_pid=
        read -r stop_pid < "$1/pid" || :
        if [ -n "$stop_pid" ]; then
            kill -TERM "$stop_pid" 2>/dev/null || :
        fi
    fi
    return 0
}

start_watched mcp env PORT="$ROBOTEAM_MCP_PORT" sh "$agent_server_script"
MCP_PID="$WATCHED_PID"
MCP_DIR="$WATCHED_DIR"

start_watched service node "$service_main"
SERVICE_PID="$WATCHED_PID"
SERVICE_DIR="$WATCHED_DIR"

cleanup() {
    echo stopping > "$ROBOTEAM_LIFECYCLE_FILE"
    stop_watched "$SERVICE_DIR"
    stop_watched "$MCP_DIR"
    wait "$SERVICE_PID" 2>/dev/null || true
    wait "$MCP_PID" 2>/dev/null || true
    rm -rf "$SERVICE_DIR" "$MCP_DIR"
    rm -f "$ROBOTEAM_LIFECYCLE_FILE"
}

# Ploinky's targeted restart sends TERM and accepts only exit 0 as the
# acknowledgement that the drain completed. Send one TERM to each child,
# wait for both, and exit 0 only when both shut down cleanly; otherwise exit
# with the first non-zero status, the service's before AgentServer's. The
# trap is installed only after both PIDs are recorded, so an earlier TERM
# keeps the default signal status and fails the drain.
drain() {
    set +e
    trap '' HUP INT TERM
    echo "RoboTeam received TERM; stopping service and AgentServer" >&2
    echo stopping > "$ROBOTEAM_LIFECYCLE_FILE"
    stop_watched "$SERVICE_DIR"
    stop_watched "$MCP_DIR"
    drain_status=0
    for child_pid in "$SERVICE_PID" "$MCP_PID"; do
        wait "$child_pid"
        child_status="$?"
        if [ "$drain_status" -eq 0 ]; then
            drain_status="$child_status"
        fi
    done
    if [ "$drain_status" -ne 0 ]; then
        echo "RoboTeam drain failed with status $drain_status" >&2
    fi
    # Both children are reaped; cleanup must not signal their recycled PIDs.
    trap - EXIT
    rm -rf "$SERVICE_DIR" "$MCP_DIR"
    rm -f "$ROBOTEAM_LIFECYCLE_FILE"
    exit "$drain_status"
}
trap 'exit 130' INT
trap drain TERM
trap cleanup EXIT

child_exit_status() {
    child_pid="$1"
    set +e
    wait "$child_pid"
    child_status="$?"
    set -e
    if [ "$child_status" -eq 0 ]; then
        child_status=1
    fi
    return "$child_status"
}

service_ready=0
startup_deadline=$(($(date +%s) + startup_wait_seconds))
while [ "$(date +%s)" -lt "$startup_deadline" ]; do
    if node "$service_check"; then
        service_ready=1
        break
    fi
    if ! kill -0 "$SERVICE_PID" 2>/dev/null; then
        echo "RoboTeam service exited during startup" >&2
        child_exit_status "$SERVICE_PID"
    fi
    if ! kill -0 "$MCP_PID" 2>/dev/null; then
        echo "RoboTeam AgentServer exited during startup" >&2
        child_exit_status "$MCP_PID"
    fi
    sleep 0.1
done

if [ "$service_ready" -ne 1 ]; then
    echo "RoboTeam service did not become ready within ${startup_wait_seconds} seconds" >&2
    exit 1
fi

# Block until a watcher reports. The first notice only says which child ended; the service is checked first, as
# before, and a watcher that wrote its notice but has not exited yet is still taken as gone.
while :; do
    if ! read -r who <&3; then
        echo "RoboTeam exit notice failed" >&2
        exit 1
    fi
    # When AgentServer ends first, give a service that is dying at the same time one short wait, so the
    # service is still reported first. It is paid only after a child has died.
    if [ "$who" = mcp ] && kill -0 "$SERVICE_PID" 2>/dev/null; then
        sleep 0.05
    fi
    if [ "$who" = service ] || ! kill -0 "$SERVICE_PID" 2>/dev/null; then
        echo "RoboTeam service exited; stopping AgentServer" >&2
        child_exit_status "$SERVICE_PID"
    fi
    if [ "$who" = mcp ] || ! kill -0 "$MCP_PID" 2>/dev/null; then
        echo "RoboTeam AgentServer exited; stopping service" >&2
        child_exit_status "$MCP_PID"
    fi
done
