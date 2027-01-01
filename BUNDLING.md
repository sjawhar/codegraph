# Distribution: self-contained bundles

The fork ships a vendored Node runtime with built-in SQLite, a prebuilt
extraction kernel, and a full-text search scorer. Installing the bundle
requires neither a system Node nor a native compiler.

## What's in a bundle

[`scripts/build-bundle.sh`](scripts/build-bundle.sh) builds one archive per target.

```
codegraph-<target>/
  node                     # official Node runtime for <target>
  lib/
    dist/                  # compiled app, grammars, schema and SQLite scorer
    node_modules/          # production deps only (pure JS / wasm — portable)
  bin/
    codegraph              # launcher → runs the bundled Node with the app
```

The fork publishes `darwin-arm64`, `darwin-x64`, `linux-x64`, and `linux-arm64`.
Each target is built and run on a native GitHub-hosted runner.

```bash
scripts/build-bundle.sh linux-x64            # -> release/codegraph-linux-x64.tar.gz
```

The Node runtime is the official nodejs.org release named by the script's
default `NODE_VERSION` (or its second argument). The download is refused
unless it matches the SHA-256 listed in that release's `SHASUMS256.txt`.

## Release pipeline

Push a release tag on a commit on the default branch to start the
[Release workflow](.github/workflows/release.yml). The tag must be `v` followed
by the version in `package.json`, which is the version the archive reports.
It builds and unpacks all four archives, then loads the scorer in a worker
thread with the bundled Node and runs a full-text search. The release publishes
the archives and `SHA256SUMS` to GitHub. It does not publish to npm.

Install the fork via the GitHub backend in `sjawhar/dotfiles`. `codegraph upgrade`
refuses self-updates; install a new release by changing that pin.

## Parser trace

Set `CODEGRAPH_TRACE_PARSE` to the absolute path of a file outside the
checkout before indexing. A trace file the checkout can read would itself be
indexed, so CodeGraph checks the file again at the start of each run and
writes to it only if it is a regular file with one name, outside the checkout,
that no link in the checkout reaches. Otherwise it writes nothing to the file
and does not index it: this refuses a name in the checkout, a link to the
checkout or into it, a hard link, a link to a file that does not exist, and a
named pipe or other file that is not a regular file. A trace file that does
not exist yet is created by the first line, so a run that parses nothing
creates none. Each parser entry appends one checkout-relative path, followed
by a newline. This includes files parsed only by a framework, such as route
and Spring configuration files, but not files that CodeGraph tracks without
parsing, or files whose parser is not available, such as a grammar that
failed to load. Percent signs and line breaks in a path are percent-encoded.
Clear the file before a new measurement if you only want that run's entries.
If CodeGraph refuses the trace file or a write to it fails, it reports the
incomplete trace on standard error, starting with
`CODEGRAPH_TRACE_PARSE is incomplete:`, and continues indexing. Do not use
that trace to count parses.
