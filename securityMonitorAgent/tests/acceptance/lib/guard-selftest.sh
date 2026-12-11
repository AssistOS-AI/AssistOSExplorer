#!/usr/bin/env bash
# Negative and positive controls for the acceptance guard. It starts no container, runs no podman and touches no
# network: it feeds fixed strings to lib/guard.sh and lib/guard.mjs and requires both to give the expected verdict.
# Exit status 0 only when every case gave the expected verdict in both forms.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=guard.sh
. "$HERE/guard.sh"

failures=0
total=0

# id | expected | authorized | box | workspace | base url   (fields separated by a tab)
run_case() {
    local id="$1" expected="$2" authorized="$3" box="$4" workspace="$5" url="$6"
    local shell_verdict node_verdict
    total=$((total + 1))
    if secmon_guard_check "$authorized" "$box" "$workspace" "$url" 2>/dev/null; then shell_verdict=ALLOW; else shell_verdict=REFUSE; fi
    if node "$HERE/guard-cli.mjs" "$authorized" "$box" "$workspace" "$url" >/dev/null 2>&1; then node_verdict=ALLOW; else node_verdict=REFUSE; fi
    if [ "$shell_verdict" = "$expected" ] && [ "$node_verdict" = "$expected" ]; then
        printf 'PASS %-34s expected %-6s shell %-6s node %s\n' "$id" "$expected" "$shell_verdict" "$node_verdict"
    else
        printf 'FAIL %-34s expected %-6s shell %-6s node %s\n' "$id" "$expected" "$shell_verdict" "$node_verdict"
        failures=$((failures + 1))
    fi
}

GOOD_BOX="ploinky-box-secmon-acceptance-r1-0123456789ab"
GOOD_WS="/Users/example/work/secmon-acceptance-r1"
GOOD_URL="http://localhost:18091"

run_case "positive control"                 ALLOW  1 "$GOOD_BOX" "$GOOD_WS" "$GOOD_URL"
run_case "authorization unset"              REFUSE "" "$GOOD_BOX" "$GOOD_WS" "$GOOD_URL"
run_case "authorization 0"                  REFUSE 0 "$GOOD_BOX" "$GOOD_WS" "$GOOD_URL"
run_case "authorization true"               REFUSE true "$GOOD_BOX" "$GOOD_WS" "$GOOD_URL"
run_case "box unset"                        REFUSE 1 "" "$GOOD_WS" "$GOOD_URL"
run_case "protected box file-parser"        REFUSE 1 "ploinky-box-file-parser-ccefd59995ab" "$GOOD_WS" "$GOOD_URL"
run_case "protected box dp-e2e"             REFUSE 1 "ploinky-box-dp-e2e-20261209-c8e1bd31083d" "$GOOD_WS" "$GOOD_URL"
run_case "protected box upper case"         REFUSE 1 "PLOINKY-BOX-FILE-PARSER-CCEFD59995AB" "$GOOD_WS" "$GOOD_URL"
run_case "protected family prefix"          REFUSE 1 "ploinky-box-file-parser-000000000000" "$GOOD_WS" "$GOOD_URL"
run_case "box names file-parser inside"     REFUSE 1 "ploinky-box-secmon-acceptance-r1-file-parser-0123456789ab" "$GOOD_WS" "$GOOD_URL"
run_case "box without ploinky-box prefix"   REFUSE 1 "secmon-acceptance-r1" "$GOOD_WS" "$GOOD_URL"
run_case "box with a space"                 REFUSE 1 "ploinky-box-secmon-acceptance-r1 x" "$GOOD_WS" "$GOOD_URL"
run_case "box does not name the workspace"  REFUSE 1 "ploinky-box-other-0123456789ab" "$GOOD_WS" "$GOOD_URL"
run_case "live workspace"                   REFUSE 1 "$GOOD_BOX" "/Users/danielsava/work/file-parser" "$GOOD_URL"
run_case "live workspace trailing slash"    REFUSE 1 "$GOOD_BOX" "/Users/danielsava/work/file-parser/" "$GOOD_URL"
run_case "inside the live workspace"        REFUSE 1 "$GOOD_BOX" "/Users/danielsava/work/file-parser/secmon-acceptance-r1" "$GOOD_URL"
run_case "worktree of the live workspace"   REFUSE 1 "$GOOD_BOX" "/Users/danielsava/work/file-parser/.worktrees/secmon-acceptance-r1" "$GOOD_URL"
run_case "ancestor of the live workspace"   REFUSE 1 "$GOOD_BOX" "/Users/danielsava/work" "$GOOD_URL"
run_case "testExplorerFresh"                REFUSE 1 "$GOOD_BOX" "/Users/danielsava/work/testExplorerFresh" "$GOOD_URL"
run_case "deep-proof"                       REFUSE 1 "$GOOD_BOX" "/Users/danielsava/work/deep-proof" "$GOOD_URL"
run_case "root"                             REFUSE 1 "$GOOD_BOX" "/" "$GOOD_URL"
run_case "relative workspace"               REFUSE 1 "$GOOD_BOX" "work/secmon-acceptance-r1" "$GOOD_URL"
run_case "dot-dot workspace"                REFUSE 1 "$GOOD_BOX" "/Users/example/work/../work/secmon-acceptance-r1" "$GOOD_URL"
run_case "wrong folder name"                REFUSE 1 "ploinky-box-scratch-0123456789ab" "/Users/example/work/scratch" "$GOOD_URL"
run_case "port 8080"                        REFUSE 1 "$GOOD_BOX" "$GOOD_WS" "http://localhost:8080"
run_case "port 8081"                        REFUSE 1 "$GOOD_BOX" "$GOOD_WS" "http://localhost:8081"
run_case "port 7882"                        REFUSE 1 "$GOOD_BOX" "$GOOD_WS" "http://127.0.0.1:7882"
run_case "https origin"                     REFUSE 1 "$GOOD_BOX" "$GOOD_WS" "https://localhost:18091"
run_case "remote origin"                    REFUSE 1 "$GOOD_BOX" "$GOOD_WS" "http://explorer-qa.axiologic.dev:18091"
run_case "origin with a path"               REFUSE 1 "$GOOD_BOX" "$GOOD_WS" "http://localhost:18091/x"
run_case "positive control, 127.0.0.1"     ALLOW  1 "$GOOD_BOX" "$GOOD_WS" "http://127.0.0.1:18091"

