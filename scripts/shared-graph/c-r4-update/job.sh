#!/bin/bash
# c-r4-update Job entry (INFRA-6812, plan task t3s). CR4_KIND is base or update.
#   base:   build the base of CR4_REPO at CR4_COMMIT with the CLI archive, and upload its generation.
#   update: install the parent generation, check out CR4_COMMIT and run `codegraph base update` under the
#           receipt watcher (update-driver.mjs) with the three trace variables and the 2,700 s deadline.
# Repository output goes to files, never to this pod's stdout; agent-infra files leave only sealed (cr4pod.py).
set -euo pipefail
umask 077
H=${CR4_HELPERS:-/scratch}
W=${CR4_WORK:-/scratch/w}
mkdir -p "$W/results" "$W/traces" "$W/tmp" "$W/home"
cd "$W"
export TMPDIR="$W/tmp" HOME="$W/home" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0
private=0
seal=()
if [[ $CR4_TARGET == agent-infra ]]; then private=1; seal=(--seal); fi
pod() { python3 "$H/cr4pod.py" "$@"; }
exec 3>&1 > "$W/results/job.log" 2>&1
say() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee /dev/fd/3; }
finish() {
  local rc=$? up=0
  trap - EXIT
  # A Job killed at its deadline can reach this with status 0: never report that as a success.
  if (( rc == 0 && ! completed )); then rc=143; say "stopped before completion"; fi
  say "exit=$rc"
  printf 'kind=%s job=%s pod_uid=%s head=%s exit=%s\n' "$CR4_KIND" "$CR4_JOB" "$CR4_POD_UID" "$CR4_HEAD" "$rc" > "$W/results/terminal.txt"
  pod put "$W/results/terminal.txt" terminal.txt >&3 || up=$?
  tar -C "$W/results" -czf "$W/logs.tgz" . && pod put "$W/logs.tgz" logs.tgz "${seal[@]}" >&3 || up=$?
  (( rc != 0 )) && exit "$rc"
  exit "$up"
}
completed=0
trap finish EXIT
say "job=$CR4_JOB pod_uid=$CR4_POD_UID kind=$CR4_KIND target=$CR4_TARGET cli=$CR4_HEAD"
if (( private )); then
  printf '%s' "$CR4_COLLECTOR_CERT" | base64 -d > "$W/collector.pem"
  export CR4_COLLECTOR_CERT_FILE="$W/collector.pem"
  pod keygen >&3
fi
pod fetch "$CR4_CLI_URI" "$CR4_CLI_SHA" cli.tgz
tar -xzf cli.tgz && rm cli.tgz
cli="$W/codegraph-linux-x64/bin/codegraph"
[[ -x $cli ]]
if (( private )); then pod receive source src.tgz; else pod fetch "$CR4_SOURCE_URI" "$CR4_SOURCE_SHA" src.tgz; fi
mkdir -p src/repo && tar -xzf src.tgz -C src/repo && rm src.tgz
git -C src/repo checkout -q --detach "$CR4_COMMIT"
git -C src/repo reset -q --hard "$CR4_COMMIT"
[[ $(git -C src/repo rev-parse HEAD) == "$CR4_COMMIT" ]]
store="$W/store"
mkdir -m 700 "$store"
repo_dir="$store/$CR4_REPO"
mkdir -p "$W/xdg/codegraph"
printf '{"store":"%s","repositories":[{"repo":"%s","defaultBranch":"main","sourceClone":"%s"}]}\n' \
  "$store" "$CR4_REPO" "$W/src/repo" > "$W/xdg/codegraph/shared.json"
export XDG_CONFIG_HOME="$W/xdg" CODEGRAPH_SHARED_DIR="$store" CODEGRAPH_TELEMETRY=0 NO_COLOR=1
say "staged source"

