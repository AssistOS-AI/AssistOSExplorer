#!/usr/bin/env bash
# The acceptance guard, shell form. Pure string checks: it runs no program, reads no file and talks to nothing.
# `lib/guard.mjs` holds the same rules for the Node steps; `lib/guard-selftest.sh` proves that both give the same
# verdict on a fixed table, including the two protected Boxes and the live workspace.
#
#   secmon_guard_check <authorized> <box name> <workspace> <base url>
#
# Prints the reason on standard error and returns 1 when the run must not start. Bash 3.2 safe (macOS).

SECMON_PROTECTED_BOXES="ploinky-box-file-parser-ccefd59995ab ploinky-box-dp-e2e-20261209-c8e1bd31083d"
SECMON_PROTECTED_BOX_PREFIXES="ploinky-box-file-parser- ploinky-box-dp-e2e-"
SECMON_PROTECTED_WORKSPACES="/Users/danielsava/work/file-parser /Users/danielsava/work/deep-proof /Users/danielsava/work/testExplorerFresh"
SECMON_PROTECTED_PORTS="8080 8081 7000 7882"

secmon_guard_refuse() {
    printf 'REFUSED: %s\n' "$1" >&2
    return 1
}

secmon_guard_lower() {
    printf '%s' "$1" | tr '[:upper:]' '[:lower:]'
}

secmon_guard_check() {
    local authorized="${1-}" box="${2-}" workspace="${3-}" base_url="${4-}"
    local lower_box protected prefix port base trimmed

    if [ "$authorized" != "1" ]; then
        secmon_guard_refuse "SECMON_ACCEPTANCE_AUTHORIZED=1 is required; running this material is reserved for the owner"
        return 1
    fi

    # ---- the Box ----
    if [ -z "$box" ]; then
        secmon_guard_refuse "SECMON_BOX_NAME is required"
        return 1
    fi
    case "$box" in
        *[!A-Za-z0-9._-]*) secmon_guard_refuse "SECMON_BOX_NAME has characters outside A-Za-z0-9._-"; return 1 ;;
    esac
    case "$box" in
        ploinky-box-*) ;;
        *) secmon_guard_refuse "SECMON_BOX_NAME must start with ploinky-box-"; return 1 ;;
    esac
    lower_box="$(secmon_guard_lower "$box")"
    for protected in $SECMON_PROTECTED_BOXES; do
        if [ "$lower_box" = "$protected" ]; then
            secmon_guard_refuse "$box is a protected Box"
            return 1
        fi
    done
    for prefix in $SECMON_PROTECTED_BOX_PREFIXES; do
        case "$lower_box" in
            "$prefix"*) secmon_guard_refuse "$box belongs to a protected workspace family ($prefix)"; return 1 ;;
        esac
    done
    case "$lower_box" in
        *file-parser*|*dp-e2e*) secmon_guard_refuse "$box names a protected workspace"; return 1 ;;
    esac

    # ---- the workspace ----
    if [ -z "$workspace" ]; then
        secmon_guard_refuse "SECMON_WORKSPACE is required"
        return 1
    fi
    case "$workspace" in
        /*) ;;
        *) secmon_guard_refuse "SECMON_WORKSPACE must be an absolute path"; return 1 ;;
    esac
    case "$workspace" in
        *[!A-Za-z0-9._/-]*) secmon_guard_refuse "SECMON_WORKSPACE has characters outside A-Za-z0-9._/-"; return 1 ;;
    esac
    case "$workspace/" in
        */../*|*/./*|*//*) secmon_guard_refuse "SECMON_WORKSPACE must be a normalized path (no ., .. or empty segments)"; return 1 ;;
    esac
    trimmed="$workspace"
    while [ "${#trimmed}" -gt 1 ]; do
        case "$trimmed" in
            */) trimmed="${trimmed%/}" ;;
            *) break ;;
        esac
    done
    if [ "$trimmed" = "/" ]; then
        secmon_guard_refuse "SECMON_WORKSPACE must not be the root"
        return 1
    fi
    for protected in $SECMON_PROTECTED_WORKSPACES; do
        case "$trimmed/" in
            "$protected"/*) secmon_guard_refuse "SECMON_WORKSPACE is, or lies inside, the protected workspace $protected"; return 1 ;;
        esac
        case "$protected/" in
            "$trimmed"/*) secmon_guard_refuse "SECMON_WORKSPACE contains the protected workspace $protected"; return 1 ;;
        esac
    done
    base="${trimmed##*/}"
    case "$base" in
        secmon-acceptance-?*) ;;
        *) secmon_guard_refuse "the workspace folder must be named secmon-acceptance-<label> (got $base)"; return 1 ;;
    esac
    case "$box" in
        *"$base"*) ;;
        *) secmon_guard_refuse "the Box name must contain the workspace folder name $base"; return 1 ;;
    esac

    # ---- the Router origin ----
    case "$base_url" in
        http://localhost:[0-9]*|http://127.0.0.1:[0-9]*) ;;
        *) secmon_guard_refuse "SECMON_BASE_URL must be http://localhost:<port> or http://127.0.0.1:<port>"; return 1 ;;
    esac
    port="${base_url##*:}"
    case "$port" in
        ''|*[!0-9]*) secmon_guard_refuse "SECMON_BASE_URL has no plain port"; return 1 ;;
    esac
    if [ "${#port}" -lt 4 ] || [ "${#port}" -gt 5 ]; then
        secmon_guard_refuse "SECMON_BASE_URL port must have 4 or 5 digits"
        return 1
    fi
    for protected in $SECMON_PROTECTED_PORTS; do
        if [ "$port" = "$protected" ]; then
            secmon_guard_refuse "port $port is a default or protected port; use a dedicated port"
            return 1
        fi
    done
    return 0
}
