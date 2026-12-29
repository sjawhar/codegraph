import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getCodeGraphDir } from '../directory';

export const RECORD_SHARED_INPUTS = 'CODEGRAPH_RECORD_SHARED_INPUTS';
const SNAPSHOT_PATHS = 'sealed-input-paths.json';
const OBSERVATIONS = 'resolution-inputs.jsonl';

const SELECTORS = {
  exists: [''],
  text: ['utf8', 'latin1', 'disk'],
  contains: null,
  directories: [''],
  package: null,
  aliases: ['', 'nearest'],
  'cpp-includes': [''],
  'csharp-project-files': [''],
  'vbnet-project-files': ['presence', 'settings'],
  'php-include': null,
  'go-module': [''],
  workspace: [''],
} as const;
type ProbeKind = keyof typeof SELECTORS;
type Detail<K extends ProbeKind> = (typeof SELECTORS)[K] extends readonly (infer Mode)[] ? Mode : string;
type Answer = string | (() => string);
export type InputWitness = {
  [K in ProbeKind]: { kind: K; input: string; detail: Detail<K>; answer: string };
}[ProbeKind];
export type InputRecorder = (...args: {
  [K in ProbeKind]: [kind: K, input: string, detail: Detail<K>, answer: Answer];
}[ProbeKind]) => void;
export type AliasMode = Detail<'aliases'>;

export function digestText(text: string | null): string {
  return text === null ? 'absent' : createHash('sha256').update(text).digest('hex');
}

export function csharpProjectFileFingerprint(files: Array<[name: string, text: string]>): string {
  return JSON.stringify(files.map(([name, text]) => [name, digestText(text)]));
}

export function prepareInputRecording(directory: string, paths: string[]): void {
  fs.writeFileSync(path.join(directory, SNAPSHOT_PATHS), JSON.stringify(paths), { flag: 'wx', mode: 0o600 });
  fs.writeFileSync(path.join(directory, OBSERVATIONS), '', { flag: 'wx', mode: 0o600 });
}

export function openInputRecorder(root: string): InputRecorder | undefined {
  if (process.env[RECORD_SHARED_INPUTS] !== '1') return undefined;
  const directory = getCodeGraphDir(root);
  if (!path.basename(directory).startsWith('.codegraph-build-')) throw new Error('Resolver input recording requires a private base build');
  const sealed = new Set<string>(JSON.parse(fs.readFileSync(path.join(directory, SNAPSHOT_PATHS), 'utf8')));
  const log = path.join(directory, OBSERVATIONS);
  const seen = new Map<string, string>();
  return (kind, input, detail, answer) => {
    if ((kind === 'exists' || kind === 'text' || kind === 'contains') &&
      sealed.has(path.relative(root, kind === 'exists' ? path.resolve(root, input) : path.join(root, input)))) return;
    const key = JSON.stringify([kind, input, detail]);
    const result = typeof answer === 'function' ? answer() : answer;
    if (seen.get(key) === result) return;
    seen.set(key, result);
    // Workers inherit the recording mode. Each observation is one append to
    // a file that only this build owns, not an overlay or a published base.
    const fd = fs.openSync(log, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW);
    try { fs.writeFileSync(fd, JSON.stringify({ kind, input, detail, answer: result }) + '\n'); }
    finally { fs.closeSync(fd); }
  };
}

export function isInputWitness(value: unknown): value is InputWitness {
  if (value === null || typeof value !== 'object' ||
    !('kind' in value) || !isProbeKind(value.kind) ||
    !('input' in value) || typeof value.input !== 'string' ||
    !('detail' in value) || typeof value.detail !== 'string' ||
    !('answer' in value) || typeof value.answer !== 'string') return false;
  const allowed: readonly string[] | null = SELECTORS[value.kind];
  return allowed === null || allowed.includes(value.detail);
}

function isProbeKind(value: unknown): value is ProbeKind {
  return typeof value === 'string' && Object.hasOwn(SELECTORS, value);
}

export function readInputRecording(directory: string): InputWitness[] {
  const inputs = new Map<string, InputWitness>();
  const text = fs.readFileSync(path.join(directory, OBSERVATIONS), 'utf8');
  for (const line of text.split('\n')) {
    if (!line) continue;
    const record: unknown = JSON.parse(line);
    if (!isInputWitness(record)) throw new Error('Malformed resolver input observation');
    const key = JSON.stringify([record.kind, record.input, record.detail]);
    const previous = inputs.get(key);
    if (previous && previous.answer !== record.answer) {
      throw new Error(`Resolver input changed during the base build: ${record.input}`);
    }
    inputs.set(key, record);
  }
  return [...inputs.keys()].sort().map((key) => inputs.get(key)!);
}
