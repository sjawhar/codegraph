import { createHash, type Hash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { Node } from '../types';

const CAPTURE_ENV = 'CODEGRAPH_E1_SYNTHESIS_CAPTURE';
const PASSES = [
  'goMethodContains', 'goImplements', 'ifaceEdges', 'goFuncFieldEdges',
  'ginEdges', 'goGrpcEdges', 'goframeEdges',
] as const;
type Pass = typeof PASSES[number];

type Capture = {
  state: 'observed';
  keys: [string, string][];
  possible: string[];
  reasons: string[];
} | { state: 'gated-out' | 'missing' };

export function synthesisNodeKey(node: Node): string {
  return JSON.stringify([node.language, node.filePath, node.kind, node.qualifiedName]);
}

export function synthesisDeclaration(node: Node): unknown[] {
  return [synthesisNodeKey(node), node.name, node.signature ?? null, node.isStatic === true];
}

export function synthesisDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function partPath(output: string, pass: Pass): string {
  return join(`${output}.parts`, `${pass}.json`);
}

class PassCensus {
  private readonly hashes = new Map<string, Hash>();
  private readonly owners = new Map<string, string>();
  private readonly possible = new Set<string>();
  private readonly reasons = new Set<string>();

  constructor(private readonly output: string, private readonly pass: Pass) {}

  owner(node: Node): string {
    const key = synthesisNodeKey(node);
    const prior = this.owners.get(key);
    if (prior !== undefined && prior !== node.id) this.bound('duplicate-stable-owner');
    else this.owners.set(key, node.id);
    return key;
  }

  possibleDependency(key: string): void {
    this.possible.add(key);
  }

  // Each record is a complete JSON value. Preserve the pass's traversal order
  // within a channel, including repeated inputs that its cap may inspect.
  add(key: string, value: unknown): void {
    let hash = this.hashes.get(key);
    if (!hash) this.hashes.set(key, hash = createHash('sha256'));
    hash.update(JSON.stringify(value));
    hash.update('\n');
  }

  bound(reason: string): void {
    this.reasons.add(reason);
  }

  finish(): void {
    const keys: [string, string][] = [];
    for (const [key, hash] of this.hashes) keys.push([synthesisDigest(key), hash.digest('hex')]);
    const data: Capture = {
      state: 'observed', keys, reasons: [...this.reasons].sort(),
      possible: [...this.possible].map(synthesisDigest),
    };
    // A worker attempt can fall back to the main thread. Its successful retry
    // replaces only this pass's file. The manifest excludes unsuccessful passes.
    writeFileSync(partPath(this.output, this.pass), JSON.stringify(data), { mode: 0o600 });
  }
}

function capturePath(): string | undefined {
  return process.env[CAPTURE_ENV] || undefined;
}

export function synthesisCensus(pass: Pass): PassCensus | undefined {
  const output = capturePath();
  return output ? new PassCensus(output, pass) : undefined;
}

export function startSynthesisCensus(): {
  completed(pass: string): void;
  gatedOut(pass: string): void;
  finish(): void;
} | undefined {
  const output = capturePath();
  if (!output) return undefined;
  if (!isAbsolute(output)) throw new Error('E1 synthesis capture path must be absolute');
  // An existing directory could contain a pass file from a different revision.
  // mkdir without recursive makes such a retry fail before any capture is used.
  mkdirSync(`${output}.parts`, { mode: 0o700 });
  const completed = new Set<string>();
  const gatedOut = new Set<string>();
  return {
    completed: pass => { completed.add(pass); },
    gatedOut: pass => { gatedOut.add(pass); },
    finish() {
      const passes = {} as Record<Pass, Capture>;
      for (const pass of PASSES) {
        if (gatedOut.has(pass)) passes[pass] = { state: 'gated-out' };
        else if (!completed.has(pass)) passes[pass] = { state: 'missing' };
        else {
          try {
            passes[pass] = JSON.parse(readFileSync(partPath(output, pass), 'utf8')) as Capture;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            passes[pass] = { state: 'missing' };
          }
        }
      }
      writeFileSync(output, JSON.stringify({ schema: 1, passes }), { flag: 'wx', mode: 0o600 });
    },
  };
}
