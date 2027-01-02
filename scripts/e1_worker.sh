#!/bin/bash
set -euo pipefail
umask 077
work=$(mktemp -d /scratch/codegraph-e1.XXXXXXXX)
mkdir "$work/gcloud" "$work/tmp" "$work/results" "$work/run"
export TMPDIR="$work/tmp" CLOUDSDK_CONFIG="$work/gcloud"
export GIT_NO_LAZY_FETCH=1 GIT_TERMINAL_PROMPT=0
export CODEGRAPH_TELEMETRY=0 CODEGRAPH_NO_DAEMON=1
result="$work/results/experiment.jsonl"
key="out/infra/$CG_RUN/$CG_JOB/$CG_POD_UID"
cd "$work"
exec 3>&1
exec >"$work/bootstrap.log" 2>&1
stage=bootstrap
finish() {
  local rc=$? upload_rc=0
  trap - EXIT
  printf '{"stage":"terminal","phase":"%s","exit":%d}\n' "$stage" "$rc" >>"$result"
  printf '{"stage":"terminal","phase":"%s","exit":%d}\n' "$stage" "$rc" >&3
  python3 /scratch/upload.py "$result" "$key/experiment.jsonl" >&3 || upload_rc=$?
  if (( rc != 0 )); then exit "$rc"; fi
  exit "$upload_rc"
}
trap finish EXIT
phase() {
  stage=$1
  printf '{"stage":"bootstrap_progress","phase":"%s"}\n' "$stage" >&3
}
verify() { printf '%s  %s\n' "$2" "$1" | sha256sum -c -; }

phase runner_input
gcloud storage cp "$CG_E1_RUNNER" runner.tgz
verify runner.tgz "$CG_E1_RUNNER_SHA"
mkdir runner
tar --no-same-owner -xzf runner.tgz -C runner
phase experiment_bundle
gcloud storage cp "$CG_E1_RELEASE" experiment.tgz
verify experiment.tgz "$CG_E1_RELEASE_SHA"
mkdir engine
tar --no-same-owner -xzf experiment.tgz -C engine
engine="$work/engine/codegraph-linux-x64"
test -x "$engine/bin/codegraph"
test -x "$engine/node"
cp -a runner/scripts "$engine/lib/"

phase stock_release
mkdir stock
curl -fsSL --retry 3 "https://github.com/colbymchenry/codegraph/releases/download/v1.6.4/codegraph-linux-x64.tar.gz" -o stock.tgz
verify stock.tgz 8477f3841cba6ac8c45847d42eb5254f1f2d7fbc3045baf333e1cbe92267022d
tar --no-same-owner -xzf stock.tgz -C stock
stock="$work/stock/codegraph-linux-x64/bin/codegraph"
[[ $("$stock" --version) == 1.6.4 ]]

phase "$CG_E1_MODE"
if [[ "$CG_E1_MODE" == control ]]; then
  E1_EXPERIMENT_CLI="$engine/bin/codegraph" python3 -B "$engine/lib/scripts/e1_control.py" \
    "$work/run" "$result" "$engine/node" "$engine/lib/dist" --enable-cold >&3
else
  extra=()
  if [[ -n "${CG_E1_DIAGNOSTIC_PAIRS:-}" ]]; then
    extra+=(--diagnostic-pairs "$CG_E1_DIAGNOSTIC_PAIRS")
  fi
  python3 -B "$engine/lib/scripts/e1_run.py" --scratch "$work/run" --out "$result" \
    --sample "$work/runner/legion-edits-v1.json" --node "$engine/node" --cli "$engine/bin/codegraph" \
    --older-sample "$work/runner/legion-old-edits-v1.json" \
    --dist "$engine/lib/dist" --stock "$stock" --size "$CG_E1_MODE" "${extra[@]}" >&3
fi
