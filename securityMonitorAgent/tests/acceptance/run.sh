#!/usr/bin/env bash
# Driver of the Phase 9 acceptance run of the Security Monitor. It is reserved for the owner: nothing here may be run by anyone
# else, and every command below refuses to start unless the owner has said so in the environment (see README.md).
#
#   run.sh guard-selftest        negative and positive controls of the guard; touches nothing (safe anywhere)
#   run.sh list                  the step ids; touches nothing
#   run.sh preflight             read-only checks of the named Box
#   run.sh fixtures-prepare      copy the test agents into the test workspace and commit them in a throwaway git repository there
#   run.sh fixtures-install      ploinky install repo file://<workspace>/<fixture repo> <fixture repo>   (from the test workspace)
#   run.sh fixtures-enable       ploinky enable agent for strictAgent and plainAgent (the grant holder is enabled by A5)
#   run.sh run <step>...         named steps (see "run.sh list")
#   run.sh full                  preflight, prepare, install, P0, enable, P1, P2, then every other step in order
#   run.sh fixtures-teardown     disable this run's own fixture containers (running or exited), uninstall the fixture repository, and remove
#                                the fixture folder only when fixtures-prepare created it (recorded in the run folder)
#
# What it never does: stop or restart anything it did not create, touch either protected Box, run podman outside the named Box,
# send traffic to anything but the named Box's Router, or print a secret. The guard is checked before every command.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/guard.sh
. "$HERE/lib/guard.sh"

FIXTURE_REPO="${SECMON_FIXTURE_REPO:-secmonFixture}"
FIXTURE_AGENTS_ENABLE="strictAgent plainAgent"
FIXTURE_AGENTS_ALL="strictAgent plainAgent grantAgent"

die() { printf 'ERROR: %s\n' "$1" >&2; exit 1; }