# ---- the release gate's own fixture: ports 8080 and 7882 only for this exact workspace with this exact Box name ----
GATE_WS="/Users/danielsava/work/testExplorerFresh"
GATE_BOX="ploinky-box-testexplorerfresh-0123456789ab"
run_case "gate: accepted on 8080"               ALLOW  1 "$GATE_BOX" "$GATE_WS" "http://localhost:8080"
run_case "gate: accepted on 8080, 127.0.0.1"    ALLOW  1 "$GATE_BOX" "$GATE_WS" "http://127.0.0.1:8080"
run_case "gate: accepted on 7882"               ALLOW  1 "$GATE_BOX" "$GATE_WS" "http://localhost:7882"
run_case "gate: accepted on another port"       ALLOW  1 "$GATE_BOX" "$GATE_WS" "http://localhost:18091"
run_case "gate: 8081 stays refused"             REFUSE 1 "$GATE_BOX" "$GATE_WS" "http://localhost:8081"
run_case "gate: 7000 stays refused"             REFUSE 1 "$GATE_BOX" "$GATE_WS" "http://localhost:7000"
run_case "gate: authorization unset"            REFUSE "" "$GATE_BOX" "$GATE_WS" "http://localhost:8080"
run_case "gate: authorization 0"                REFUSE 0 "$GATE_BOX" "$GATE_WS" "http://localhost:8080"
run_case "8080 with another workspace"          REFUSE 1 "$GOOD_BOX" "$GOOD_WS" "http://localhost:8080"
run_case "7882 with another workspace"          REFUSE 1 "$GOOD_BOX" "$GOOD_WS" "http://localhost:7882"
run_case "8080, gate Box name, other workspace" REFUSE 1 "$GATE_BOX" "$GOOD_WS" "http://localhost:8080"
run_case "gate Box name, other workspace, port" REFUSE 1 "$GATE_BOX" "$GOOD_WS" "$GOOD_URL"
run_case "8080, other Box name, gate workspace" REFUSE 1 "$GOOD_BOX" "$GATE_WS" "http://localhost:8080"
run_case "gate workspace, other Box, port 18091" REFUSE 1 "$GOOD_BOX" "$GATE_WS" "$GOOD_URL"
run_case "gate: Box name with upper case"       REFUSE 1 "ploinky-box-testExplorerFresh-0123456789ab" "$GATE_WS" "http://localhost:8080"
run_case "gate: hash of 11 characters"          REFUSE 1 "ploinky-box-testexplorerfresh-0123456789a" "$GATE_WS" "http://localhost:8080"
run_case "gate: hash of 13 characters"          REFUSE 1 "ploinky-box-testexplorerfresh-0123456789abc" "$GATE_WS" "http://localhost:8080"
run_case "gate: hash with upper case"           REFUSE 1 "ploinky-box-testexplorerfresh-0123456789AB" "$GATE_WS" "http://localhost:8080"
run_case "gate: hash not hexadecimal"           REFUSE 1 "ploinky-box-testexplorerfresh-0123456789zz" "$GATE_WS" "http://localhost:8080"
run_case "gate: Box name with a suffix"         REFUSE 1 "ploinky-box-testexplorerfresh-0123456789ab-x" "$GATE_WS" "http://localhost:8080"
run_case "gate: trailing slash"                 REFUSE 1 "$GATE_BOX" "$GATE_WS/" "http://localhost:8080"
run_case "gate: dot segment"                    REFUSE 1 "$GATE_BOX" "/Users/danielsava/work/./testExplorerFresh" "http://localhost:8080"
run_case "gate: dot-dot segment"                REFUSE 1 "$GATE_BOX" "/Users/danielsava/work/x/../testExplorerFresh" "http://localhost:8080"
run_case "gate: folder inside the workspace"    REFUSE 1 "$GATE_BOX" "$GATE_WS/sub" "http://localhost:8080"
run_case "gate: other case of the folder"       REFUSE 1 "$GATE_BOX" "/Users/danielsava/work/testexplorerfresh" "http://localhost:8080"
run_case "protected Box file-parser, gate ws, 8080"  REFUSE 1 "ploinky-box-file-parser-ccefd59995ab" "$GATE_WS" "http://localhost:8080"
run_case "protected Box file-parser, gate ws, 7882"  REFUSE 1 "ploinky-box-file-parser-ccefd59995ab" "$GATE_WS" "http://localhost:7882"
run_case "protected Box file-parser, gate ws, 18091" REFUSE 1 "ploinky-box-file-parser-ccefd59995ab" "$GATE_WS" "$GOOD_URL"
run_case "protected Box dp-e2e, gate ws, 8080"       REFUSE 1 "ploinky-box-dp-e2e-20261209-c8e1bd31083d" "$GATE_WS" "http://localhost:8080"
run_case "protected Box dp-e2e, gate ws, 7882"       REFUSE 1 "ploinky-box-dp-e2e-20261209-c8e1bd31083d" "$GATE_WS" "http://localhost:7882"
run_case "protected Box dp-e2e, gate ws, 18091"      REFUSE 1 "ploinky-box-dp-e2e-20261209-c8e1bd31083d" "$GATE_WS" "$GOOD_URL"
run_case "protected Box file-parser, own ws, 8080"   REFUSE 1 "ploinky-box-file-parser-ccefd59995ab" "$GOOD_WS" "http://localhost:8080"
run_case "protected Box dp-e2e, own ws, 8080"        REFUSE 1 "ploinky-box-dp-e2e-20261209-c8e1bd31083d" "$GOOD_WS" "http://localhost:8080"
run_case "live workspace, gate Box name, 8080"       REFUSE 1 "$GATE_BOX" "/Users/danielsava/work/file-parser" "http://localhost:8080"
run_case "live workspace, gate Box name, 7882"       REFUSE 1 "$GATE_BOX" "/Users/danielsava/work/file-parser" "http://localhost:7882"
run_case "live workspace, gate Box name, 18091"      REFUSE 1 "$GATE_BOX" "/Users/danielsava/work/file-parser" "$GOOD_URL"
run_case "work folder, gate Box name, 8080"          REFUSE 1 "$GATE_BOX" "/Users/danielsava/work" "http://localhost:8080"
run_case "work folder, gate Box name, 7882"          REFUSE 1 "$GATE_BOX" "/Users/danielsava/work" "http://localhost:7882"
run_case "work folder, gate Box name, 18091"         REFUSE 1 "$GATE_BOX" "/Users/danielsava/work" "$GOOD_URL"
run_case "worktree of the live ws, gate Box, 8080"   REFUSE 1 "$GATE_BOX" "/Users/danielsava/work/file-parser/.worktrees/x" "http://localhost:8080"

printf '%s of %s cases gave the expected verdict in both forms.\n' "$((total - failures))" "$total"
[ "$failures" -eq 0 ]
