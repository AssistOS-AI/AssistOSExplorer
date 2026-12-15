#!/bin/bash
set -euo pipefail
umask 077
[[ "$GITHUB_REPOSITORY" == AssistOS-AI/AssistOSExplorer && "$GITHUB_REF" == refs/heads/main && "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ ]] || exit 2
case "$OPERATION" in
  inspect) [[ -z "$EXPECTED_STATE" ]] || exit 2 ;;
  prepare|verify) [[ "$EXPECTED_STATE" =~ ^[0-9a-f]{64}$ ]] || exit 2 ;;
  *) exit 2 ;;
esac
: "${SSH_KEY:?Missing EXPLORER_QA_SSH_KEY}"
export -n SSH_KEY
release=.github/qa-firewall.json
read -r run attempt source_commit source_tree definitions index amd64 arm64 < <(
  jq -r '[.run,.attempt,.source,.tree,.definitions,.index,.amd64,.arm64]|@tsv' "$release")
[[ "$run" =~ ^[0-9]+$ && "$attempt" =~ ^[0-9]+$ && "$source_commit" =~ ^[0-9a-f]{40}$ &&
   "$source_tree" =~ ^[0-9a-f]{40}$ && "$definitions" =~ ^[0-9a-f]{40}$ &&
   "$index" =~ ^sha256:[0-9a-f]{64}$ && "$amd64" =~ ^[0-9a-f]{64}$ && "$arm64" =~ ^[0-9a-f]{64}$ ]] || exit 2
api="https://api.github.com/repos/AssistOS-AI/container-image-builds/actions/runs/$run/attempts/$attempt"
curl -fsS --max-time 25 "$api" | jq -e --arg sha "$definitions" '
  .path == ".github/workflows/publish-security-firewall-agent-image.yml" and .head_branch == "main" and
  .event == "workflow_dispatch" and .head_sha == $sha and .status == "completed" and .conclusion == "success"' >/dev/null
curl -fsS --max-time 25 "$api/jobs" | jq -e '
  [.jobs[] | select(.conclusion == "success") | .name] as $success |
  ($success | index("publish") != null) and
  (["amd64", "arm64"] | all(. as $arch | $success | any(startswith("prove (") and contains($arch))))' >/dev/null
mkdir -p "$HOME/.ssh"
key="$HOME/.ssh/deploy_key"
hosts="$HOME/.ssh/explorer_qa_known_hosts"
[[ ! -e "$key" && ! -L "$key" && ! -e "$hosts" && ! -L "$hosts" ]]
trap 'rm -f -- "$key" "$hosts"' EXIT
printf '%s\n' "$SSH_KEY" > "$key"
unset SSH_KEY
ssh-keyscan -T 10 -t ed25519 45.136.70.141 > "$hosts"
[[ "$(ssh-keygen -lf "$hosts" -E sha256 | awk '{print $2}' | sort -u)" == SHA256:pcVG+7QFbfi3Ojn3LeveNutqCWaTOIlgek1o3GKD/KA ]]

# Use the existing isolated, read-only QA inventory. Report only the selected repository's revision.
cat > "$RUNNER_TEMP/qa-revision.cjs" <<'JS'
const { inventory } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
const name = record => record.name.split('/').at(-1);
const matches = inventory.repos.filter(record => name(record) === 'AchillesIDE');
const [repo] = matches;
if (inventory.errors.some(record => ['AchillesIDE','workspace','repo_sources.json','unregistered_agent_repos.json'].includes(name(record)))
    || matches.length !== 1 || repo.branch !== 'main' || repo.deploymentBranch || repo.files.length
    || !/^https:\/\/github\.com\/AssistOS-AI\/AssistOSExplorer(?:\.git)?$/i.test(repo.origin)
    || !/^[0-9a-f]{40}$/.test(repo.commits[0]?.id)) throw Error('AchillesIDE is dirty or cannot be verified');
