# Shared graph differential check

Run on Linux with Git, `flock`, GNU Coreutils and Node 24. Supply the CLI from
an extracted CodeGraph release archive built from the revision under test. The
harness neither installs the CLI nor downloads any inputs.

```sh
npm run test:shared-graph -- --cli "$bundle/bin/codegraph" --scratch "$scratch"
```

The default fixture creates a small public Git repository with no changes
between the base and the test checkout. One physical checkout has three
separate index directories. Two fresh full indexes act as independent oracles;
the shared index cannot use either one when it initializes. Each arm has
its own home and Git configuration. The harness tests both the configured store
and the `CODEGRAPH_SHARED_DIR` override.

## Full pinned runs

Use a local canonical clone that already contains the requested commit and has
its canonical forge URL as `origin`. Keep its object store available until the
run and any inspection finish: the private fixture clone borrows those Git
objects. The harness uses the same commit for the base and checkout; it rejects
distinct revisions in this slice. The scratch parent must already exist, have
room for two worktrees and three builds, and use a block filesystem with cgroup
writeback accounting. Run the full repositories one at a time.

```sh
nice -n 19 ionice -c 3 npm run test:shared-graph -- \
  --cli "$bundle/bin/codegraph" --scratch "$scratch" \
  --fixture full --repo "$local_clone" --from "$commit" --to "$commit" \
  --cgroup-parent "$delegated_cgroup"
```

`--cgroup-parent` needs a caller-provided Linux cgroup v2 directory with `io`
already enabled in `cgroup.subtree_control`, permission to create child groups,
and permission to move subprocesses from the caller's group into those children.
The harness does not enable controllers, require root, or fall back to process
I/O. It measures fresh and shared `init` in distinct new child groups, flushes
buffered writes and retains the raw before/after `io.stat` readings. It uses
`findmnt` to count bytes for the scratch mount's block device without also
counting the devices underneath it. The fresh run must show writes on that
same device. An unsupported or unreadable measurement fails with `UNKNOWN`.
Without `--cgroup-parent`, the check compares the graph, allocation, parse
count, and startup time, but does not measure write bytes for c-r3.

Use `--dist "$bundle/lib/dist"` if `--cli` points to a custom wrapper outside
the archive. To opt in to fixed symbol samples, put a JSON array of
`{"symbol":"exampleFunction","file":"src/example.ts"}` objects in a private file
and pass `--samples "$sample_file"`. An optional `affected` field names a test
file that must appear in the `affected` result. Without `--samples`, the harness
selects stable samples from an independently built fresh index.

Run the sealed multi-shard search test with the same bundle. This needs the
repository's development dependencies installed; it uses the released database
adapter and scorer, not the source-build scorer.

```sh
CODEGRAPH_SHARED_SEARCH_DIST="$bundle/lib/dist" \
  "$bundle/node" node_modules/vitest/vitest.mjs run --config scripts/shared-graph/vitest.config.mts
```

The harness prints its private scratch path and retains it for inspection. It
prints the source commit, per-build durations and parse counts, allocated bytes,
and logical row counts. A CLI mismatch leaves the exact byte streams in scratch.
