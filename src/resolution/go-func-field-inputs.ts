import { createHash } from 'node:crypto';
import type { QueryBuilder } from '../db/queries';
import type { Node } from '../types';
import type { MaybeYield } from './cooperative-yield';
import type { ResolutionContext } from './types';
import { digestText } from '../shared/witnesses';

const INPUT_KINDS = [
  'files', 'generated', 'struct', 'type_alias', 'source', 'scope', 'imports', 'package',
  'name', 'fileNodes', 'node', 'calls', 'functionValues', 'members', 'instances',
] as const;
export type GoFuncFieldInputKind = typeof INPUT_KINDS[number];
type InputKind = GoFuncFieldInputKind;
type Declarations = 'struct' | 'type_alias';
type Input = [kind: InputKind, key: string, detail: string, digest: string];
export type GoFuncFieldProof = Input[];

const INVENTORY = ['files', 'generated', 'struct', 'type_alias'] as const;
const PROBE_KINDS: ReadonlySet<unknown> = new Set(INPUT_KINDS);
const INVENTORY_KINDS: ReadonlySet<unknown> = new Set(INVENTORY);

export function isGoFuncFieldProof(value: unknown): value is GoFuncFieldProof {
  if (!Array.isArray(value)) return false;
  const keys = new Set<string>();
  for (const input of value) {
    if (!Array.isArray(input) || input.length !== 4) return false;
    const [kind, key, detail, digest] = input;
    if (!PROBE_KINDS.has(kind) || typeof key !== 'string' || typeof detail !== 'string' ||
        typeof digest !== 'string' || !/^[\da-f]{64}$/.test(digest) ||
        (INVENTORY_KINDS.has(kind) ? key !== '' : key === '') ||
        (kind === 'package' ? detail === '' : detail !== '')) return false;
    const address = JSON.stringify([kind, key, detail]);
    if (keys.has(address)) return false;
    keys.add(address);
  }
  return INVENTORY.every(kind => keys.has(JSON.stringify([kind, '', ''])));
}

export function goFuncFieldDigest(value: unknown): string {
  return digestText(JSON.stringify(value));
}

function nodeFields(n: Node) {
  return [n.id, n.kind, n.name, n.qualifiedName, n.filePath, n.language,
    n.startLine, n.endLine, n.startColumn, n.signature];
}

export class GoFuncFieldCapture {
  private readonly contacts = new Map<string, Input>();
  private inconsistent = false;

  record(kind: InputKind, key: string, detail: string, digest: () => string): void {
    const address = JSON.stringify([kind, key, detail]);
    const previous = this.contacts.get(address);
    if (previous) {
      // Graph rows cannot change between the structural writes and the merge.
      // A file read again after eviction can return different text.
      if (kind === 'source' && previous[3] !== digest()) this.inconsistent = true;
      return;
    }
    this.contacts.set(address, [kind, key, detail, digest()]);
  }

  proof(): GoFuncFieldProof | undefined {
    return this.inconsistent ? undefined : [...this.contacts.values()];
  }
}
export interface GoFuncFieldReader {
  record(kind: GoFuncFieldInputKind, key: string, detail: string, digest: () => string, empty?: boolean): void;
}


export interface GoFuncFieldKeyedInputs {
  fileState?(file: string): { indexed: boolean; generated: boolean };
  packageDir?(path: string, file: string): string | null;
}

/** The graph and source answers read by the Go pass at the synthesis barrier. */
export class GoFuncFieldInputs {
  readonly scopeContext: ResolutionContext;

  constructor(private readonly queries: QueryBuilder, private readonly ctx: ResolutionContext,
    private readonly capture?: GoFuncFieldReader,
    private readonly keyed?: GoFuncFieldKeyedInputs) {
    this.scopeContext = capture ? {
      ...ctx,
      getFileLines: (file) => this.scopeLines(file),
      readFile: (file) => this.source(file),
    } : ctx;
  }

  private keep<T>(kind: InputKind, key: string, value: T, fields: () => unknown = () => value, detail = ''): T {
    this.capture?.record(kind, key, detail, () => goFuncFieldDigest(fields()),
      value == null || (Array.isArray(value) && value.length === 0));
    return value;
  }

  files(): string[] {
    return this.keep('files', '', this.ctx.getAllFiles().filter(file => file.endsWith('.go')));
  }

  generated(files: readonly string[]): (file: string) => boolean {
    const predicate = this.queries.generatedPredicateFor(files);
    return this.keep('generated', '', predicate, () => files.filter(predicate));
  }

