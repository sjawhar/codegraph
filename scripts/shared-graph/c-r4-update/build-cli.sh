#!/bin/bash
# Build the linux-x64 release archive of one codegraph commit (the CLI that a c-r4-update arm runs).
# Inputs (env): CR4_RUN, CR4_SOURCE_ARCHIVE (gs URI#generation of `git archive` of the commit), CR4_SOURCE_SHA,
# CR4_HEAD, CR4_UNZIP, CR4_SQLITE, CR4_JOB, CR4_POD_UID. Output: out/infra/$CR4_RUN/$CR4_JOB/$CR4_POD_UID/
# codegraph-linux-x64.tar.gz, release.sha256 and build-evidence.tgz. Same steps as R9's managed package build.
set -euo pipefail
umask 077
work=$(mktemp -d /scratch/cr4-package.XXXXXXXX)
cd "$work"
mkdir results source tmp
export TMPDIR="$work/tmp" npm_config_cache="$work/tmp/npm-cache"
export CARGO_HOME="$work/tmp/cargo" RUSTUP_HOME="$work/tmp/rustup" CARGO_BUILD_JOBS=4
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0
prefix="out/infra/$CR4_RUN/$CR4_JOB/$CR4_POD_UID"
upload() { python3 /scratch/upload.py "$1" "$prefix/$2"; }
finish() {
  local rc=$? evidence=0
  trap - EXIT
  printf 'head=%s job=%s uid=%s exit=%s\n' "$CR4_HEAD" "$CR4_JOB" "$CR4_POD_UID" "$rc" > "$work/results/terminal.txt"
  tar -C "$work/results" -czf "$work/build-evidence.tgz" . && upload "$work/build-evidence.tgz" build-evidence.tgz || evidence=$?
  if (( rc != 0 )); then exit "$rc"; fi
  exit "$evidence"
}
trap finish EXIT
exec > "$work/results/build.log" 2>&1
fetch() {
  gcloud storage cp "$1" "$2"
  printf '%s  %s\n' "$3" "$2" | sha256sum -c -
}
fetch "$CR4_SOURCE_ARCHIVE" source.tar.gz "$CR4_SOURCE_SHA"
gzip -dc source.tar.gz > source.tar
[[ $(git get-tar-commit-id < source.tar) == "$CR4_HEAD" ]]
tar --no-same-owner -xf source.tar -C source
fetch "$CR4_UNZIP" "$TMPDIR/unzip.deb" 1c27c879f4f7f056499c5393d422fd6c77ff6fbfa450c3f91f2f205ca788cc36
dpkg-deb -x "$TMPDIR/unzip.deb" "$TMPDIR/unzip"
fetch "$CR4_SQLITE" "$TMPDIR/sqlite-amalgamation-3500400.zip" 1d3049dd0f830a025a53105fc79fd2ab9431aea99e137809d064d8ee8356b032
export CR4_SQLITE_ARCHIVE_LOCAL="$TMPDIR/sqlite-amalgamation-3500400.zip"
node_archive=node-v24.22.1-linux-x64.tar.gz
curl --retry 3 -fsSLO "https://nodejs.org/dist/v24.22.1/$node_archive"
curl --retry 3 -fsSLO https://nodejs.org/dist/v24.22.1/SHASUMS256.txt
awk -v archive="$node_archive" '$2 == archive { print }' SHASUMS256.txt | sha256sum -c -
tar -xzf "$node_archive"
export PATH="$work/node-v24.22.1-linux-x64/bin:$CARGO_HOME/bin:$TMPDIR/unzip/usr/bin:$PATH"
node --version
npm --version
cd source
npm ci --no-audit --no-fund
curl --retry 3 -fsSL https://sh.rustup.rs -o "$TMPDIR/rustup.sh"
bash "$TMPDIR/rustup.sh" -y --profile minimal --default-toolchain 1.98.0
rustc --version
npm run build:kernel
curl() {
  if [[ "$#" == 6 && "$4" == https://www.sqlite.org/2025/sqlite-amalgamation-3500400.zip && "$5" == -o ]]; then
    cp "$CR4_SQLITE_ARCHIVE_LOCAL" "$6"
  else
    command curl "$@"
  fi
}
export -f curl
bash scripts/build-bundle.sh linux-x64
name=codegraph-linux-x64.tar.gz
sha256sum "release/$name" | tee "$work/results/release.sha256"
upload "release/$name" "$name" > "$work/results/archive-object.json"
upload "$work/results/release.sha256" release.sha256 > "$work/results/checksum-object.json"
cat "$work/results/archive-object.json"
