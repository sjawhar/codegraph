# Shared graph differential check

Use the Linux x64 release archive built from the revision under test. Run the
harness with the archive's Node.js. It needs Git, `flock`, GNU Coreutils and a
private scratch directory. It does not download code, install dependencies or
start cluster jobs. It retains the scratch path, exact mismatched byte streams,
phase databases, parser traces, and the path-level input differences.

## Public smoke

```sh
"$bundle/node" --test scripts/shared-graph/harness.test.mjs
"$bundle/node" scripts/test-shared-graph.mjs --quick \
  --cli "$bundle/bin/codegraph" --scratch "$scratch"
CODEGRAPH_SHARED_SEARCH_DIST="$bundle/lib/dist" \
  "$bundle/node" node_modules/vitest/vitest.mjs run --config scripts/shared-graph/vitest.config.mts
```

The public fixture uses an index from an unchanged worktree as a negative
control against the changed file and untracked addition. It compares two fresh
indexes and the shared index, all built against the same physical source root.
The separate public control repository exercises stale reads, same-length edits
with identical modification time, ignored and untracked additions, staged and
unstaged deletes, sparse exclusions, branch rename, config retargeting, a
third-file registration, and checkout isolation. The sealed search test loads
the bundled scorer and checks full-text search scores, cutoff, masks,
colliding row identifiers, filters, object members and pagination. The smoke
run makes no claim about full-tree I/O, parity or speed.

## Prepare full scenarios

The harness accepts the pinned pairs in `fixtures.mjs`. Supply canonical clones
with both pin objects, the first-parent history and the chosen pull-request
objects. Do not use a shallow clone. The private fixture borrows Git objects
from the supplied clone; keep that clone until the run is done. Use isolated,
dependency-free fixture worktrees. Do not commit private source, object packs,
fixture JSON, logs or credentials to the public fork.

A scenario JSON has `pullRequests` (five distinct real merged pull requests
with numeric `number`, full `merge` commit, and `parent` equal to `merge^1`),
`highFanIn` (an indexed file with at least ten indexed importer files), and
`samples` (fixed `{role, symbol, file}` objects). Supply roles `changed`,
`caller`, `third-file` and `unchanged`. A `third-file` sample names the source
symbol of a synthesized edge and the distinct `registration` path that owns
that edge. An optional `affected` path must appear among the affected tests.
Use a changed sample with a known incoming call for the missing-caller control.

Generate this file from local private indexes of A and fresh B, using the GitHub
record for each chosen merge. The `pulls.json` input is an array of objects with
`number`, `mergedAt` and `mergeCommit.oid` from `gh pr view --json
number,mergedAt,mergeCommit`. Prepare the samples independently; do not place
these indexes in the fixture checkout or give the candidate their state paths.

```sh
"$bundle/node" scripts/shared-graph/prepare-scenario.mjs \
  "$local_clone" "$a" "$a_db" "$fresh_b_db" "$pulls_json" "$scenario"
```

## Allocation, parity, startup and read latency

```sh
"$bundle/node" scripts/test-shared-graph.mjs \
  --cli "$bundle/bin/codegraph" --scratch "$scratch" \
  --fixture full --repo "$local_clone" --from "$a" --to "$b" \
  --stock-cli "$stock_167/bin/codegraph" --scenario "$scenario" \
  --cgroup-parent "$delegated_cgroup"
```

Add `--legacy-cli "$stock_164/bin/codegraph"` for Agent Infrastructure. The
historical control uses upstream 1.6.4 to reproduce the 24 missing edges and
24 extra unresolved references on that exact full pair. The separate stock
1.6.7 diagnostic does not act as the fresh oracle.

- `c-r1` measures the entire checkout state directory against the allocated
  base database, for zero, thirty, and one hundred differences, a high-fan-in
  change, and the five merged pull requests' file sets.
- `c-r2` checks the stable row multisets, both edge endpoints and source
  origins, the raw and derived phase databases, and read actions. It compares
  stdout bytes, stderr bytes and exit status with no normalization. It checks
  mode-specific `status --json` fields separately from logical counts and
  freshness. Run the sealed search command against the same archive.
- `c-r3` checks actual parser-entry paths and measures unchanged `init` wall
  time and writes for the scratch block device. A delegated Linux control
  group v2 directory must allow child creation and migration and have `io`
  enabled. The harness retains before/after `io.stat`; a measured positive
  arm on the same device must validate write accounting.
