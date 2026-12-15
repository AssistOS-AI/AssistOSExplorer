#!/bin/bash
# Called over the pinned QA channel with the deployment lock already held.
set -euo pipefail
umask 077
root=/home/admin/explorerQaWorkspace
tools=/home/admin/.qa-deployment-tools
box=ploinky-box-explorerqaworkspace-7a31ab7775eb
tag=docker.io/assistos/security-firewall-agent:runtime
prefix=ploinky_AchillesIDE_securityFirewallAgent_
hex='^[a-f0-9]{64}$'
fail() { echo "QA firewall: $*" >&2; exit 1; }
fingerprint() { sha256sum | cut -d' ' -f1; }
in_box() {
  podman container exec -i --user podman --workdir "$root" --env "PLOINKY_WORKSPACE_ROOT=$root" \
    --env PLOINKY_ROUTER_HOST_PORT=8097 "$box_id" "$@"
}
nested() { in_box podman "$@" </dev/null; }
image_id() { nested image inspect --format '{{.Id}}' "$1"; }
live() { nested exec "$agent" "$@"; }
runtime() { nested container inspect --format '{{.Id}} {{.Image}} {{.State.Running}} {{.State.StartedAt}}' "$agent"; }
other_agents() {
  nested ps --no-trunc --format '{{.ID}} {{.ImageID}} {{.StartedAt}} {{.Names}}' |
    awk -v prefix="$prefix" 'index($4,prefix)!=1' | LC_ALL=C sort | fingerprint
}
same_runtime() {
  [[ "$(podman container inspect --format '{{.Id}}' "$box")" == "$box_id" &&
     "$(runtime)" == "$initial" && "$(other_agents)" == "$siblings" ]] || fail 'Running services changed'
}

# Compute the same sorted inventories on the runner-supplied tree and in the agent.
code_check='set -eu
cd "$1"
for file in manifest.json mcp-config.json package.json package-lock.json; do sha256sum "$file"; done
find lib tools -type f -exec sha256sum {} + | LC_ALL=C sort'
lib_check='set -eu
cd "$1"
test -s inspect.mjs
find . -type f -exec sha256sum {} + | LC_ALL=C sort'
dependency_check='set -eu
cd /opt/security-firewall
sha256sum package.json package-lock.json inspector/classifier-models.json
sha256sum /usr/bin/clamscan /usr/bin/qpdf /usr/bin/bwrap /usr/local/bin/node
test -s models/text/onnx/model_quantized.onnx
test -s models/image/onnx/model_quantized.onnx
test -n "$(find /var/lib/clamav -type f -print -quit)"
find models node_modules /var/lib/clamav -type f -exec sha256sum {} + | LC_ALL=C sort'
current_code() { live sh -c "$code_check" sh /code | fingerprint; }
current_inspector() { live sh -c "$lib_check" sh /opt/security-firewall/inspector | fingerprint; }
proof() { printf '%s\n' "$index" "$revision" "$box_id" "$box_image" "$siblings" "$1" "$code" "$lib" "$deps" | fingerprint; }

