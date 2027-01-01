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

The harness accepts the public pinned pairs in `fixtures.mjs` and the private
pairs described below. Supply canonical clones
with both pin objects, the first-parent history and the chosen pull-request
objects. Do not use a shallow clone. The private fixture borrows Git objects
from the supplied clone; keep that clone until the run is done. Use isolated,
dependency-free fixture worktrees. Do not commit private source, object packs,
fixture JSON, logs or credentials to the public fork.

Public source pins Legion only. Agent Infrastructure's commits and sample
digests are private identifiers (decision O1, ruling 212). Set
`CODEGRAPH_PRIVATE_PINS` to a JSON file keyed by normalized repository name.
Each entry is `{"from": SHA, "to": SHA, "manifest": {"base", "historySha256",
"sha256", "old": {"base", "sha256"}}}`, where `manifest` has the form of a
`samples/manifest.json` entry. The harness takes the repository's pair and its
c-r9 sample entry from that file. It refuses a file of another shape and a
repository that public source already pins. Without the variable, an Agent
Infrastructure fixture or sample stops as UNKNOWN (`PrivatePinsUnknown`); it is
never skipped. The session's source for the file is the Dispatch artifact
`r9-agent-infra-pins.json` on INFRA-6812. Stage it with the other private
inputs, not in the harness archive.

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
  --strace "$strace"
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
  time and its write bound with the process I/O meter (see "c-r3 write
  meter" below). `--strace` names the absolute path of the strace executable.
- `c-r6` alternates which arm runs first, times five pairs per case, and uses
  the nearest-rank 95th percentile of shared/fresh ratios per command. It
  explains SQL prepared by the released read methods against the attached
  base, including a forced-scan control. The p95 limit is `1.5`.

A run without a tracer can use `--part graph` and obtain `c-r3` separately.
To measure `c-r3` without a new full base build, transfer the same candidate's
closed A generation and newest pointer into a private store. Then run:

```sh
"$bundle/node" scripts/test-shared-graph.mjs \
  --cli "$bundle/bin/codegraph" --scratch "$scratch" \
  --fixture full --repo "$local_clone" --from "$a" \
  --part init --sealed-store "$sealed_store" --strace "$strace"
```

### c-r3 write meter

`process-io.py` runs the CLI under a Linux child subreaper
(`PR_SET_CHILD_SUBREAPER` through Python `ctypes`). It reads its own
`/proc/self/io` before the CLI starts and again after `waitpid` has returned
every child and adopted descendant until `ECHILD`. It reports `wchar` and
`write_bytes`. strace traces the measured process tree: forks, `execve`,
mappings, `SIGCHLD` dispositions and the writes to the parse trace. The write
bound is `wchar` plus 32 KiB for each verified writable SQLite shared-memory
mapping (`*.db-shm` of exactly 32,768 bytes in the state directory). The 64 MiB
limit applies to that bound (`WRITE_BUDGET`, `acceptance.write-budget`).

These give `UNKNOWN` (exit 2): a writable shared file mapping of any other file
or size; a missing or inconsistent `wchar` or `write_bytes`; a syscall trace
whose records disagree with strace's own syscall totals, or that ends early; a
parse trace whose bytes disagree with the traced writes to it; a descendant
alive 60 s after the CLI exits; the CLI past its 1,800 s deadline; a tracer that
cannot trace. The cgroup v2 `io.stat` meter is gone: builds pods do not
delegate the `io` controller, and the bound above already charges each writable
mapping in full.

`--part init` first qualifies the meter. A direct child and a double-forked
writer that calls `setsid` each write 96 MiB, and the subreaper delta must show
each one. With subreaping disabled, the same double-forked writer must give
`UNKNOWN` after its original process group is gone. A traced program with one
32 KiB shared-memory mapping and two parse records must verify, and three
copies of its trace must give `UNKNOWN`: without the mapping record, cut at
half, and with the last parse record dropped. A writable mapping of a database
file must give `UNKNOWN`. Then the part runs these stages, each in the
`init-stages.json` ledger:

| Stage | Requires |
| --- | --- |
| `instrument-qualification` | The qualification above |
| `write-limit-control` | `force-write.cjs` adds 65 MiB of writes inside `init`; the meter sees them and the bound fails `WRITE_BUDGET` |
| `unchanged` | Exit 0, status ready at the sealed generation with 0 differences, an empty parse trace, at most 60 s, a bound of at most 64 MiB |
| `parse-control` | `parse-control.mjs` parses one unchanged tracked file with the packaged parser; the exact parse comparison fails `PARSED_FILES` |
| `thirty` | 30 differences; the parse trace matches exactly the 29 non-deleted ones |
| `incomplete-trace-control` | The real parse trace without its last record, and the real syscall trace cut at half, each give `UNKNOWN` |

The meter retains its receipts, traces and verifier output in
`c-r3-meter/` in the scratch directory. A Job uploads them, the `*.strace`
syscall traces included, in `observations.tgz`.

Missing populations or instrumentation are `UNKNOWN`. The lifecycle check exercises interruption before base and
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
against the SHA-256 pinned for its base in `samples/manifest.json`, or in the
private pins file for Agent Infrastructure. Legion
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
`sha256`. The history digest applies to both samples. Agent Infrastructure's
entry is the `manifest` object of the private pins file; when preparing its
samples, pass that object's `historySha256` as `--edit-sample-history-sha`.
Include the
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
`cluster-job.cjs`. The inputs are `codegraph-linux-x64.tar.gz`, the exact-head
`harness.tgz` (both harness script paths), `TARGET.git.tgz` (a bare clone named
`TARGET.git`), and `stock-1.6.7.tgz`. Include the pinned trees, merge history
and first-parent blobs so the harness can materialize edits offline. Verify
stock archives against their release checksums before staging. Use
`TARGET.scenario.json` for `graph`, `c-r2`, `allocation` and `read-timing`.
Agent Infrastructure also needs `stock-1.6.4.tgz` for `graph`,
`agent-infra.edits-v1.json` plus `agent-infra.old-edits-v1.json` for
`performance`, `strace-debian-amd64.tar.gz` for `c-r3`, and its pins file
`agent-infra.pins.json` for every mode. Stock archives must contain the
matching `stock-1.6.7` or `stock-1.6.4` directory.

Legion keeps the public path: stage its inputs at
`gs://theorem-build-io/in/infra/6812-t2b-HEAD8/` and give no route flags. The
Legion Job copies each input, tees the harness output to its log, and writes
`run.log`, `observations.tgz` and, for `graph` and `c-r2`,
`phase-snapshots.tgz` under `gs://theorem-build-io/out/infra/6812-t2b-HEAD8/legion-MODE/`.

```sh
node "$predecessor_job_generator" legion "$session" parity "$head" "$sha256" \
  | node scripts/shared-graph/cluster-job.cjs legion "$mode" "$head" "$sha256" "$scratch_gib" \
  > "$job_file"
kubectl --context theorem-multikueue -n builds create --dry-run=server -f "$job_file" -o jsonpath='{.spec.managedBy}'
```

Use an identified `builds` manager context. Combined modes are `measure-first`,
`graph` and `performance`; the per-check modes are in "Per-check Jobs" below.
Size the volume for both worktrees, multiple full indexes,
phase snapshots and temporary write-ahead logs; the predecessor's capacity for
one pinned revision is not a sizing result for this job. Submit only if the
server dry run returns `kueue.x-k8s.io/multikueue` and the selected build class
can finish the mode within its admitted deadline. `kubectl -n builds create
-f "$job_file"` starts the run; it is not part of harness preparation.

### Private route (Agent Infrastructure)

Agent Infrastructure runs only through the private route (rulings 102, 112
and 145). No plaintext input or output object is in any bucket, and the pod
prints no harness output. `scripts/shared-graph/private-route.cjs` is the
session side: `keygen`, `stage`, `pod-cert`, `collect-job`, `collect`,
`delete`, and `run`, which does every step for one Job:

```sh
node scripts/shared-graph/private-route.cjs run --private "$private_dir" --session-dir "$session_dir" \
  --profile private --run "$run_id" --target agent-infra --mode "$mode" --head "$head" \
  --archive-sha256 "$sha256" --scratch-gib "$scratch_gib" --template "$template_json" \
  --canary "$canary_file" [--delete-jobs] "$inputs"/* "$private_dir/agent-infra.pins.json"
```

`--private` is a directory that the user owns, with mode 0700, outside the
repository. Only it gets plaintext: `collector.key`, `collector.pem`,
`input-record.json`, the decrypted `results/`, the raw pod logs in `logs/` and
the canary sources in `canary/`. `--session-dir` gets the receipts:
`harness-job.json`, `jobs.json`, `pod-cert.json`, `input.pem`, `stage.json`,
`result.json`, `collect-job.json`, `collect.json`, `cleanup.json`,
`summary.json`, `canary-verdict.json` and `run.json`. `run` prints one
`STEP STEP_NAME ok|failed` line per step, the canary check's `CANARY_CHECK`,
`FOUND` and `UNKNOWN_SOURCE` lines, `JOBS KEPT` after a FAIL with
`--delete-jobs`, and `RUN PASS` or `RUN FAIL`; it exits 0 only on PASS. Make
the canary with `node scripts/shared-graph/route-canary.cjs new-canary` and
keep it in a private file.

Public source holds no Agent Infrastructure pin (decision O1, ruling 212). The
Job carries no `--from` or `--to` value. The pins file `agent-infra.pins.json`
is one more encrypted input of every agent-infra Job. Inside the private block
the pod keeps it in its private directory, sets `CODEGRAPH_PRIVATE_PINS` to
it, reads exactly one 40-hex `from` and `to`, and passes them to the harness,
which checks them against the same file. The session's pins source is the
Dispatch artifact `r9-agent-infra-pins-json` on INFRA-6812: read it with
`dispatch doc-read --issue INFRA-6812 --artifact r9-agent-infra-pins-json`,
keep its body only in the private directory as `agent-infra.pins.json`, and
check its SHA-256 against the `Content: sha256:` line of a version read. `run`
refuses agent-infra without that file before `keygen`. A pod without it stops
at `input-manifest`, and a pod whose file lacks one 40-hex `from` or `to` stops
at `harness` before the harness runs.

The steps of `run`, in order:

- `keygen`: the collector key and certificate (RSA-3072, CN `collector-RUN`).
- `generate`: `cluster-job.cjs agent-infra MODE HEAD SHA256 GIB` with
  `--service-account codegraph-bases-acceptance --input
  gs://theorem-codegraph-source/acceptance/RUN/ --output
  gs://theorem-codegraph-bases-test/harness/v1/github.com/theorem-labs/agent-infra/repositories/REPO_ID/RUN/
  --collector-cert COLLECTOR_PEM`. `REPO_ID` is the ID that GitHub's API
  returns; `RUN` matches `^[a-z0-9][a-z0-9-]{0,62}$`; the certificate file
  must hold exactly one PEM certificate and no key. The Job has
  `backoffLimit: 0`, the label `theorem.dev/private-route: private` on the Job
  and its pod, and the pod environment `POD_NAME`, `POD_UID`, `ROUTE_RUN`,
  `ROUTE_INPUT`, `ROUTE_OUTPUT` and `COLLECTOR_CERT_PEM`. A template that
  already sets one of these is refused.
- `dry-run` and `create` on `theorem-multikueue`: the server dry run must
  answer `kueue.x-k8s.io/multikueue`.
- `pod-cert`: the pod makes its input key and prints
  `INPUT_CERT POD_NAME POD_UID BASE64_PEM`; the session finds the one worker
  pod of the Job and checks the line and the certificate's CN.
- `stage`: `inputs.tar` (`manifest.json` with each file's size and SHA-256,
  the input files and `canary.txt`), encrypted as AES-256-GCM
  AuthEnvelopedData to that certificate and uploaded create-only as
  `INPUT_PREFIX/POD_UID/inputs.p7m`. The pod waits up to 1800 s for it.
- `wait`: the pod checks the envelope, the manifest, every size and digest and
  the archive SHA-256, runs the harness with its output only in `run.log`,
  seals `results.tar` (`receipt.json`, `route.log`, `run.log`,
  `observations.tgz`, and `phase-snapshots.tgz` for `graph` and `c-r2`) to the
  collector certificate and uploads it create-only as
  `OUTPUT_PREFIX/POD_UID/results.p7m`. Pod stdout holds only `INPUT_CERT`,
  `PRIVATE_STEP_FAILED STEP`, `RESULT_OBJECT BUCKET OBJECT GENERATION SIZE
  SHA256` and `Harness exit: N`. `STEP` is one of `input-key`, `input-wait`,
  `input-download`, `input-envelope`, `input-decrypt`, `input-manifest`,
  `extract`, `harness`, `package`, `encrypt` and `upload`; a key generation
  failure is `input-key`.
- `collect-job` and `collect`: there is no relay bucket. A collect Job on the
  same account serves that one generation on 127.0.0.1:18755 and prints
  `SERVING` and `DELETED OBJECT GENERATION STATUS`. The session reaches it with
  `kubectl port-forward`, checks the digest and the envelope, decrypts into
  the private directory and checks `receipt.json` against the pod and the
  staged input record. Only then the collect pod deletes the generation and
  proves 404. After a refused readback (digest, envelope, decrypt or receipt)
  it still deletes that generation without any decryption, and the run is
  FAIL.
- `delete`: the staged input generation is deleted and proven 404. A 403 is
  UNKNOWN, never absent.
- `summary`: the only content that leaves the route. It keeps stage words that
  the harness declares, timings, statuses and the case count.
- `canary-check`: every route pod's log and Cloud Logging entries, the Job and
  pod objects and their events, the session receipts and the object names
  under both prefixes, searched in raw, case, base64, hex and URL-encoded
  forms. The harness Job's and pod's events are read right after `pod-cert`
  and again at the check. A source that read nothing it must read is UNKNOWN,
  never PASS; a prefix that the session cannot list is UNKNOWN, and only a
  listing made after its delete was proven may be empty.

With `--delete-jobs`, `run` deletes the Jobs only after a PASS; after a FAIL
they stay until their TTL removes them. For `c-r3` the pinned tracer
`strace-debian-amd64.tar.gz` is one more encrypted input: the private account
cannot read Build I/O, and the pod checks the archive against its pinned
SHA-256 before it extracts anything.

The rehearsal profile proves the route with public data: target `codegraph`
(this fork), mode `seal` only, the template account, input
`gs://theorem-build-io/in/infra/RUN/` and output
`gs://theorem-build-io/out/infra/RUN/`, with `--rehearsal-from COMMIT` as the
fixture commit. Run it as `run --profile rehearsal --target codegraph --mode
seal --rehearsal-from COMMIT`; the session also proves the output generation's
404. `cluster-job.cjs --control leak-stdout` (rehearsal only; refused for
agent-infra with no Job) makes the pod print the decrypted `canary.txt` on its
stdout, the defect the canary check must catch. `run` has no `--control` flag,
so run that control step by step with the commands above.

## Per-check parts

Each part runs one acceptance check alone, at any head, with no file-hash pins.
Rulings 166 and 184 item 5 require them. `--part graph` and `--part all` keep
the combined run. All four parts also accept `--fixture sparse` for a public
smoke run. They refuse `--performance` and `--c-r6`.

```sh
common=(--cli "$bundle/bin/codegraph" --scratch "$scratch" --fixture full --repo "$clone" --from "$from")
"$bundle/node" scripts/test-shared-graph.mjs "${common[@]}" --to "$to" --part c-r2 \
  --scenario "$scenario" --stock-cli "$stock/bin/codegraph" [--legacy-cli "$legacy/bin/codegraph"]
"$bundle/node" scripts/test-shared-graph.mjs "${common[@]}" --to "$to" --part allocation --scenario "$scenario"
"$bundle/node" scripts/test-shared-graph.mjs "${common[@]}" --to "$to" --part read-timing --scenario "$scenario"
"$bundle/node" scripts/test-shared-graph.mjs "${common[@]}" --part seal [--seal-output NEW_DIR --sealed-release-sha "$sha256"]
"$bundle/node" scripts/test-shared-graph.mjs "${common[@]}" --part init --sealed-store "$sealed_store" \
  [--sealed-release-sha "$sha256"] --strace "$strace"
```

| Part | Check | Stages, in order | Controls that must fire |
| --- | --- | --- | --- |
| `c-r2` | Named full R2 path | `base-build`, `receipt-oracle-build`, `sealed-receipts`, `sealed-receipt-controls`, `unchanged-arm`, `historical-control` (Agent Infrastructure only), `overlay`, `fresh-a`, `effective-status`, `fresh-b`, `oracle-status`, `row-controls`, `changed-file-edge-control`, `fresh-rows`, `graph-rows`, `origins`, `phases`, `cli-controls`, `cli-bytes`, `public-controls`, `inputs-unchanged` | `checkSealedReceiptControls` on two independently built bases; `checkRowControls` (one changed node, one deleted edge, one changed reference); one deleted outgoing edge of a modified file; the phase-snapshot reference control; the mask, removed-caller and reordered-insert CLI controls; the CLI byte, stderr and exit comparator controls |
| `allocation` | c-r1 | `base-build`, `unchanged`, `high-fan-in-census`, `fixture-thirty`, `fixture-hundred`, `fixture-high-fan-in`, `fixture-pr-N` for each scenario pull request, `older-engine-overlay` | The unchanged directory made 9 MiB larger fails the 8 MiB limit, and `du` must see the plant; a standalone index fails the 0-difference budget (full only); base-size bytes fail the 100-difference budget (full only); a full parse fails the unchanged parse trace; a parse-all-on-delta fails the 30-difference parse trace (full only); a kept older-engine overlay fails `acceptance.older-engine-overlay` |
| `read-timing` | c-r6 | `base-build`, `overlay`, `fresh-a`, `effective-status`, `oracle-status`, `point-plans`, `sample-roles`, `cli-bytes`, `timing`, `inputs-unchanged` | Forced base scan and forced alias scan plans fail; a delay of one and of two fresh times on the shared read fails the 1.5 ratio; the timer must see each injected delay |
| `seal` (alias `seal-input`) | Ruling 184 item 5 seal time | `base-build`, `seal-stage-record`, `summary-tables` | The parser refuses the stream with the seal records removed, with the done record removed, and with the done record repeated |
| `init` (full only) | c-r3 | `instrument-qualification`, `write-limit-control`, `unchanged`, `parse-control`, `thirty`, `incomplete-trace-control` | See "c-r3 write meter" |

The sparse fixture runs no `fixture-*` or `sample-roles` stage. c-r1 plants an
overlay named for the base engine with `overlay` one lower, then requires the
first successful init in that state directory to delete it. c-r6 scores each
case as median shared time over median fresh time from five pairs, and each
action by the nearest-rank p95 of its case ratios. It writes
`r6-timing.trials.jsonl` and `r6-timing.result.json`. The seal part builds the
base with `CODEGRAPH_TRACE_REFERENCE_WITNESS=1` and reads the `wallMs` of the
`[base-build-progress]` `read-statistics-seal` stage. That stage writes
`shared_file_edge_totals` and `shared_node_fts_tokens`; both must be present
and nonempty. It writes `seal-stage.json`. With `--seal-output` and
`--sealed-release-sha`, the part also leaves a sealed store for `--part init`.

Each part writes `PART-stages.json` in its scratch directory and logs one line
for each stage. A stage is `PASS` only after it ran. The failing stage is
`FAIL` with the check code and name for a check failure, `UNKNOWN` for an
unmeasured result, and `ERROR` for any other harness error. Every stage after
it is `UNKNOWN (not run: STAGE did not pass)`. If the part returns with a
declared stage unrun, it fails with `UNKNOWN: PART stages did not run`.
`UNKNOWN` never means pass. It means that the harness could not measure the
check, for example a missing seal record or a sample with no changed-file edge.
Exit 1 is a check failure; exit 2 is `UNKNOWN` or a harness error.

### Per-check Jobs

`cluster-job.cjs` has one mode per check: `c-r2`, `allocation`, `read-timing`,
`seal` and `c-r3`. Legion runs them on the public path below. Agent
Infrastructure runs them only through the private route above; without the
private route flags `cluster-job.cjs` refuses `agent-infra` and emits no Job.
Stage the inputs as for `graph`. `c-r2` also needs `stock-1.6.7.tgz`. `c-r2`,
`allocation` and `read-timing` need `TARGET.scenario.json`.

```sh
node "$predecessor_job_generator" legion "$session" parity "$head" "$sha256" \
  | node scripts/shared-graph/cluster-job.cjs legion "$mode" "$head" "$sha256" "$scratch_gib" > "$job_file"
```

Each Job and its pod carry an `activeDeadlineSeconds` above the measured run of
that check: 21,600 s for `c-r2` and `allocation`, 14,400 s for `read-timing`
and `c-r3`, and 10,800 s for `seal`. The `c-r2` deadline is an estimate. The
`c-r3` Job runs `--part seal --seal-output` and then, only if that passes,
`--part init` on that store. It passes the release archive SHA-256 the Job
verified and `--strace /scratch/work/tracer/bin/strace`. The Job image has
python3 but no strace. Before any harness command, the Legion `c-r3` Job copies the
portable strace that the native c-r3 run used (Debian trixie strace 6.13+ds-1
with its libraries) from
`gs://theorem-build-io/in/infra/6812-t2b-c-r3-tracer-1401b6544da5/strace-debian-amd64.tar.gz`
at generation 1798626334067253. It stops unless the archive's SHA-256 is
`6e2422c3a57ef5e6db7f5746b474715f75c9d603296c2ff92c29cbf4a7bb0dda`. The private
`c-r3` Job gets the same archive as an encrypted input and checks the same digest.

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

The preload keeps the c-r2 publication pauses (`{kind, ready, release}`) as
they were. `CODEGRAPH_FAULT_PLAN` adds:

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
