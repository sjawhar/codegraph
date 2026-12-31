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
`cluster-job.cjs`. Stage `codegraph-linux-x64.tar.gz` and exact-head
`harness.tgz` (the two harness script paths) under the input prefix for the run.

For full Agent Infrastructure jobs (`update-chain`, `parity`, `graph`,
`performance` and `measure-first`), use a unique lowercase run ID and stage all
inputs under `gs://theorem-codegraph-source/acceptance/RUN_ID/`. The renderer
reads the numeric repository ID with an authenticated
`gh api repos/theorem-labs/agent-infra` lookup and refuses the route unless
GitHub confirms the private repository. Set `route` with the repository ID
returned by GitHub and the same run ID used for staging. The renderer checks
both exact prefixes, sets the pod's service account to
`codegraph-bases-acceptance`, passes the ID to the harness for the builder
configuration and the sealed manifest check, and writes the harness output only
to `run.log`, not to the pod log.

```sh
repo_id=$(gh api repos/theorem-labs/agent-infra --jq '.id')
route=(
  --service-account codegraph-bases-acceptance
  --input "gs://theorem-codegraph-source/acceptance/$run_id/"
  --output "gs://theorem-codegraph-bases-test/harness/v1/github.com/theorem-labs/agent-infra/repositories/$repo_id/$run_id/"
)
```

Legion jobs and the synthetic modes (`lease-probe`, `update-smoke` and
`update-controls` for either target) use the account from the template and an
empty `route` array. They use `gs://theorem-build-io/in/infra/6812-t3-HEAD8/`
for `parity`, `update-chain` and the synthetic modes, and
`gs://theorem-build-io/in/infra/6812-t2b-HEAD8/` for `graph`, `measure-first` and
`performance`. Their results go under the corresponding `out/infra/` run prefix
in the same bucket, followed by `TARGET-MODE/`. Synthetic modes stage only the
release and harness archives. Full Legion modes stage Legion repository
inputs.

For full-tree jobs, pack the bare clone named `TARGET.git` as `TARGET.git.tgz`
with the pinned trees and merge history. Include the first-parent blobs needed
to replay the performance sample edits offline. Stage `TARGET.scenario.json`
for `graph`, `parity` and `update-chain`. Use the verified `stock-1.6.7.tgz`
for `graph`, `parity` and the timing modes. Agent Infrastructure `graph` and
`parity` also use `stock-1.6.4.tgz`. The stock archives' top-level folders must
match their filenames without `.tgz`. Verify each upstream archive against its
release checksum before staging.

For Agent Infrastructure `performance`, stage `agent-infra.edits-v1.json` and
`agent-infra.old-edits-v1.json` under the protected input prefix. Keep credentials
out of archives, manifests and job arguments.

```sh
node "$predecessor_job_generator" "$target" "$session" parity "$head" "$sha256" \
  | node scripts/shared-graph/cluster-job.cjs "$target" "$mode" "$head" "$sha256" "$scratch_gib" "${route[@]}" \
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

## Class checks (t7b root fixes)

These tools are test-only. They live in this directory and in no product
path. Run their self-checks with Node.js 22.12 or newer:

```sh
node --test scripts/shared-graph/check-tools.test.mjs
```

Each self-check breaks the subject of its instrument and requires the
instrument to report it. A tool that has nothing to read reports UNKNOWN, not
a pass.

### Failure codes: `check-failure.mjs`

Every check throws `CheckFailure(code, detail, message, {check})`. `code` is
one of `CHECK_CODES`. `detail` takes only the string keys `subject`, `table`
and `path`. `defineCheck('<area>.<check>', code)` names one check and binds it
to one code. Self-controls use `expectCheckFailure(fn, code, {check})` or
`expectCheckFailureAsync`. These match the code and the check name, and never
the message.

### Message scrambler: `scramble-check-message.cjs`

```sh
CODEGRAPH_SCRAMBLE_CHECK_MESSAGE='{"log":"<cell>/scramble.jsonl","only":{"matcher":"<text>"}}' \
  NODE_OPTIONS="--require scripts/shared-graph/scramble-check-message.cjs" <harness command>
