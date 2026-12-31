import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { ExtractionOrchestrator } from '../src/extraction';
import { resetKernelForTests } from '../src/extraction/kernel';
import { KERNEL_ABI_VERSION } from '../src/extraction/kernel/layout';
import { extractionParseOptions } from '../src/extraction/parse-budget';
import {
  loadDeprioritizePatterns, loadExcludePatterns, loadIncludeIgnoredPatterns, loadIncludePatterns, loadWebRoot,
} from '../src/project-config';
import {
  EXTRACTION_PARSE_INPUTS, extractionContextDigest, type ExtractionParseInput,
} from '../src/shared/extraction-context';
import { EDGE_KINDS, NODE_KINDS, type Language } from '../src/types';

// Every configuration that extraction reads, from the engine code (src/extraction/, src/project-config.ts and
// what they call). A listed parse input must move the digest; anything else must leave it alone, so that a
// digest reading an unlisted configuration fails here.
const ENV_KEYS = [
  'CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS', 'CODEGRAPH_KERNEL_PATH', 'CODEGRAPH_PARSE_TIMEOUT_MS', 'CODEGRAPH_VALUE_REFS',
  'CODEGRAPH_PARSE_WORKERS', 'CODEGRAPH_NO_STORE_WORKER', 'CODEGRAPH_TRACE_PARSE', 'CODEGRAPH_KERNEL_DEBUG',
  'CODEGRAPH_KERNEL_CFNPTR', 'CODEGRAPH_SYNTH_TIMINGS',
] as const;
const ROUTED = ['typescript', 'python', 'javascript', 'go'];
const scratch: string[] = [];
let savedEnv: Record<string, string | undefined>;
let tmp: string;
let kernelA: string;
let kernelB: string;

function fakeKernel(name: string, kernelVersion: string): string {
  const file = path.join(tmp, `${name}.cjs`);
  const info = { abiVersion: KERNEL_ABI_VERSION, kernelVersion, nodeKinds: [...NODE_KINDS], edgeKinds: [...EDGE_KINDS], languages: ROUTED };
  fs.writeFileSync(file, `module.exports = { extractFile() { throw new Error('fake kernel'); }, contractInfo() { return ${JSON.stringify(info)}; } };\n`);
  return file;
}

const baseConfig = {
  extensions: { '.srcfixture': 'javascript', abc: 'python' },
  include: ['vendor/first-party/**'],
  exclude: ['/x.ts'],
  includeIgnored: ['ignored/repo/'],
  deprioritize: ['examples/'],
  webRoot: 'public',
};

/** A fresh project root, so no mtime-keyed configuration cache can answer for an earlier one. */
function project(change?: (root: string) => void): string {
  const root = fs.mkdtempSync(path.join(tmp, 'root-'));
  fs.writeFileSync(path.join(root, 'codegraph.json'), JSON.stringify(baseConfig));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0' }));
  fs.mkdirSync(path.join(root, 'app'));
  fs.writeFileSync(path.join(root, 'app', 'page.tsx'), 'export default function Page() { return null; }\n');
  fs.mkdirSync(path.join(root, 'templates'));
  fs.writeFileSync(path.join(root, 'templates', 'index.json'), '{"sections":{}}\n');
  change?.(root);
  return root;
}

function rewriteConfig(root: string, patch: Record<string, unknown>): void {
  fs.writeFileSync(path.join(root, 'codegraph.json'), JSON.stringify({ ...baseConfig, ...patch }));
}

/** The per-file extraction signature a base stores for each file and compares before parsing it again. */
function fileSignature(root: string, file: string, language: Language): string {
  const db = DatabaseConnection.initialize(path.join(fs.mkdtempSync(path.join(tmp, 'db-')), 'codegraph.db'));
  try {
    return new ExtractionOrchestrator(root, new QueryBuilder(db.getDb())).extractionSignature(file, language);
  } finally { db.close(); }
}

function setEnv(values: Record<string, string>): void {
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, { CODEGRAPH_KERNEL_PATH: kernelA }, values);
  resetKernelForTests();
}

interface Reading { digest: string; legacy: string; values: Map<string, string> }

function read(root: string, env: Record<string, string> = {}): Reading {
  setEnv(env);
  return {
    digest: extractionContextDigest(root),
    legacy: extractionContextDigest(root, 'legacy'),
    values: new Map(EXTRACTION_PARSE_INPUTS.map(input => [input.name, JSON.stringify(input.read(root)) ?? 'undefined'])),
  };
}

