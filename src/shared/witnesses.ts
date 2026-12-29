import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getCodeGraphDir } from '../directory';
import { readRegularFileSync, MAX_SOURCE_FILE_SIZE_BYTES } from '../file-limits';

export const RECORD_SHARED_INPUTS = 'CODEGRAPH_RECORD_SHARED_INPUTS';
const SNAPSHOT_PATHS = 'sealed-input-paths.json';
const OBSERVATIONS = 'resolution-inputs.jsonl';

const SELECTORS = {
  exists: [''],
  text: ['utf8', 'latin1', 'disk'],
  contains: null,
  directories: [''],
  'csharp-project-files': [''],
  package: null,
  aliases: ['', 'nearest'],
  'alias-path': ['entry', 'file'],
  bytes: [''],
  'cpp-includes': [''],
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

type ReadKind = 'text' | 'directory' | 'exists';
interface ReadBarrier {
  kind: ReadKind;
  path: string;
  before: string;
  resume: string;
  after: string;
  finish: string;
}

export class ReplayInputChecks {
  private readonly observations = new Map<string, InputWitness>();
  private readonly verifiedSizes = new Map<string, number>();
  private changed: string | undefined;
  private barrier: ReadBarrier | undefined;

  constructor(
    private readonly root: string,
    private readonly verifyBytes: (file: string, bytes: Buffer) => boolean,
  ) {
    const config = process.env.CODEGRAPH_SHARED_READ_BARRIER;
    if (config) {
      const barrier = JSON.parse(config) as ReadBarrier;
      if (!['text', 'directory', 'exists'].includes(barrier.kind) || typeof barrier.path !== 'string' ||
          ![barrier.before, barrier.resume, barrier.after, barrier.finish].every((file) => typeof file === 'string' && path.isAbsolute(file))) {
        throw new Error('Invalid CODEGRAPH_SHARED_READ_BARRIER');
      }
      this.barrier = barrier;
    }
  }

  record: InputRecorder = (kind, input, detail, answer) => {
    if ((kind === 'text' || kind === 'contains') && this.verifiedSizes.has(input)) return;
    const key = JSON.stringify([kind, input, detail]);
    const result = typeof answer === 'function' ? answer() : answer;
    const previous = this.observations.get(key);
    if (previous?.answer === result) return;
    if (previous) this.changed ??= input;
    this.observations.set(key, { kind, input, detail, answer: result } as InputWitness);
  };

  probe<T>(kind: ReadKind, input: string, read: () => T): T {
    const barrier = this.barrier;
    if (!barrier || barrier.kind !== kind || barrier.path !== input) return read();
    this.barrier = undefined;
    const wait = (gate: string) => {
      const until = performance.now() + 30_000;
      const sleep = new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(gate)) {
        if (performance.now() >= until) throw new Error(`Shared input read barrier timed out: ${gate}`);
        Atomics.wait(sleep, 0, 0, 10);
      }
    };
    fs.writeFileSync(barrier.before, '', { flag: 'wx' });
    wait(barrier.resume);
    try {
      return read();
    } finally {
      fs.writeFileSync(barrier.after, '', { flag: 'wx' });
      wait(barrier.finish);
    }
  }

  readText(file: string, mode: 'utf8' | 'latin1' | 'disk'): string | null {
    const absolute = path.join(this.root, file);
    let bytes: Buffer | null = null;
    let skippedVerifiedSize = false;
    try {
      bytes = this.probe('text', file, () => {
        if (mode === 'disk') return readRegularFileSync(absolute);
        const fd = fs.openSync(absolute, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
        try {
          const stats = fs.fstatSync(fd);
          if (!stats.isFile()) return null;
          if (stats.size > MAX_SOURCE_FILE_SIZE_BYTES) {
            // The Go method witness can verify a file beyond the ordinary
            // source limit. A bounded read can skip the same regular file.
            skippedVerifiedSize = this.verifiedSizes.get(file) === stats.size;
            return null;
          }
          return fs.readFileSync(fd);
        } finally {
          fs.closeSync(fd);
        }
      });
    } finally {
      if (bytes === null && !skippedVerifiedSize && this.verifiedSizes.has(file)) this.changed ??= file;
    }
    if (bytes !== null) this.check(file, bytes);
    return bytes?.toString(mode === 'latin1' ? 'latin1' : 'utf8') ?? null;
  }

  check(file: string, bytes: Buffer): void {
    try {
      if (this.verifyBytes(file, bytes)) this.verifiedSizes.set(file, bytes.length);
      else this.record('bytes', file, '', () => createHash('sha256').update(bytes).digest('hex'));
    } catch {
      // Framework and synthesis passes may catch read failures and move on.
      // Remember the violation even if the pass considers the input optional.
      this.changed ??= file;
    }
  }

  hasVerifiedBytes(file: string): boolean {
    return this.verifiedSizes.has(file);
  }

  observed(): InputWitness[] {
    if (this.changed !== undefined) throw new Error(`Resolver input changed during replay: ${this.changed}`);
    return [...this.observations.values()];
  }
}