  fileState(file: string): { indexed: boolean; generated: boolean } {
    if (this.keyed?.fileState) return this.keyed.fileState(file);
    return {
      indexed: file.endsWith('.go') && (this.ctx.isIndexedFile?.(file) ?? this.queries.getFileByPath(file) !== null),
      generated: this.queries.generatedPredicateFor([file])(file),
    };
  }

  *declarations(kind: Declarations): IterableIterator<Node> {
    const rows = this.queries.iterateNodesByKindIn(kind, ['go']);
    if (!this.capture) {
      yield* rows;
      return;
    }
    const digest = createHash('sha256');
    for (const row of rows) {
      digest.update(JSON.stringify(nodeFields(row))).update('\n');
      yield row;
    }
    this.capture.record(kind, '', '', () => digest.digest('hex'));
  }

  source(file: string): string | null {
    return this.keep('source', file, this.ctx.readFile(file));
  }

  private scopeLines(file: string): string[] | null {
    const lines = this.ctx.getFileLines?.(file) ?? this.source(file)?.split(/\r?\n/) ?? null;
    return this.keep('scope', file, lines);
  }

  imports(file: string) {
    const mappings = this.ctx.getImportMappings(file, 'go');
    return this.keep('imports', file, mappings, () => mappings.map(({ localName, source }) => [localName, source]));
  }

  packageDir(path: string, file: string): string | null {
    const dir = this.keyed?.packageDir
      ? this.keyed.packageDir(path, file) : this.ctx.getGoPackageDir?.(path, file) ?? null;
    return this.keep('package', path, dir, undefined, file);
  }

  named(name: string): Node[] {
    const nodes = this.ctx.getNodesByName(name).filter(n => n.language === 'go');
    return this.keep('name', name, nodes, () => nodes.map(nodeFields));
  }

  fileNodes(file: string): Node[] {
    const nodes = this.ctx.getNodesInFile(file);
    return this.keep('fileNodes', file, nodes, () => nodes.map(nodeFields));
  }

  node(id: string): Node | null {
    const node = this.queries.getNodeById(id);
    return this.keep('node', id, node, () => node ? nodeFields(node) : null);
  }

  calls(id: string) {
    const edges = this.queries.getOutgoingEdges(id, ['calls']).filter(e => e.provenance !== 'heuristic');
    return this.keep('calls', id, edges, () => edges.map(e => [e.target, e.line, e.metadata?.refName]));
  }

  functionValues(id: string) {
    const edges = this.queries.getOutgoingEdges(id, ['references']).filter(e => e.metadata?.fnRef === true);
    return this.keep('functionValues', id, edges, () => edges.map(e => [e.target, e.line, e.metadata?.refName]));
  }

  members(id: string) {
    const edges = this.queries.getOutgoingEdges(id, ['contains']);
    return this.keep('members', id, edges, () => edges.map(e => e.target));
  }

  instances(id: string) {
    const edges = this.queries.getIncomingEdges(id, ['instantiates']);
    return this.keep('instances', id, edges, () => edges.map(e => [e.source, e.line, e.column]));
  }

  async firstChanged(proof: GoFuncFieldProof, onYield: MaybeYield,
    count: (kind: InputKind) => void): Promise<InputKind | undefined> {
    // Queries use the live graph view: an activated base row, a raw inverse row,
    // and a local row can each contribute to the same adjacency at this phase.
    let current: Input | undefined;
    let answer: string | undefined;
    const input = new GoFuncFieldInputs(this.queries, this.ctx, {
      record(kind, key, detail, digest) {
        if (current && kind === current[0] && key === current[1] && detail === current[2]) answer = digest();
      },
    });
    let goFiles: string[] | undefined;
    let checked = 0;
    for (const contact of proof) {
      current = contact;
      answer = undefined;
      const [kind, key, detail, digest] = contact;
      count(kind);
      switch (kind) {
        case 'files': goFiles = input.files(); break;
        case 'generated': input.generated(goFiles ?? this.files()); break;
        case 'struct': case 'type_alias':
          for (const _ of input.declarations(kind)) if ((++checked & 255) === 0) await onYield();
          break;
        case 'source': input.source(key); break;
        case 'scope': input.scopeLines(key); break;
        case 'imports': input.imports(key); break;
        case 'package': input.packageDir(key, detail); break;
        case 'name': input.named(key); break;
        case 'fileNodes': input.fileNodes(key); break;
        case 'node': input.node(key); break;
        case 'calls': input.calls(key); break;
        case 'functionValues': input.functionValues(key); break;
        case 'members': input.members(key); break;
        case 'instances': input.instances(key); break;
      }
      if (answer !== digest) return kind;
      if ((++checked & 255) === 0) await onYield();
    }
    return undefined;
  }
}