interface Change {
  name: string;
  root?: (root: string) => void;
  env?: Record<string, string>;
  /** What the change does to a reader outside the digest: the control that the change took effect. */
  effect?: (root: string) => unknown;
}

const changes: Change[] = [
  { name: 'codegraph.json extensions', root: root => rewriteConfig(root, { extensions: { '.srcfixture': 'typescript', abc: 'python' } }) },
  { name: 'CODEGRAPH_KERNEL_PATH', env: { CODEGRAPH_KERNEL_PATH: 'kernel-b' } },
  { name: 'CODEGRAPH_KERNEL_LANGS', env: { CODEGRAPH_KERNEL_LANGS: 'python' } },
  { name: 'CODEGRAPH_KERNEL', env: { CODEGRAPH_KERNEL: '0' } },
  { name: 'CODEGRAPH_PARSE_TIMEOUT_MS', env: { CODEGRAPH_PARSE_TIMEOUT_MS: '12000' } },
  { name: 'CODEGRAPH_VALUE_REFS', env: { CODEGRAPH_VALUE_REFS: '0' } },
  // Scope and resolution configuration in codegraph.json.
  { name: 'codegraph.json include', root: root => rewriteConfig(root, { include: ['vendor/other/**'] }), effect: loadIncludePatterns },
  { name: 'codegraph.json exclude', root: root => rewriteConfig(root, { exclude: ['/y.ts'] }), effect: loadExcludePatterns },
  { name: 'codegraph.json includeIgnored', root: root => rewriteConfig(root, { includeIgnored: ['other/repo/'] }), effect: loadIncludeIgnoredPatterns },
  { name: 'codegraph.json deprioritize', root: root => rewriteConfig(root, { deprioritize: ['samples/'] }), effect: loadDeprioritizePatterns },
  { name: 'codegraph.json webRoot', root: root => rewriteConfig(root, { webRoot: 'www' }), effect: loadWebRoot },
  // Inputs a base compares one file at a time before it parses that file again.
  {
    name: 'Shopify theme marker', root: root => {
      fs.mkdirSync(path.join(root, 'layout'));
      fs.writeFileSync(path.join(root, 'layout', 'theme.liquid'), '{{ content_for_layout }}\n');
    },
    effect: root => fileSignature(root, 'templates/index.json', 'json'),
  },
  {
    name: 'framework configuration', root: root => fs.writeFileSync(path.join(root, 'next.config.ts'), 'export default {};\n'),
    effect: root => fileSignature(root, 'app/page.tsx', 'tsx'),
  },
  // Operational settings: worker counts, tracing, timing and the resolver's own switch.
  { name: 'CODEGRAPH_PARSE_WORKERS', env: { CODEGRAPH_PARSE_WORKERS: '1' } },
  { name: 'CODEGRAPH_NO_STORE_WORKER', env: { CODEGRAPH_NO_STORE_WORKER: '1' } },
  { name: 'CODEGRAPH_TRACE_PARSE', env: { CODEGRAPH_TRACE_PARSE: 'parse.log' } },
  { name: 'CODEGRAPH_KERNEL_DEBUG', env: { CODEGRAPH_KERNEL_DEBUG: '1' } },
  { name: 'CODEGRAPH_KERNEL_CFNPTR', env: { CODEGRAPH_KERNEL_CFNPTR: '0' } },
  { name: 'CODEGRAPH_SYNTH_TIMINGS', env: { CODEGRAPH_SYNTH_TIMINGS: '1' } },
];

interface Outcome { change: Change; base: Reading; changed: Reading; inputs: string[]; effect?: [unknown, unknown] }

