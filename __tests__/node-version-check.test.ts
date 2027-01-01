/**
 * Pin the Node-25 block banner content. The banner replaced a soft
 * `console.warn` because the warning was scrolling off-screen before
 * the OOM crash 30 seconds later, generating duplicate bug reports
 * (#54, #81, #140). The recipe and override env var below are
 * load-bearing — if any of them get edited away, this test catches it.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it, expect } from 'vitest';
import { buildNode25BlockBanner, buildNodeTooOldBanner, unsupportedNodeBanner } from '../src/bin/node-version-check';

describe('buildNode25BlockBanner', () => {
  it('embeds the reported Node version in the header', () => {
    expect(buildNode25BlockBanner('25.9.0')).toContain(
      'Unsupported Node.js version: 25.9.0'
    );
  });

  it('names the V8 turboshaft WASM root cause and the OOM symptom', () => {
    const banner = buildNode25BlockBanner('25.7.0');
    expect(banner).toContain('V8 WASM JIT');
    expect(banner).toContain('turboshaft');
    expect(banner).toContain('Fatal process out of memory: Zone');
  });

  it('points users to Node 22 LTS via nvm and Homebrew', () => {
    const banner = buildNode25BlockBanner('25.7.0');
    expect(banner).toContain('Node.js 22 LTS');
    expect(banner).toContain('nvm install 22');
    expect(banner).toContain('brew install node@22');
  });

  it('documents the CODEGRAPH_ALLOW_UNSAFE_NODE override', () => {
    const banner = buildNode25BlockBanner('25.7.0');
    expect(banner).toContain('CODEGRAPH_ALLOW_UNSAFE_NODE=1');
  });

  it('links to issue #81 for the root-cause writeup', () => {
    expect(buildNode25BlockBanner('25.7.0')).toContain(
      'github.com/colbymchenry/codegraph/issues/81'
    );
  });
});

describe('buildNodeTooOldBanner', () => {
  it('embeds the reported Node version in the header', () => {
    expect(buildNodeTooOldBanner('18.20.0')).toContain(
      'Unsupported Node.js version: 18.20.0'
    );
  });

  it('names the first release of each line the CLI runs on', () => {
    // The releases the banner names before its recovery commands: the CLI starts on each
    // and refuses the release before it, so the banner cannot name a floor the gate lacks.
    const banner = buildNodeTooOldBanner('18.0.0');
    const statement = banner.slice(banner.indexOf('\n', banner.indexOf('Unsupported')), banner.indexOf('Fix:'));
    const named = [...statement.matchAll(/Node\.js (\d+)(?:\.(\d+))?/g)].map(([, major, minor]) => [Number(major), Number(minor ?? 0)] as const);
    expect(named.length, statement).toBeGreaterThan(0);
    for (const [major, minor] of named) {
      expect(unsupportedNodeBanner(`${major}.${minor}.0`), `${major}.${minor}.0, named in: ${statement}`).toBeUndefined();
      const before = minor > 0 ? `${major}.${minor - 1}.99` : `${major - 1}.99.99`;
      expect(unsupportedNodeBanner(before), `${before}, before ${major}.${minor}.0 named in: ${statement}`).toBeDefined();
    }
  });

  it('points users to Node 22 LTS via nvm and Homebrew', () => {
    const banner = buildNodeTooOldBanner('16.0.0');
    expect(banner).toContain('Node.js 22 LTS');
    expect(banner).toContain('nvm install 22');
    expect(banner).toContain('brew install node@22');
  });

  it('documents the CODEGRAPH_ALLOW_UNSAFE_NODE override', () => {
    expect(buildNodeTooOldBanner('18.0.0')).toContain('CODEGRAPH_ALLOW_UNSAFE_NODE=1');
  });
});

// Runtime check (INFRA-6812 PR b2, L7Engines): on each official linux-x64 release below, managed Jobs ran
// CodeGraph's shared route through the CLI with no runtime flags, as a user runs it from source: a shared
// `base build`, `init`, an edit and a recorded `sync`, then a second edit and `sync` from the prior overlay.
// Jobs b2l7-engines-rt-b2-1 (UID 5fa3cda9-deee-4d3f-b3da-f00bdf7e11d5) and b2l7-engines-rt-b2-2
// (476a56e9-6d47-4519-8e5c-dd998f34e9ed) at b2 2781fcc4; b2l7-engines-rt-lows-1 (1a7ff8b9-d4f0-4f4b-8fbd-
// 5e636295b93d) and -lows-2 (16bc789d-dd2f-450e-a049-a824c59e54f9) with the WAL predecessor fix 4e71388a.
// `runs` is true where every step passed, both syncs recorded the keyed route, and the runtime's node:sqlite
// has FTS5, so the index it builds has the full-text search every other release's index has.
const MEASURED: ReadonlyArray<readonly [version: string, runs: boolean, finding: string]> = [
  ['20.19.0', false, 'no node:sqlite'],
  ['22.5.1', false, 'node:sqlite needs --experimental-sqlite, which the CLI does not pass'],
  ['22.12.0', false, 'node:sqlite needs --experimental-sqlite, which the CLI does not pass'],
  ['22.13.0', false, 'no DatabaseSync isOpen: base build fails "database is locked"; no FTS5'],
  ['22.14.0', false, 'no DatabaseSync isOpen: base build fails "database is locked"; no FTS5'],
  ['22.15.0', false, 'no FTS5: search falls back to LIKE; no SQLite backup'],
  ['22.16.0', true, 'keyed twice'],
  ['22.24.0', true, 'keyed twice'],
  ['23.3.0', false, 'node:sqlite needs --experimental-sqlite, which the CLI does not pass'],
  ['23.4.0', false, 'no DatabaseSync function or loadExtension: base build fails'],
  ['23.5.0', false, 'no DatabaseSync isOpen: base build fails "database is locked"; no FTS5'],
  ['23.7.0', false, 'no DatabaseSync isOpen: base build fails "database is locked"; no FTS5'],
  ['23.8.0', false, 'no DatabaseSync isOpen: base build fails "database is locked"; no FTS5'],
  ['23.10.0', false, 'no DatabaseSync isOpen: base build fails "database is locked"; no FTS5'],
  ['23.11.0', false, 'no FTS5: search falls back to LIKE'],
  ['23.11.1', false, 'no FTS5: search falls back to LIKE'],
  ['24.0.0', true, 'keyed twice'],
  ['24.24.0', true, 'keyed twice'],
  ['25.9.0', false, 'Node 25 (the WASM Zone crash)'],
];

describe('the Node.js version gate', () => {
  it.each(MEASURED)('Node %s: the CLI starts only where CodeGraph runs (%s: %s)', (version, runs, finding) => {
    const starts = unsupportedNodeBanner(version) === undefined;
    expect(starts, `the CLI ${starts ? 'starts' : 'refuses to start'} on Node ${version}, where the runtime check found: ${finding}`)
      .toBe(runs);
  });

  it('refuses Node 25 with the Node 25 banner', () => {
    expect(unsupportedNodeBanner('25.9.0')).toBe(buildNode25BlockBanner('25.9.0'));
  });

  it('refuses a release below the floor with the too-old banner', () => {
    expect(unsupportedNodeBanner('20.19.0')).toBe(buildNodeTooOldBanner('20.19.0'));
  });
});

/**
 * Whether `version` is in `range`, for the range syntax package.json uses: `||` between sets of
 * space-separated comparators, each `^`, `>=`, `>`, `<=`, `<`, `=` or nothing before a full version.
 * Any other syntax throws, so a range this cannot read fails the test instead of passing it.
 */
