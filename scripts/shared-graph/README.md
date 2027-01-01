# Shared index fixture

Run from a CodeGraph checkout with an extracted Linux x64 release bundle.

```sh
"$pkg/node" --disable-warning=ExperimentalWarning scripts/test-shared-graph.mjs --cli "$pkg/bin/codegraph"
CODEGRAPH_KERNEL=0 "$pkg/node" --disable-warning=ExperimentalWarning scripts/test-shared-graph.mjs --cli "$pkg/bin/codegraph"
```

The fixture builds a sealed base and two fresh standalone indexes. It checks that shared attachment parses no files and reads every graph row from the base. It compares 14 CLI reads, four graph tables and physical node and edge IDs. For `query --json`, comparisons project out the write timestamp from both arms. The command itself still prints it.

`check-repair.mjs --class A|B|C|D|E --cli <executable>` runs the Cargo input, interrupted sync, standalone configuration, coded control and physical row checks. Run the configuration case as an unprivileged user so a mode-000 file can reject reads.

`check-checkout.mjs --cli <executable>` checks that edits and discovery-order changes refuse reads, that a build can recover after Git registers an incomplete worktree, and that a checkout can detach and attach a newer matching base.