function measure(change: Change): Outcome {
  const baseRoot = project();
  const changedRoot = project(change.root);
  const env = Object.fromEntries(Object.entries(change.env ?? {}).map(([key, value]) =>
    [key, value === 'kernel-b' ? kernelB : value === 'parse.log' ? path.join(tmp, value) : value]));
  const base = read(baseRoot);
  const changed = read(changedRoot, env);
  setEnv({});
  const effect = change.effect && [change.effect(baseRoot), change.effect(changedRoot)] as [unknown, unknown];
  const inputs = EXTRACTION_PARSE_INPUTS.map(input => input.name).filter(name => base.values.get(name) !== changed.values.get(name));
  return { change, base, changed, inputs, effect };
}

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-parse-inputs-')));
  scratch.push(tmp);
  kernelA = fakeKernel('kernel-a', 'fake-1.0.0');
  kernelB = fakeKernel('kernel-b', 'fake-2.0.0');
  setEnv({});
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  resetKernelForTests();
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('parse inputs of the extraction context digest', () => {
  test('each listed input is reached by a configuration change that moves the digest', () => {
    const outcomes = changes.map(measure);
    for (const input of EXTRACTION_PARSE_INPUTS) {
      const reaching = outcomes.filter(outcome => outcome.inputs.includes(input.name));
      expect(reaching.map(outcome => outcome.change.name), `no configuration change reaches ${input.name}`).not.toEqual([]);
      for (const outcome of reaching) {
        expect(outcome.changed.digest, `${outcome.change.name} moves ${input.name} but not the digest`).not.toBe(outcome.base.digest);
      }
    }
  });

  test.each(changes.map(change => [change.name, change] as const))('the digest moves only with a listed input (%s)', (_name, change) => {
    const outcome = measure(change);
    if (outcome.effect) expect(outcome.effect[1], 'the change must take effect').not.toEqual(outcome.effect[0]);
    expect(outcome.changed.digest !== outcome.base.digest, `inputs moved: ${outcome.inputs.join(', ') || 'none'}`)
      .toBe(outcome.inputs.length > 0);
    const legacyInputs = outcome.inputs.filter(name => EXTRACTION_PARSE_INPUTS.find(input => input.name === name)!.legacy);
    expect(outcome.changed.legacy !== outcome.base.legacy, `legacy inputs moved: ${legacyInputs.join(', ') || 'none'}`)
      .toBe(legacyInputs.length > 0);
  });

  test('every parser option is a listed input', () => {
    const options = Object.keys(extractionParseOptions()).map(key => `options.${key}`).sort();
    const listed = EXTRACTION_PARSE_INPUTS.map(input => input.name).filter(name => name.startsWith('options.')).sort();
    expect(listed).toEqual(options);
  });

  test('the digest is computed from the listed inputs', () => {
    const root = project();
    const inputs = EXTRACTION_PARSE_INPUTS as ExtractionParseInput[];
    const before = { digest: extractionContextDigest(root), legacy: extractionContextDigest(root, 'legacy') };
    const probe: ExtractionParseInput = { name: 'probe', legacy: true, read: () => 'probe' };
    inputs.push(probe);
    try {
      expect(extractionContextDigest(root)).not.toBe(before.digest);
      expect(extractionContextDigest(root, 'legacy')).not.toBe(before.legacy);
    } finally { inputs.splice(inputs.indexOf(probe), 1); }
    for (const [index, input] of [...inputs].entries()) {
      inputs.splice(index, 1);
      try {
        expect(extractionContextDigest(root), `the digest without ${input.name}`).not.toBe(before.digest);
      } finally { inputs.splice(index, 0, input); }
    }
    expect(extractionContextDigest(root)).toBe(before.digest);
  });

  // Digests of these fixtures at 7d871954 (before the list): an unchanged input set keeps its digest, so a base
  // built before the list does not refuse its first update with `extraction_context`.
  test.each([
    ['kernel off, no codegraph.json', { CODEGRAPH_KERNEL: '0' }, false,
      '581392b35c50754ea90fe0d514545a2b29bc439c24e595adddc446020656146b', '183eaace95fee94314e0382b0dcaddb39fc4d9446936c6af91db7cce578d6e3f'],
    ['kernel off', { CODEGRAPH_KERNEL: '0' }, true,
      '9952260c366fbf4995c6016a264ebc3e29e4f64da0779eea67cdb8d6e2d4a2cf', 'fc025adb4e9e56bfb4d5e99958abcc6f274436dbe9fae98a8624a5e6927d04ef'],
    ['kernel on', {}, true,
      '90522dc81cb26cd88daf82a8d9fea945bb7285945bc68583bea74af5bb3eb2d9', '03670bfa6f1c48ad0822f9781ea96985fae438651a7a2f742b47d769a8ea04ca'],
    ['kernel on, routed languages and parser options set', {
      CODEGRAPH_KERNEL_LANGS: 'python,go', CODEGRAPH_PARSE_TIMEOUT_MS: '12000', CODEGRAPH_VALUE_REFS: '0',
    }, true, '5ea1d8f04d53524acfc6125045ce7a5fea4a10849a98eebdebd0e7e8dbc2b3aa', '643d707624d3afb6baa94af0c4294e46c2966b1f0323f604607b4da12b88e78d'],
  ] as const)('keeps the digest of an unchanged input set (%s)', (_name, env, config, current, legacy) => {
    const root = config ? project() : fs.mkdtempSync(path.join(tmp, 'plain-'));
    setEnv(env);
    expect(extractionContextDigest(root)).toBe(current);
    expect(extractionContextDigest(root, 'legacy')).toBe(legacy);
  });
});
