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
are `UNKNOWN`. The lifecycle check exercises interruption before base and
overlay publication and a blocked WAL checkpoint. It records the later-slice
garbage collection and shared watcher controls in `deferred-controls.json`.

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

Remove `--measure-first` for `c-r9`. The harness checks the fixed sample
against the SHA-256 pinned for its base in `samples/manifest.json`. Legion
uses `samples/legion-edits-v1.json` and `samples/legion-old-edits-v1.json`.
Stage the private Agent Infrastructure samples separately. Pass the newest
file with `--edit-sample` and the older file with `--old-edit-sample`.

The harness reverses each sampled pull request onto the pinned tree using its
first parent's file bytes. It times five interleaved pairs per edit, resetting
both indexes before each pair. Each timed graph is compared with a fresh
full index of the edited tree. It reports both arms' medians over 150 runs
and separately over the 50 runs in each size. The overall shared median must
be at most the stock median. A second pass adds the observed stock median
as a delay to each shared sync and requires the median check to reject it.

The 24-hour-old generation uses a separately qualified sample from the same
merged pull request history. The harness checks that the newest generation
would give at least one old edit more indexed differences and that the old
checkout stays pinned to its original generation. The newest job also times
one edit after both indexes hold 100 differences. Use `--sync-generation
newest` or `--sync-generation old-pinned` to run the generations in separate jobs.
Keep both arms of each pair on the same worker and volume.

To prepare both samples, use the same verified pull request history bytes.
The JSON object has `repo`, `base` set to the newest pin, `complete: true`
and `pullRequests`. Each entry has `number`, `mergedAt`, `changedFiles` and
`merge`. Use a Git fixture with the merged commits and their first-parent
trees. The harness derives the changed paths from those trees so a rename
includes its source and destination. Run preparation on the verified store
for that generation in a build job.

```sh
"$bundle/node" scripts/test-shared-graph.mjs \
  --cli "$bundle/bin/codegraph" --scratch "$scratch" \
  --fixture full --repo "$local_clone" --from "$a" --to "$b" --performance \
  --sealed-store "$sealed_store" --sealed-release-sha "$archive_sha256" \
  --edit-sample-history "$history" --edit-sample-history-sha "$history_sha256" \
  --prepare-edit-sample "$selected_output"
```

For older preparation, add `--sync-generation old-pinned`, point
`--sealed-store` at the older store, and keep the same `--from` and history.
Preparation reports examined, skipped and selected counts and the output
digest. It exits nonzero if any size has fewer than ten qualifying edits.
The manifest has `version: 1` and `repositories`, keyed by normalized
repository name. Each entry holds the verified `historySha256`, `base` and
`sha256` for the newest sample and an `old` object with the older `base` and
`sha256`. The history digest applies to both samples. Include the
manifest and both Legion samples in the harness archive. Keep the Agent
Infrastructure selections and all private preparation inputs in private staging.

To keep base builds out of the timing container, restore the verified archives
into separate private stores. Pass the pinned `--from` store as `--sealed-store`
and the store built at the 24-hour-old first-parent commit as `--sealed-old-store`.
Use `--sealed-release-sha` with the SHA-256 of the Linux archive that built both
generations. The harness publishes the newer generation in the private old
store after the trial overlay has opened on the old generation.

## Build-cluster recipe

Reuse the predecessor `make-cluster-job.cjs` template and pipe its JSON through
`cluster-job.cjs`. Stage `codegraph-linux-x64.tar.gz`, exact-head `harness.tgz`
(the two harness script paths), and `TARGET.git.tgz` (a private bare clone
named `TARGET.git` inside) into the private build bucket under
`in/infra/6812-t2b-HEAD8`. The clone needs the pinned trees, merge history
and first-parent blobs for the sample edits. A blobless clone alone cannot
materialize the edits offline. Upload the verified stock archives as
`stock-1.6.7.tgz` and, for Agent Infrastructure graph mode, `stock-1.6.4.tgz`.
Their top-level folders must be `stock-1.6.7` and `stock-1.6.4`. Stage
`TARGET.scenario.json` for `graph` and both `agent-infra.edits-v1.json` and
`agent-infra.old-edits-v1.json` for Agent Infrastructure `performance`.
Verify each upstream archive against its release checksum before staging.
Keep credentials out of archives, manifests and job arguments.

```sh
node "$predecessor_job_generator" "$target" "$session" parity "$head" "$sha256" \
  | node scripts/shared-graph/cluster-job.cjs "$target" "$mode" "$head" "$sha256" "$scratch_gib" \
  > "$job_file"
kubectl -n builds create --dry-run=server -f "$job_file" -o jsonpath='{.spec.managedBy}'
```

Use an identified `builds` manager context. Modes are `measure-first`, `graph`
and `performance`. Size the volume for both worktrees, multiple full indexes,
phase snapshots and temporary write-ahead logs; the predecessor's capacity for
one pinned revision is not a sizing result for this job. Submit only if the
server dry run returns `kueue.x-k8s.io/multikueue` and the selected build class
can finish the mode within its admitted deadline. `kubectl -n builds create
-f "$job_file"` starts the run; it is not part of harness preparation. The job
writes the log, observations and any phase databases to the private output
prefix. Keep those artifacts private.