```

The preload replaces the message of each error thrown inside `assert.throws`,
`assert.rejects` and every `CheckFailure`, before a matcher sees it. It keeps
the object, its class and its `code`. It logs `{pid, via, check, code, site,
scrambled, original}`. `only` limits it to one control, by `code` or by text in
the expectation. If a callback does not throw, the preload does not make an
error. A log with no line for the intended control proves nothing.

### Verification window receipts and faults: `faults.cjs`

The product reports each verification window only while `CODEGRAPH_HARNESS_FAULT`
is set (`reportVerificationWindow` in `src/shared/phases.ts`):
`initial-verification` (route `null`), `late-revalidation` and `publication` on
route `wal` (publish `commit`) or `private-swap` (publish `backup` or `rename`).
`{"receipts":"<file>"}` in that variable appends one JSON line per edge. These
are product receipts. They are not harness records.

The preload supports the c-r2 publication pauses and the base-update and lease
controls described above. Each `ready` file contains a JSON receipt with the
process ID and details of the observed operation. `CODEGRAPH_FAULT_PLAN` adds:

- `{mode:'inventory', dir}`: one line per call to `<dir>/faults.<pid>.jsonl`,
  `{kind:'call', pid, thread, window, route, publish, op, path|fd|argv, ordinal,
  threw, sha256?}`, plus `{kind:'window'}` lines at window edges. Calls are
  every `fs` method (sync, callback and promises) and every Git child process.
  Ordinals count the main thread's top-level calls in each window. Worker calls
  carry the window but no ordinal. A call that Node makes inside another
  wrapped call is not recorded.
- `{mode:'throw', window, route?, at:N, error}`: the N-th call fails the way
  that API fails, with `EACCES`, `ELOOP`, `EIO`, `EMFILE` or a plain `Error`.
- `{mode:'pause', window, route?, at:N|'start'|'end'|'backup', ready, release,
  timeoutMs?}`: writes `ready` (JSON) and blocks until `release` exists.
  `at:'backup'` stops inside SQLite's online backup at a progress step that
  still has pages left.
- `transition:'unproved-patch'` (any mode): at the first WAL late-revalidation
  start, the preload throws the product's own `UnprovedOverlayPatch`, so the
  writer takes the private-swap fallback. A `{kind:'transition'}` line marks
  this.

The preload stops at load if it has neither a `kind` nor a plan.

### Driver: `check-repair.mjs`

```sh
"$runtime" --disable-warning=ExperimentalWarning scripts/shared-graph/check-repair.mjs \
  --class {A|B|C|D|E} --cli "$pkg/bin/codegraph" --source "$code" \
  --baseline "$stock/bin/codegraph" --scratch "$cell" [--case <name>]
```

Exit 0 is a pass. Exit 1 is a named-class failure, and the JSON names the
case, the fixture and the stream files. Exit 2 is UNKNOWN. Cases:

- Class A checks Cargo, project files, workspace export order, supported
  untracked additions and package location, and audits recorded inputs.
  `cargo-target-empty` checks that an empty `target/` leaves the answer readable.
- Class B `symlink-loop` and `mode-000` exercise unreadable sources.
  `sync-controls` exercises writer interruption and recovery. `inventory`
  inventories verification calls for the sweep. Use
  `fault-sweep-<route>-<error>` for an entire error and route, or append
  `-<first>-<last>` for an inclusive ordinal range. Routes are `initial`,
  `late-wal`, `late-private-swap` and `late-backup`. Errors are `EACCES`,
  `ELOOP`, `EIO`, `EMFILE` and `Error`. Use `fault-sweep-<route>-census`
  to obtain the expected population for each route.
- C `order`: runs `order-baseline.cjs` (Task 3's fixture and reads) on
  `--cli` and `--baseline`, and compares both with `decision-65-pinned.json`.
  The subject must give one answer on its fresh, synced and shared arms, equal
  to the pinned `fork` answer. The baseline must equal the pinned `offer`
  answer and must fail the arm check. `--order-driver` and `--order-pinned`
  override the two files. `optin` (`xdg-mode-000`): with
  `CODEGRAPH_SHARED_CONFIG` unset, a mode-000 XDG `shared.json` must not change
  a standalone read (`CONFIG_ACCESS`).

### Read audit: `audit-reads.mjs`

```sh
node scripts/shared-graph/audit-reads.mjs --write-snapshot "$checkout" "$cell/snapshot.json"
node scripts/shared-graph/audit-reads.mjs --root "$checkout" --snapshot "$cell/snapshot.json" \
  --inventory "$cell" --trace "$trace" --manifest "$manifest" [--allow allow.json] [--subject-without-trace]
