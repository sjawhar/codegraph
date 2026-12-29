# Share an index across unchanged Git checkouts

Use the Linux x64 bundle, Git and `flock`. Configure each repository on the
machine that holds the shared index. Put a `shared.json` file in
`$XDG_CONFIG_HOME/codegraph/`, or `~/.config/codegraph/` when `XDG_CONFIG_HOME`
is unset.

```json
{
  "store": "/absolute/path/to/shared-indexes",
  "repositories": [
    {
      "repo": "example.invalid/team/project",
      "defaultBranch": "main",
      "sourceClone": "/absolute/path/to/project"
    }
  ]
}
```

Use the repository's Git origin as `repo`, in `host/owner/name` form. The source
clone must already contain the default branch. `CODEGRAPH_SHARED_DIR` can
override `store`.

```sh
codegraph base build --repo example.invalid/team/project
codegraph init --yes --local-only /absolute/path/to/another-checkout
codegraph status --strict /absolute/path/to/another-checkout
codegraph query exampleFunction --path /absolute/path/to/another-checkout
```

The base build uses a private Git worktree. An unchanged checkout attaches
that base read-only and keeps a small SQLite database of its own. Run
`codegraph sync` to check the checkout against the base again. If it finds a
difference, reads resume after you restore the matching inputs and run `sync`
again. Use the command-line reads for a shared checkout. To detach it, run
`codegraph uninit --force` from the checkout.

## When the default branch or CodeGraph version changes

Run `codegraph base build --repo example.invalid/team/project` on the machine
that holds the shared index. The command publishes a new base when the
configured branch commit or CodeGraph engine changes. Existing readers can
continue to use the previous generation.

After a CodeGraph upgrade, run `codegraph init --yes --local-only` in each
checkout whose inputs match the new base. To switch an attached checkout to a
new generation built by the same engine, run `codegraph uninit --force` and then
`codegraph init --yes --local-only` in that checkout.

## Quick public run

Use Node 24, Git and `flock`.
The fixture creates its own Git repository and runs offline. To run against a
source build after installing the project's dependencies, use:

```sh
npm run build
npm run test:shared-graph -- --cli "$PWD/dist/bin/codegraph.js" --dist "$PWD/dist"
```

For an extracted Linux x64 bundle, use the runtime that ships with it. The
bundle recipe is in [Distribution](../../BUNDLING.md).

```sh
"$bundle/node" --disable-warning=ExperimentalWarning scripts/test-shared-graph.mjs --cli "$bundle/bin/codegraph"
CODEGRAPH_SHARED_SEARCH_DIST="$bundle/lib/dist" \
  "$bundle/node" node_modules/vitest/vitest.mjs run --config scripts/shared-graph/vitest.config.mts
```

Repeat the fixture command with `CODEGRAPH_KERNEL=0` to use the WebAssembly
extractor in every arm.

The fixture creates the shared checkout's index first, then builds two full
indexes from scratch with separate configuration and index directories. It
compares graph rows and CLI exit status, stdout and stderr. It also checks
that the shared checkout parsed zero files, the overlay holds zero graph rows,
and file, symbol and edge lookups use the base's indexes. The controls alter
rows in each shared view, remove one of two definitions from an impact
response, and pass a fresh parse trace to the zero-parse check. They also
force a table scan and an indexed lookup on the checkout's own database.
A source edit checks refusal and recovery through `sync`. The fixture prints
its scratch path and leaves it available for inspection.