main() {
  [[ "$operation" =~ ^(inspect|prepare|verify)$ && "$revision" =~ ^[0-9a-f]{40}$ && "$before" =~ ^[0-9a-f]{40}$ &&
      "$code" =~ $hex && "$lib" =~ $hex && "$source_commit" =~ ^[a-f0-9]{40}$ && "$definitions" =~ ^[a-f0-9]{40}$ &&
      "$index" =~ ^sha256:[a-f0-9]{64}$ && "$amd64" =~ $hex && "$arm64" =~ $hex && ( "$operation" == inspect || "$expected" =~ $hex ) ]] || fail 'Invalid operation or revision'
  [[ "$(id -un)" == admin && "$HOME" == /home/admin && "$(realpath "$root")" == "$root" ]] || fail 'Unexpected workspace'
  [[ ! -e /home/admin/.qa-deployment-state || -z "$(ls -A /home/admin/.qa-deployment-state)" ]] || fail 'Parked deployment state'
  case "$(uname -m)" in
    x86_64) arch=x64; platform=amd64; built=$amd64 ;;
    aarch64|arm64) arch=arm64; platform=arm64; built=$arm64 ;;
    *) fail 'Unexpected architecture' ;;
  esac
  cd "$root"
  export PATH="$tools/node-v24.19.0-linux-$arch/bin:$PATH" PLOINKY_WORKSPACE_ROOT="$root"
  [[ -x "$tools/node-v24.19.0-linux-$arch/bin/node" && -x "$tools/ploinky/bin/ploinky" ]] || fail 'Missing QA tools'
  box_id=$(podman container inspect --format '{{.Id}}' "$box")
  box_image=$(podman container inspect --format '{{.Image}}' "$box_id")
  [[ "$box_id" =~ $hex && "$box_image" =~ $hex && "$(podman container inspect --format '{{.State.Running}} {{.Config.WorkingDir}}' "$box_id")" == "true $root" ]] || fail 'Unexpected QA Box'
  podman container inspect --format '{{range .Mounts}}{{println .Source .Destination}}{{end}}' "$box_id" | grep -Fx "$root $root" >/dev/null || fail 'Incorrect QA workspace mount'
  agent=$(nested ps --no-trunc --filter "name=^$prefix" --format '{{.Names}}')
  [[ "$agent" =~ ^ploinky_AchillesIDE_securityFirewallAgent_[A-Za-z0-9_.-]+$ ]] || fail 'Expected one running firewall'
  initial=$(runtime)
  read -r container active running started <<< "$initial"
  [[ "$container" =~ $hex && "$active" =~ $hex && "$running" == true && -n "$started" ]] || fail 'Invalid running firewall'
  previous=$(image_id "$tag")
  [[ "$previous" =~ $hex ]] || fail 'Unknown local image selection'
  siblings=$(other_agents)
  mounted=$(current_code)
  installed=$(current_inspector)
  deps=$(live sh -c "$dependency_check" | fingerprint)
  state=$(printf '%s\n' "$index" "$revision" "$before" "$box_id" "$box_image" "$initial" "$previous" "$siblings" "$mounted" "$installed" "$deps" | fingerprint)
  printf 'QA_BOX=%s\nQA_BOX_IMAGE=%s\nQA_CONTAINER=%s\nQA_ACTIVE=%s\nQA_LOCAL_TAG=%s\nQA_SIBLINGS=%s\nQA_MOUNTED=%s\nQA_INSPECTOR=%s\nQA_DEPENDENCIES=%s\nQA_STATE=%s\n' \
    "$box_id" "$box_image" "$container" "$active" "$previous" "$siblings" "$mounted" "$installed" "$deps" "$state"
  candidate="docker.io/assistos/security-firewall-agent@$index"
  printf 'QA_INDEX=%s\nQA_CANDIDATE=%s\n' "$index" "$built"
  if [[ "$operation" == inspect ]]; then return; fi
  if [[ "$operation" == prepare ]]; then
    [[ "$state" == "$expected" && "$previous" == "$active" ]] || fail 'Stale inspection or incompatible base'
    [[ "$(df -Pk "$root" | awk 'END {print $4}')" -gt 5242880 ]] || fail 'Insufficient QA disk space'
  fi

  if [[ "$operation" == verify ]]; then
    [[ "$before" == "$revision" && "$mounted" == "$code" && "$installed" == "$lib" && "$active" == "$previous" &&
       "$built" == "$active" && "$(proof "$active")" == "$expected" ]] || fail 'Live runtime or sibling fingerprint mismatch'
    live sh -ec 'test -r /code/tools/intake-worker.mjs && test -r /opt/security-firewall/inspector/observe-text.mjs'
    same_runtime
    echo "QA_VERIFIED=$revision"
    return
  fi

  echo 'Pulling the proven firewall index into the QA Box'
  nested pull -q "$candidate" >/dev/null
  [[ "$(image_id "$candidate")" == "$built" ]] || fail 'Pulled image ID mismatch'
  local labels
  labels=$(nested image inspect --format '{{.Architecture}} {{index .Labels "org.opencontainers.image.revision"}} {{index .Labels "io.assistos.image-definitions.revision"}}' "$built")
  [[ "$labels" == "$platform $source_commit $definitions" ]] || fail 'Unexpected image architecture or revision'
  local -a smoke=(run --rm --pull=never --network=none --cap-drop=ALL --security-opt=no-new-privileges)
  deps=$(nested "${smoke[@]}" --entrypoint sh "$built" -c "$dependency_check" | fingerprint)
  [[ "$(nested "${smoke[@]}" --entrypoint sh "$built" -c "$lib_check" sh /opt/security-firewall/inspector | fingerprint)" == "$lib" ]] || fail 'Inspector fingerprint mismatch'
  same_runtime
  # The registered update follows main. Check both ends while holding the QA lock.
  [[ "$(source_revision)" == "$before" ]] || fail 'The QA checkout changed since inspection'
  local tip
  tip=$(curl -fsS --max-time 25 -H 'Accept: application/vnd.github.sha' \
    https://api.github.com/repos/AssistOS-AI/AssistOSExplorer/commits/main)
  [[ "$tip" == "$revision" ]] || fail 'The default branch moved before preparation'
  echo 'Updating AchillesIDE via Ploinky. Runtime restarts stay with Marketplace.'
  "$tools/ploinky/bin/ploinky" update repo AchillesIDE </dev/null || fail 'Repository update failed. Inspect source and image selections before retry.'
  same_runtime
  [[ "$(source_revision)" == "$revision" ]] || fail 'Source changed during update. No image selection. Rerun against the latest main.'
  [[ "$(current_code)" == "$code" ]] || fail 'Mounted source mismatch after update'
  [[ "$(image_id "$candidate")" == "$built" ]] || fail 'Candidate changed'
  local prior_tag
  prior_tag=$(image_id "$tag")
  [[ "$prior_tag" =~ $hex ]] || fail 'Invalid post-update tag'
  nested tag "$built" "$tag"
  if [[ "$(image_id "$tag")" != "$built" || "$(other_agents)" != "$siblings" || "$(runtime)" != "$initial" ]]; then
    if [[ "$(image_id "$tag")" == "$built" ]]; then nested tag "$prior_tag" "$tag"; fi
    fail 'Selection changed. Reinspect before restart.'
  fi
  printf 'QA_CODE=%s\nQA_BAKED=%s\nQA_PREPARED=%s\n' "$code" "$lib" "$(proof "$built")"
}

main