guard() {
    secmon_guard_check "${SECMON_ACCEPTANCE_AUTHORIZED-}" "${SECMON_BOX_NAME-}" "${SECMON_WORKSPACE-}" "${SECMON_BASE_URL-}" || exit 2
    # The guard compares strings; the workspace must also be its own real path (a link that points elsewhere is refused).
    if [ "$(cd "$SECMON_WORKSPACE" 2>/dev/null && pwd -P)" != "$SECMON_WORKSPACE" ]; then
        printf 'REFUSED: %s does not exist or is not its own real path\n' "$SECMON_WORKSPACE" >&2
        exit 2
    fi
    [ -n "${SECMON_EVIDENCE_ROOT-}" ] || { printf 'REFUSED: SECMON_EVIDENCE_ROOT is required (an absolute folder outside the Explorer checkout and the test workspace)\n' >&2; exit 2; }
    case "$SECMON_EVIDENCE_ROOT" in
        /*) ;;
        *) printf 'REFUSED: SECMON_EVIDENCE_ROOT must be absolute\n' >&2; exit 2 ;;
    esac
    case "$FIXTURE_REPO" in
        *[!A-Za-z0-9]*|'') printf 'REFUSED: SECMON_FIXTURE_REPO must be letters and digits only\n' >&2; exit 2 ;;
    esac
    : "${SECMON_RUN_ID:=$(date -u +%Y%m%dT%H%M%SZ)}"
    case "$SECMON_RUN_ID" in *[!A-Za-z0-9_-]*|'') die 'invalid SECMON_RUN_ID' ;; esac
    case "${SECMON_FIXTURE_OWNER_RUN_ID-}" in *[!A-Za-z0-9_-]*) die 'invalid SECMON_FIXTURE_OWNER_RUN_ID' ;; esac
    export SECMON_RUN_ID
    export SECMON_FIXTURE_REPO="$FIXTURE_REPO"
    RUN_DIR="$SECMON_EVIDENCE_ROOT/$SECMON_RUN_ID"
}

ploinky_cli() {
    [ -n "${SECMON_PLOINKY_BIN-}" ] || die "SECMON_PLOINKY_BIN is required (absolute path of the ploinky executable)"
    case "$SECMON_PLOINKY_BIN" in /*) ;; *) die "SECMON_PLOINKY_BIN must be absolute" ;; esac
    [ -x "$SECMON_PLOINKY_BIN" ] || die "SECMON_PLOINKY_BIN is not executable"
    # The lsof guard first on PATH: a host-side stop path SIGTERMs whatever listens on :8080 through `lsof -t`.
    (cd "$SECMON_WORKSPACE" && PATH="$HERE/guard:$PATH" "$SECMON_PLOINKY_BIN" "$@")
}

node_step() {
    (cd "$HERE" && node lib/runner.mjs "$@")
}

cmd_fixtures_prepare() {
    local target="$SECMON_WORKSPACE/$FIXTURE_REPO"
    [ -d "$SECMON_WORKSPACE/.ploinky" ] || die "$SECMON_WORKSPACE has no .ploinky folder: it is not a started Ploinky workspace"
    [ ! -e "$target" ] || die "$target exists already; this run never reuses a fixture folder"
    mkdir -p "$RUN_DIR"
    [ ! -e "$RUN_DIR/fixture-created.txt" ] && [ ! -L "$RUN_DIR/fixture-created.txt" ] && [ ! -e "$RUN_DIR/fixture-commit.txt" ] && [ ! -L "$RUN_DIR/fixture-commit.txt" ] && [ ! -e "$RUN_DIR/fixture-provenance.json" ] && [ ! -L "$RUN_DIR/fixture-provenance.json" ] || die 'fixture receipts already exist'
    cp -R "$HERE/fixtures/secmonFixture" "$target"
    # The marker is unique to this fixture commit, including the managed checkout installed from it.
    node -e 'const fs = require("node:fs"); const crypto = require("node:crypto"); fs.appendFileSync(process.argv[1], "\n# " + crypto.randomBytes(16).toString("hex") + "\n");' "$target/strictAgent/tools/slow-marker.sh"
    (
        cd "$target"
        git init -q
        git add -A
        git -c user.name="secmon acceptance" -c user.email="secmon-acceptance@example.invalid" -c commit.gpgsign=false commit -q -m "Security Monitor acceptance fixture agents"
        git rev-parse HEAD > "$RUN_DIR/fixture-commit.txt"
    )
    # The teardown removes the folder only when this record names it: it proves that this run created it.
    printf '%s\n' "$target" > "$RUN_DIR/fixture-created.txt"
    node "$HERE/lib/fixture-provenance.mjs" record "$SECMON_WORKSPACE" "$SECMON_BOX_NAME" "$FIXTURE_REPO" "$SECMON_EVIDENCE_ROOT" "$SECMON_RUN_ID" '' || die 'fixture provenance could not be recorded'
    printf 'prepared %s at commit %s\n' "$target" "$(cat "$RUN_DIR/fixture-commit.txt")"
}

cmd_fixtures_install() {
    # Ploinky's syntax is `install repo <url> [name]` (parseInstallRepoArgs in cli/commands/cli.js).
    ploinky_cli install repo "file://$SECMON_WORKSPACE/$FIXTURE_REPO" "$FIXTURE_REPO"
}

cmd_fixtures_enable() {
    local agent
    for agent in $FIXTURE_AGENTS_ENABLE; do
        ploinky_cli enable agent "$FIXTURE_REPO/$agent"
    done
}

# Names of this run's own fixture containers, running or exited (`ps -a`), from the Box's nested engine. Only the exact names
# Ploinky gives them are kept: ploinky_<repo>_<agent>_<workspace folder name>_<8 hex of sha256 of the workspace path>
# (lib/fixture-names.mjs, tested in lib/allowlist-selftest.mjs). Nothing else is ever listed for removal.
fixture_containers() {
    node "$HERE/lib/fixture-inventory.mjs" "$SECMON_WORKSPACE" "$SECMON_BOX_NAME" "$FIXTURE_REPO"
}

fixture_provenance() {
    node "$HERE/lib/fixture-provenance.mjs" "$1" "$SECMON_WORKSPACE" "$SECMON_BOX_NAME" "$FIXTURE_REPO" "$SECMON_EVIDENCE_ROOT" "$SECMON_RUN_ID" "${SECMON_FIXTURE_OWNER_RUN_ID-}"
}

cmd_fixtures_teardown() {
    local name inventory current
    fixture_provenance verify || die 'fixture provenance failed before teardown'
    inventory="$(fixture_containers)" || die 'fixture inventory failed; nothing was disabled'
    while IFS= read -r name; do
        [ -n "$name" ] || continue
        current="$(fixture_containers)" || die 'fixture inventory failed before disable'
        printf '%s\n' "$current" | grep -Fxq -- "$name" || die "fixture identity disappeared before disable: $name"
        fixture_provenance verify || die 'fixture provenance failed before disable'
        ploinky_cli disable agent "$name"
    done <<< "$inventory"
    current="$(fixture_containers)" || die 'fixture inventory failed before uninstall'
    [ -z "$current" ] || die 'fixture targets remain before uninstall'
    # Uninstall disables the repository and unregisters the workspace-local source; Ploinky preserves that source folder.
    fixture_provenance verify || die 'fixture provenance failed before uninstall'
    ploinky_cli uninstall repo "$FIXTURE_REPO"
    local leftover
    leftover="$(fixture_containers)" || die 'fixture inventory failed after uninstall'
    [ -z "$leftover" ] || die "fixture targets remain after uninstall: $leftover"
    # The fixture folder is removed only when this run created it (fixtures-prepare recorded its exact path) and it still is the
    # throwaway repository that run committed.
    local target="$SECMON_WORKSPACE/$FIXTURE_REPO"
    fixture_provenance local || die "kept $target (ownership or clean source could not be proved)"
    rm -rf -- "$target"
    printf 'removed %s\n' "$target"
}

main() {
    local command="${1-}"
    case "$command" in
        guard-selftest) exec bash "$HERE/lib/guard-selftest.sh" ;;
        list) (cd "$HERE" && node lib/runner.mjs list); return ;;
        '') die "usage: run.sh guard-selftest|list|preflight|fixtures-prepare|fixtures-install|fixtures-enable|run <step>...|full|fixtures-teardown" ;;
    esac
    shift
    guard
    mkdir -p "$RUN_DIR"
    case "$command" in
        preflight) node_step preflight ;;
        fixtures-prepare) cmd_fixtures_prepare ;;
        fixtures-install) cmd_fixtures_install ;;
        fixtures-enable) cmd_fixtures_enable ;;
        fixtures-teardown) cmd_fixtures_teardown ;;
        run)
            [ "$#" -ge 1 ] || die "run needs at least one step id"
            node_step "$@"
            ;;
        full)
            node_step preflight
            cmd_fixtures_prepare
            cmd_fixtures_install
            node_step P0
            cmd_fixtures_enable
            node_step P1 P2
            node_step rest
            ;;
        *) die "unknown command $command" ;;
    esac
}

main "$@"