if [[ $CR4_KIND == base ]]; then
  start=$(date +%s.%N)
  rc=0
  CODEGRAPH_TRACE_SHARED_PHASES="$W/traces/phases.jsonl" "$cli" base build --repo "$CR4_REPO" --commit "$CR4_COMMIT" \
    > "$W/results/build.out" 2> "$W/results/build.err" || rc=$?
  end=$(date +%s.%N)
  say "base build exit=$rc seconds=$(python3 -c 'import sys; print(round(float(sys.argv[2]) - float(sys.argv[1]), 3))' "$start" "$end")"
  # The phase trace holds names, times and counts only: kept also when the build fails, to show how far it got.
  if (( rc != 0 )) && [[ -f $W/traces/phases.jsonl ]]; then pod put "$W/traces/phases.jsonl" phases.jsonl >&3 || true; fi
  (( rc == 0 ))
  generation=$(tr -d '\n' < "$repo_dir/newest")
  manifest="$repo_dir/bases/$generation/manifest.json"
  [[ $(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["commit"])' "$manifest") == "$CR4_COMMIT" ]]
  tar -C "$repo_dir/bases" -cf - "$generation" | gzip -1 > "$W/base.tar.gz"
  python3 - "$generation" "$CR4_COMMIT" "$start" "$end" "$(sha256sum "$W/base.tar.gz" | cut -d' ' -f1)" "$(stat -c %s "$repo_dir/bases/$generation/codegraph.db")" > "$W/results/base.json" <<'PY'
import json, sys
generation, commit, start, end, sha, db = sys.argv[1:]
print(json.dumps({'generation': generation, 'commit': commit, 'seconds': round(float(end) - float(start), 3),
                  'tarSha256': sha, 'dbBytes': int(db)}))
PY
  pod put "$W/traces/phases.jsonl" phases.jsonl >&3
  pod put "$W/base.tar.gz" base.tar.gz "${seal[@]}" >&3
  pod put "$W/results/base.json" base.json >&3
  completed=1
  exit 0
fi

if [[ $CR4_KIND == oracle ]]; then
  # The expected scope of one update, from the two pinned bases (public Legion only: the pod's own disk holds both).
  (( ! private ))
  mkdir -p "$W/dbs/parent" "$W/dbs/target" "$W/scope"
  pod fetch "$CR4_PARENT_URI" "$CR4_PARENT_SHA" parent.tar.gz
  tar -xzf parent.tar.gz -C "$W/dbs/parent" && rm parent.tar.gz
  pod fetch "$CR4_TARGET_URI" "$CR4_TARGET_SHA" target.tar.gz
  tar -xzf target.tar.gz -C "$W/dbs/target" && rm target.tar.gz
  say "staged both bases"
  python3 "$H/oracle.py" --parent "$W/dbs/parent/$CR4_PARENT_GEN/codegraph.db" --target "$W/dbs/target/$CR4_TARGET_GEN/codegraph.db" \
    --repo "$W/src/repo" --from "$CR4_PARENT_COMMIT" --to "$CR4_COMMIT" --out "$W/scope" > "$W/results/oracle.out" 2> "$W/results/oracle.err"
  say "oracle done"
  for name in diff.tsv expected.json reasons.json far.json; do pod put "$W/scope/$name" "$name" >&3; done
  completed=1
  exit 0
fi

[[ $CR4_KIND == update ]]
mkdir -m 700 -p "$repo_dir/bases"
if (( private )); then pod receive parent parent.tar.gz; else pod fetch "$CR4_PARENT_URI" "$CR4_PARENT_SHA" parent.tar.gz; fi
tar -xzf parent.tar.gz -C "$repo_dir/bases" && rm parent.tar.gz
[[ -f "$repo_dir/bases/$CR4_PARENT_GEN/manifest.json" ]]
chmod 700 "$repo_dir/bases/$CR4_PARENT_GEN"
chmod 400 "$repo_dir/bases/$CR4_PARENT_GEN/codegraph.db"
printf '%s\n' "$CR4_PARENT_GEN" > "$repo_dir/newest"
if (( private )); then pod receive named "$W/named.txt"; else printf '%s' "$CR4_NAMED" > "$W/named.txt"; fi
[[ -s $W/named.txt ]]
say "staged parent and named path"
rc=0
CR4_CLI="$cli" CR4_TRACE_DIR="$W/traces" CR4_RESULTS="$W/results" CR4_NAMED_FILE="$W/named.txt" \
  "$W/codegraph-linux-x64/node" "$H/update-driver.mjs" >&3 || rc=$?
say "driver exit=$rc"
upload_rc=0
for name in resolved-files phases.jsonl; do
  [[ -f $W/traces/$name ]] || continue
  if [[ $name == phases.jsonl ]]; then pod put "$W/traces/$name" "$name" >&3 || upload_rc=$?
  else pod put "$W/traces/$name" "$name" "${seal[@]}" >&3 || upload_rc=$?; fi
done
if [[ -f $W/traces/parse.log ]]; then gzip -1 -k "$W/traces/parse.log" && pod put "$W/traces/parse.log.gz" parse.log.gz "${seal[@]}" >&3 || upload_rc=$?; fi
pod put "$W/results/result.json" result.json "${seal[@]}" >&3 || upload_rc=$?
pod put "$W/results/counts.json" counts.json >&3 || upload_rc=$?
if [[ $rc == 0 && ${CR4_KEEP_GENERATION:-0} == 1 ]]; then
  generation=$(tr -d '\n' < "$repo_dir/newest")
  tar -C "$repo_dir/bases" -cf - "$generation" | gzip -1 > "$W/generation.tar.gz"
  printf '{"generation":"%s","tarSha256":"%s"}\n' "$generation" "$(sha256sum "$W/generation.tar.gz" | cut -d' ' -f1)" > "$W/results/generation.json"
  pod put "$W/generation.tar.gz" base.tar.gz "${seal[@]}" >&3 || upload_rc=$?
  pod put "$W/results/generation.json" base.json >&3 || upload_rc=$?
fi
completed=1
(( rc != 0 )) && exit "$rc"
exit "$upload_rc"