- `c-r6` alternates which arm runs first, times five pairs per case, and uses
  the nearest-rank 95th percentile of shared/fresh ratios per command. It
  explains SQL prepared by the released read methods against the attached
  base, including a forced-scan control. The p95 limit is `1.5`.

A cluster job without a delegated controller can use `--part graph` and obtain
`c-r3` separately from an isolated build-container measurement. For delegated
host verification without a new full base build, transfer the same candidate's
closed A generation and newest pointer into a private store. Then run:

```sh
"$bundle/node" scripts/test-shared-graph.mjs \
  --cli "$bundle/bin/codegraph" --scratch "$scratch" \
  --fixture full --repo "$local_clone" --from "$a" \
  --part init --sealed-store "$sealed_store" --cgroup-parent "$delegated_cgroup"
```

The write measurement uses cgroup I/O. Missing populations or instrumentation
are `UNKNOWN`. Use `--part parity` for only the pinned pair's graph and read
comparisons, with the same `c-r2` controls, including interruption before base
and overlay publication and a blocked write-ahead log checkpoint.

## Base update and garbage collection

```sh
"$bundle/node" scripts/test-shared-graph.mjs \
  --cli "$bundle/bin/codegraph" --scratch "$scratch" --part lease-probe
"$bundle/node" scripts/test-shared-graph.mjs \
  --cli "$bundle/bin/codegraph" --scratch "$scratch" --part update-smoke
"$bundle/node" scripts/test-shared-graph.mjs \
  --cli "$bundle/bin/codegraph" --scratch "$scratch" --part update-controls
```

`lease-probe` checks that the release reader holds the exact base lease before
SQLite attaches the base. `update-smoke` updates a single file from an installed
parent whose Git commit and newest pointer are absent. `update-controls` runs
`base gc` with three public fixture generations. It checks that a paused first
open keeps its base and that the collector deletes it after the read closes
and its registration is removed. The collector also keeps the newest and a
recently registered generation, then deletes the registered one after expiry.
In the negative control, a preload bypasses the exclusive lock attempt for the
paused reader's lease. The collector deletes the older base and the read fails.
The same check kills and retries during snapshot, extraction reuse, resolution,
database staging, checkpoint, and publication. A separate update with a busy
checkpoint must leave only the parent installed.

```sh
"$bundle/node" scripts/test-shared-graph.mjs \
  --cli "$bundle/bin/codegraph" --scratch "$scratch" --part update-chain \
  --fixture full --repo "$local_clone" --from "$a" --to "$b" --scenario "$scenario"
```

`update-chain` takes eight chronological first-parent targets spaced across
the pinned pair and ends at B. It compares every installed generation to a
fresh index at the same commit, checks the parser trace, and compares raw read
stdout, stderr and exits. Reuse the pinned-pair scenario's `samples` array.
The run also reads a symbol from a changed file when the fresh index has a
candidate and saves the per-generation result to `base-update-chain.json`.

## Sync timing

```sh
"$bundle/node" scripts/test-shared-graph.mjs \
  --cli "$bundle/bin/codegraph" --scratch "$scratch" \
  --fixture full --repo "$local_clone" --from "$a" --to "$b" \
  --stock-cli "$stock_167/bin/codegraph" --performance --measure-first
```

Measure-first profiles one pair each for 1 and 30 edits and for the 15-minute
main delta. It reports phase CPU and wall time, hash timing, staging and WAL
high-water marks, and Linux process-tree `write_bytes`. The stock binary runs
unmodified with a profiling preload: stock phase CPU is CPU since the prior
stock checkpoint, and stock storage is a 5 ms sampled high-water mark rather
than a guaranteed exact peak. Timed *acceptance* trials run without profiling.
Compare the two `main-15m` shared times in the two private
`measure-first-summary.json` files against the 1,800-second total-cycle limit;
the jobs may run on separate workers, so sum the measured durations rather
than subtract their timestamps. Measure-first is not a c-r9 verdict.

Remove `--measure-first` for `c-r9`. It runs five interleaved shared/stock
pairs for 1, 10 and 30 edits, first against the current generation and then
against a generation at the first-parent tip of 24 hours earlier. The chosen
edits do not overlap changes between the two generations. Each old-generation
trial checks that the checkout stays on its original generation despite having
a newer base available. A separate current-generation case times one new edit
after both indexes already hold the same 100 differences. The harness checks
the indexed paths and content hashes after each pair. The shared median must
be no higher than stock. In five separate pairs, the harness adds the measured
stock median to each shared `sync`.
The same median gate must reject those control runs. Add `--sync-generation newest`
or `--sync-generation old-pinned` to split the two generations between jobs
without changing the trials. Use the same worker and volume for both arms of
each pair.

