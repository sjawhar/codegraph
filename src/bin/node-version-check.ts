/**
 * Node.js version compatibility check.
 *
 * Node 25.x has a V8 turboshaft WASM JIT Zone allocator bug that
 * reliably crashes CodeGraph with `Fatal process out of memory: Zone`
 * during tree-sitter grammar compilation. This module owns the
 * user-facing banner shown before exit. Kept side-effect-free so it's
 * safe to import from tests without triggering CLI bootstrap.
 */

/**
 * Build the bordered banner shown when CodeGraph detects an
 * unsupported Node.js major version (currently 25+). Pinned via unit
 * test so the recovery commands and override instructions can't be
 * silently stripped by future edits.
 *
 * Uses ASCII glyphs to stay readable on Windows OEM-codepage consoles
 * (see ../ui/glyphs.ts for the rationale).
 */
export function buildNode25BlockBanner(nodeVersion: string): string {
  const sep = '-'.repeat(72);
  return [
    sep,
    `[CodeGraph] Unsupported Node.js version: ${nodeVersion}`,
    sep,
    'Node.js 25.x has a V8 WASM JIT (turboshaft) Zone allocator bug that',
    'crashes with `Fatal process out of memory: Zone` when CodeGraph',
    'compiles tree-sitter grammars. CodeGraph WILL crash on this Node',
    'version mid-indexing. See https://github.com/colbymchenry/codegraph/issues/81',
    '',
    'Fix: install Node.js 22 LTS:',
    '  nvm install 22 && nvm use 22                          # nvm',
    '  brew install node@22 && brew link --overwrite --force node@22  # Homebrew',
    '',
    'To override (NOT recommended - you will likely OOM):',
    '  CODEGRAPH_ALLOW_UNSAFE_NODE=1 codegraph ...',
    sep,
  ].join('\n');
}

/**
 * The Node.js releases CodeGraph runs on: for each major line, the first
 * release whose built-in `node:sqlite` has everything CodeGraph uses. package.json
 * `engines` (and `devEngines`) state the same releases. `engines` alone only
 * *warns* on install (unless the user set `engine-strict`), so the CLI bootstrap
 * also refuses every other release.
 *
 * A runtime check ran a shared `base build`, `init`, an edit and two keyed
 * `sync`s through the CLI on each release (INFRA-6812; the table and its Jobs
 * are in __tests__/node-version-check.test.ts). Below 22.13 and on 23.0-23.3,
 * `node:sqlite` needs a flag; 22.13-22.14 and 23.4-23.10 lack parts of
 * `DatabaseSync` the index writer calls (`isOpen`, and on 23.4 `function`), so a
 * base build fails; 22.15 and every 23.x are built without FTS5, so search falls
 * back to LIKE and an index built there lacks the full-text search the others
 * build. Node 25 is refused for the WASM crash above.
 */
export const SUPPORTED_NODE_RELEASES: ReadonlyArray<{ readonly major: number; readonly minor: number }> = [
  { major: 22, minor: 16 },
  { major: 24, minor: 0 },
];

/** The supported releases in words: "Node.js 22.16 or a later 22.x, or Node.js 24". */
export function supportedNodeReleases(): string {
  return SUPPORTED_NODE_RELEASES.map(({ major, minor }) =>
    minor === 0 ? `Node.js ${major}` : `Node.js ${major}.${minor} or a later ${major}.x`
  ).join(', or ');
}

/**
 * Build the bordered banner shown when CodeGraph detects a Node.js release
 * outside {@link SUPPORTED_NODE_RELEASES} (other than 25.x, which has its own).
 * Pinned via unit test so the recovery commands and the override env var can't
 * be silently stripped by future edits.
 *
 * Uses ASCII glyphs to stay readable on Windows OEM-codepage consoles
 * (see ../ui/glyphs.ts for the rationale).
 */
export function buildNodeTooOldBanner(nodeVersion: string): string {
  const sep = '-'.repeat(72);
  return [
    sep,
    `[CodeGraph] Unsupported Node.js version: ${nodeVersion}`,
    sep,
    `CodeGraph runs on ${supportedNodeReleases()}.`,
    'Other releases lack parts of the built-in SQLite (node:sqlite) that',
    'CodeGraph uses, and are not tested or supported.',
    '',
    'Fix: install Node.js 22 LTS:',
    '  nvm install 22 && nvm use 22                          # nvm',
    '  brew install node@22 && brew link --overwrite --force node@22  # Homebrew',
    '',
    'To override (NOT recommended - unsupported):',
    '  CODEGRAPH_ALLOW_UNSAFE_NODE=1 codegraph ...',
    sep,
  ].join('\n');
}

/**
 * The banner the CLI shows before it refuses to start on Node.js `version`
 * (`process.versions.node`, such as `22.16.0`), or undefined where it runs:
 * the Node 25 banner on 25.x and later, the too-old banner on any other release
 * outside {@link SUPPORTED_NODE_RELEASES}. The CLI bootstrap exits after it
 * unless `CODEGRAPH_ALLOW_UNSAFE_NODE` is set.
 */
export function unsupportedNodeBanner(version: string): string | undefined {
  const [major = NaN, minor = NaN] = version.split('.').map((part) => parseInt(part, 10));
  if (major >= 25) return buildNode25BlockBanner(version);
  const line = SUPPORTED_NODE_RELEASES.find((release) => release.major === major);
  if (!line || !(minor >= line.minor)) return buildNodeTooOldBanner(version);
  return undefined;
}
