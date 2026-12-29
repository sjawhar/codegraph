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

Linux bundles build the scorer and release kernel with a checksum-verified Zig
compiler targeting glibc 2.28. The packager uses GNU `objdump` to check the
glibc versions required by each native library against the bundled Node.
Running the Linux bundle requires the `flock` command for shared and per-checkout indexes.
For a local Linux build with the native kernel, set up the same compiler
before building and packaging it.

```bash
compiler=$(bash scripts/setup-linux-bundle-cc.sh "$(mktemp -d)")
CC="$compiler" CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER="$compiler" \
  scripts/build-kernel.sh --target x86_64-unknown-linux-gnu
CODEGRAPH_LINUX_BUNDLE_CC="$compiler" scripts/build-bundle.sh linux-x64
```

On Linux arm64 use `CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER`,
`aarch64-unknown-linux-gnu`, and `linux-arm64` in those commands.

## Release pipeline

Push a release tag on a commit on the default branch to start the
[Release workflow](.github/workflows/release.yml). The tag must be `v` followed
by the version in `package.json`, which is the version the archive reports.
It builds and unpacks all four archives, then loads the scorer in a worker
thread with the bundled Node and runs a full-text search. GitHub hosts the
archives, their `SHA256SUMS`, and a separate `ENGINE` asset. The fork does not
publish to npm.

`ENGINE` contains the default engine settings and format versions. The workflow
runs `codegraph base engine-id` from the Linux x64 archive and saves the `engine`
object. The command itself returns both `engine` and `hash` for the settings
of the calling process.

Install the fork via the GitHub backend in `sjawhar/dotfiles`. `codegraph upgrade`
refuses self-updates; install a new release by changing that pin.

## Parser trace

Set `CODEGRAPH_TRACE_PARSE` to an absolute file path before indexing. Each
parser entry appends one checkout-relative path, followed by a newline.
This includes files parsed only by a framework, such as route and Spring
configuration files, but not files that CodeGraph tracks without parsing.
Percent signs and line breaks in a path are percent-encoded. Clear the file
before a new measurement if you only want that run's entries.
If a trace write fails, CodeGraph reports the incomplete trace on standard
error and continues indexing. Do not use that trace to count parses.