To keep base builds out of the timing container, restore the verified archives
into separate private stores. Pass the pinned `--from` store as `--sealed-store`
and the store built at the 24-hour-old first-parent commit as `--sealed-old-store`.
Use `--sealed-release-sha` with the SHA-256 of the Linux archive that built both
generations. The harness publishes the newer generation in the private old
store after the trial overlay has opened on the old generation.

## Build-cluster recipe

Reuse the predecessor `make-cluster-job.cjs` template and pipe its JSON through
`cluster-job.cjs`. Stage `codegraph-linux-x64.tar.gz` and exact-head
`harness.tgz` (the two harness script paths) under the input prefix for the run.

For full Agent Infrastructure jobs (`update-chain`, `parity`, `graph`,
`performance` and `measure-first`), get the numeric GitHub repository ID from
an authenticated `gh api repos/theorem-labs/agent-infra --jq '.id'` lookup.
Record that lookup for the archived repository and pass its ID as `repository_id`.
Choose a distinct `run_id` per job so each job has its own result keys. Use a
letter or digit first, followed by letters, digits, hyphens or underscores.
The renderer checks both exact prefixes, with the same run ID and a trailing
slash on each, and sets the pod's service account to `codegraph-bases-acceptance`.
The worker uses that ID in the builder configuration and checks it in the
sealed manifest.

```sh
node "$predecessor_job_generator" agent-infra "$session" parity "$head" "$sha256" \
  | node scripts/shared-graph/cluster-job.cjs agent-infra "$mode" "$head" "$sha256" "$scratch_gib" \
    --service-account codegraph-bases-acceptance \
    --repository-id "$repository_id" \
    --input "gs://theorem-codegraph-source/acceptance/$run_id/" \
    --output "gs://theorem-codegraph-bases-test/harness/v1/github.com/theorem-labs/agent-infra/repositories/$repository_id/$run_id/" \
  > "$job_file"
```

Legion jobs and the synthetic modes (`lease-probe`, `update-smoke` and
`update-controls` for either target) use the account from the template and the
positional command below. They use `gs://theorem-build-io/in/infra/6812-t3-HEAD8/`
for `parity`, `update-chain` and the synthetic modes, and
`gs://theorem-build-io/in/infra/6812-t2b-HEAD8/` for `graph`, `measure-first` and
`performance`. Their results go under the corresponding `out/infra/` run prefix
in the same bucket, followed by `TARGET-MODE/`. Synthetic modes stage only the
release and harness archives. Full Legion modes stage Legion repository
inputs.

For full-tree jobs, pack the bare clone named `TARGET.git` as `TARGET.git.tgz`,
including the required history. Stage `TARGET.scenario.json` for `graph`,
`parity` and `update-chain`. Use the verified `stock-1.6.7.tgz` for `graph`,
`parity` and the timing modes. Agent Infrastructure `graph` and `parity` also
use `stock-1.6.4.tgz`. The stock archives' top-level folders must match their
filenames without `.tgz`. Verify each upstream archive against its release
checksum before staging.

```sh
node "$predecessor_job_generator" "$target" "$session" parity "$head" "$sha256" \
  | node scripts/shared-graph/cluster-job.cjs "$target" "$mode" "$head" "$sha256" "$scratch_gib" \
  > "$job_file"
```

Satisfy the acceptance deadline receipt requirement before live cluster use.
For full Agent Infrastructure runs, use the protected prefixes after their
bucket and service-account grants are deployed. Read results by exact object
key with `gcloud storage cat` from a build job running as
`codegraph-bases-acceptance`.

Size full-tree volumes for source objects, installed generations, fresh
indexes, phase snapshots and temporary write-ahead logs. With `manager_context`
set to the build manager, check server admission.

```sh
kubectl --context "$manager_context" -n builds create --dry-run=server \
  -f "$job_file" -o jsonpath='{.spec.managedBy}'
```

If the dry run returns `kueue.x-k8s.io/multikueue` and the build class can finish
within the admitted deadline, submit with
`kubectl --context "$manager_context" -n builds create -f "$job_file"`.
The job writes `run.log`, `observations.tgz` and, for
`graph` and `parity`, `phase-snapshots.tgz` under its output prefix.