function satisfies(version: string, range: string): boolean {
  const parse = (text: string) => {
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(text);
    if (!match) throw new Error(`not a full version: ${text}`);
    return [Number(match[1]), Number(match[2]), Number(match[3])] as const;
  };
  const value = parse(version);
  return range.split('||').some(set => set.trim().split(/\s+/).every(comparator => {
    const match = /^(\^|>=|>|<=|<|=)?(\d+\.\d+\.\d+)$/.exec(comparator);
    if (!match) throw new Error(`comparator this test does not read: ${comparator}`);
    const bound = parse(match[2]!);
    const order = value[0] - bound[0] || value[1] - bound[1] || value[2] - bound[2];
    switch (match[1]) {
      case '^':
        if (bound[0] === 0) throw new Error(`caret on a 0.x version: ${comparator}`);
        return order >= 0 && value[0] === bound[0];
      case '>=': return order >= 0;
      case '>': return order > 0;
      case '<=': return order <= 0;
      case '<': return order < 0;
      default: return order === 0;
    }
  }));
}

describe('package.json', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')) as {
    engines: { node: string }; devEngines: { runtime: { name: string; version: string } };
  };

  it('reads npm ranges as npm does (control of the reader below)', () => {
    expect(satisfies('22.16.0', '^22.16.0')).toBe(true);
    expect(satisfies('22.15.9', '^22.16.0')).toBe(false);
    expect(satisfies('23.0.0', '^22.16.0')).toBe(false);
    expect(satisfies('24.3.1', '^22.16.0 || ^24.0.0')).toBe(true);
    expect(satisfies('20.19.0', '>=20.0.0 <25.0.0')).toBe(true);
    expect(satisfies('25.0.0', '>=20.0.0 <25.0.0')).toBe(false);
    expect(() => satisfies('22.16.0', '22.x')).toThrow(/does not read/);
  });

  it.each(MEASURED)('Node %s: engines admits it only where CodeGraph runs (%s: %s)', (version, runs, finding) => {
    const admitted = satisfies(version, manifest.engines.node);
    expect(admitted, `engines "${manifest.engines.node}" ${admitted ? 'admits' : 'refuses'} Node ${version}, where the runtime check found: ${finding}`)
      .toBe(runs);
  });

  it.each(MEASURED)('Node %s: devEngines admits it only where CodeGraph runs (%s: %s)', (version, runs, finding) => {
    expect(manifest.devEngines.runtime.name).toBe('node');
    const admitted = satisfies(version, manifest.devEngines.runtime.version);
    expect(admitted, `devEngines "${manifest.devEngines.runtime.version}" ${admitted ? 'admits' : 'refuses'} Node ${version}, where the runtime check found: ${finding}`)
      .toBe(runs);
  });
});