```

Each filesystem read, stat or listing under the root, on any thread, needs
snapshot evidence, a matching manifest witness, or an explicit allowance.
Tracked content reads must match the bytes in the snapshot. Traced reads
match the process, thread and operation and require a witness with the same
descriptor and digest. Nested reads use the witnessed derived ancestor.
The audit only accepts a bounded file read's hash after the preload observes
all bytes through end of file. A missing read fails `UNRECORDED_READ`; an
empty inventory or trace is UNKNOWN.

### Standalone parity: `standalone-parity.mjs` and `project-query-json.mjs`

```sh
node scripts/shared-graph/standalone-parity.mjs --before "$a/bin/codegraph" --after "$b/bin/codegraph" \
  [--wasm] [--updated-at raw|project|fork] [--project <dir>]... [--fork-rows rows.json]
```

The tool builds fresh standalone indexes with a private HOME and
`CODEGRAPH_SHARED_CONFIG` unset. It attests the parser on both arms and
compares the four graph tables row for row, keeping repeated rows. It also
compares each read's stdout, stderr and exit status. It runs t7a's
removed-call controls on the built-in fixture. `--updated-at project` removes
`node.updatedAt` from `query --json` on both arms (`removeNodeUpdatedAt`).
`fork` requires the fork to omit it and to equal pristine without it
(`compareForkPatchedQueryJson`). A difference is explained only by a
`--fork-rows` entry `{name, case, command, before:{stdoutSha256},
after:{stdoutSha256}}` for that exact read. c-r2's `--part parity` uses neither
projection. It compares raw streams.

What a project must hold to be compared:

- The dump must list all four tables. Nodes and files must hold rows. An
  edges or refs table with 0 rows is compared like any other.
- In native mode, the kernel leaves languages it does not parse to wasm, so a
  project may have fewer native bundles than bundles. The built-in fixture is
  TypeScript and must be all native. The two arms' bundle and native counts
  are a compared row, `parser evidence`.
- So in native mode a project's own counts do not prove that the native parser
  loaded: a Go project has 0 native bundles when the kernel loads, and a
  TypeScript project indexed by wasm on both arms agrees with itself. A native
  run with `--project` therefore starts with a native parser probe. Each arm
  indexes the built-in fixture (3 TypeScript files) in its own checkout, with
  the same runner and environment as its project inits, and all 3 bundles must
  be native. If not, the run is UNKNOWN (exit 2) and names the arm. The
  accounting JSON records each arm's probe counts as
  `nativeProbe: {before: {bundles, kernel}, after: {bundles, kernel}}`. A
  `--wasm` run has no probe (every bundle must be wasm), and a run without
  `--project` needs none (its fixture case must be all native).
- The reads name up to three functions or methods with a simple name (an
  identifier: letters, digits, `_` and `$`, not starting with a digit). A
  project with none uses its other simply named nodes, except files. A project
  with none of those gets only `files` and `affected`, and a `symbol reads`
  row. That row is `not-applicable` only when neither arm's dump holds such a
  node. Otherwise it is unexplained.

`standalone-parity.test.mjs` runs these rules on two built CLIs and on small
generated projects. Each rule has a clean case and a planted one-row
difference that must fail with `STANDALONE_DIFF`. One more case checks that
the built-in fixture must still be all native. For the native parser probe, a
TypeScript and a Go project are run natively where the kernel cannot load on
either arm (a copy of each CLI with a damaged kernel file, and
`CODEGRAPH_KERNEL=0` for every command). Each must be UNKNOWN and name the
arm, and its twin, where the kernel loads, must pass with 3 of 3 native on
each arm:

```sh
STANDALONE_PARITY_BEFORE="$a/bin/codegraph" STANDALONE_PARITY_AFTER="$b/bin/codegraph" \
  [STANDALONE_PARITY_UPDATED_AT=raw|project|fork] node --test scripts/shared-graph/standalone-parity.test.mjs
```

`STANDALONE_PARITY_UPDATED_AT` defaults to `fork`. Without both CLIs, every
case is skipped. A skip is not a pass.