console.log(repo.commits[0].id);
JS
revision() {
  node --input-type=module -e "import {inspectRemote} from './.github/scripts/qaPredeploy.mjs'; process.stdout.write(JSON.stringify(inspectRemote('full')))" |
    node "$RUNNER_TEMP/qa-revision.cjs"
}
echo '### Explorer QA · AchillesIDE / securityFirewallAgent' >> "$GITHUB_STEP_SUMMARY"
before=$(revision) || { echo 'AchillesIDE preflight refused. No changes made.' >> "$GITHUB_STEP_SUMMARY"; exit 1; }
[[ "$before" =~ ^[0-9a-f]{40}$ ]]
[[ "$(gh api "repos/$GITHUB_REPOSITORY" --jq .default_branch)" == main ]]
[[ "$(gh api "repos/$GITHUB_REPOSITORY/commits/main" --jq .sha)" == "$GITHUB_SHA" ]]
if [[ "$before" != "$GITHUB_SHA" ]]; then
  [[ "$OPERATION" != verify && "$(gh api "repos/$GITHUB_REPOSITORY/compare/$before...$GITHUB_SHA" --jq .status)" == ahead ]] ||
    { echo 'AchillesIDE has unpublished commits or the wrong revision.' >> "$GITHUB_STEP_SUMMARY"; exit 1; }
fi

# The workflow may advance independently of the already published firewall source.
tree() {
  gh api "repos/$GITHUB_REPOSITORY/contents?ref=$1" --jq '.[]|select(.path=="securityFirewallAgent" and .type=="dir")|.sha'
}
[[ "$(tree "$GITHUB_SHA")" == "$source_tree" && "$(tree "$source_commit")" == "$source_tree" ]] || exit 1
code=$(cd securityFirewallAgent && {
  for file in manifest.json mcp-config.json package.json package-lock.json; do sha256sum "$file"; done
  find lib tools -type f -exec sha256sum {} + | LC_ALL=C sort
} | sha256sum | cut -d' ' -f1)
lib=$(cd securityFirewallAgent/lib && find . -type f -exec sha256sum {} + | LC_ALL=C sort | sha256sum | cut -d' ' -f1)
echo "Published firewall $source_commit from container-image-builds $definitions · $index" | tee -a "$GITHUB_STEP_SUMMARY"
echo "AchillesIDE $before · target $GITHUB_SHA" | tee -a "$GITHUB_STEP_SUMMARY"
{
  printf 'operation=%q\nexpected=%q\nrevision=%q\nbefore=%q\n' "$OPERATION" "$EXPECTED_STATE" "$GITHUB_SHA" "$before"
  printf 'code=%q\nlib=%q\nsource_commit=%q\ndefinitions=%q\n' "$code" "$lib" "$source_commit" "$definitions"
  printf 'index=%q\namd64=%q\narm64=%q\n' "$index" "$amd64" "$arm64"
  printf "reader='%s'\n" "$(tar -C .github/scripts -cf - qaSourceInventory.mjs qaCopyManifest.mjs | base64 -w0)"
  printf 'read_inventory() (\nset -- inspect full\n'
  cat .github/scripts/qaPreflightHost.sh
  printf '\n)\nsource_revision() {\n  printf "%%s" "$reader" | base64 -d | read_inventory | node -e %q\n}\n' "$(cat "$RUNNER_TEMP/qa-revision.cjs")"
  cat .github/scripts/qaFirewallHost.sh
} | ssh -i "$key" -o BatchMode=yes -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$hosts" \
      -o ConnectTimeout=15 -o ServerAliveInterval=30 -o ServerAliveCountMax=10 admin@45.136.70.141 \
      'exec flock -n -E 75 --close /home/admin/.qa-deployment-operation.lock bash -s' \
      | tee "$RUNNER_TEMP/firewall-result"
if [[ "$OPERATION" != inspect ]]; then
  after=$(revision)
  [[ "$after" == "$GITHUB_SHA" ]] || { echo 'AchillesIDE revision mismatch. Do not restart.' >> "$GITHUB_STEP_SUMMARY"; exit 1; }
fi
grep -E '^QA_[A-Z_]+=[a-z0-9:.-]+$' "$RUNNER_TEMP/firewall-result" >> "$GITHUB_STEP_SUMMARY"
