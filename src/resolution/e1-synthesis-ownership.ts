import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { QueryBuilder } from '../db/queries';
import { SYNTHESIZED_EDGE, type SynthesisStage } from '../db/synthesis-stage';
import type { Node, NodeKind } from '../types';
import type { MaybeYield } from './cooperative-yield';

export const GO_OWNERSHIP_TYPE_KINDS: ReadonlySet<NodeKind> = new Set(['struct', 'class', 'interface', 'enum', 'type_alias']);

export function goOwnershipDirectory(file: string): string {
  return file.slice(0, Math.max(0, file.replace(/\\/g, '/').lastIndexOf('/')));
}

function goOwnershipReceiver(node: Node): string | undefined {
  if (node.language !== 'go') return undefined;
  if (GO_OWNERSHIP_TYPE_KINDS.has(node.kind)) return node.name;
  if (node.kind !== 'method') return undefined;
  const boundary = node.qualifiedName.lastIndexOf('::');
  return boundary > 0 ? node.qualifiedName.slice(0, boundary) : undefined;
}

export interface E1GoOwnershipReplay {
  readonly queries: QueryBuilder;
  readonly methods: readonly Node[];
  readonly selectedChannels: number;
  readonly methodsEvaluated: number;
  readonly retainedEdges: number;
}

/**
 * Seed prior ownership in stock's private stage. The old and new changed rows
 * must cover every mutation of an ownership member or its static type parent.
 * Prepare after persistence of the edited files/references. The prior
 * ownership can come from surviving main.edges rows or a read-only base
 * database. Run stock synthesis with this result, publish, then run the
 * remaining downstream consumers.
 */
export async function prepareE1GoOwnershipReplay(
  stage: SynthesisStage,
  changedNodes: Iterable<Node>,
  onYield: MaybeYield,
  options: { omitAffectedChannels?: boolean; priorDatabasePath?: string } = {},
): Promise<E1GoOwnershipReplay> {
  const selected = new Map<string, Set<string>>();
  for (const node of changedNodes) {
    const receiver = goOwnershipReceiver(node);
    if (receiver === undefined) continue;
    let directories = selected.get(receiver);
    if (!directories) selected.set(receiver, directories = new Set());
    directories.add(goOwnershipDirectory(node.filePath));
  }
  let selectedChannels = 0;
  for (const directories of selected.values()) selectedChannels += directories.size;

  const { db, queries } = stage;
  db.exec('CREATE TEMP TABLE e1_go_ownership_selected (id TEXT PRIMARY KEY) WITHOUT ROWID');
  const insert = db.prepare('INSERT OR IGNORE INTO temp.e1_go_ownership_selected VALUES (?)');
  const candidates = db.prepare(`SELECT id FROM main.nodes INDEXED BY idx_nodes_qualified_name
    WHERE qualified_name >= ? AND qualified_name < ? AND language = 'go' AND kind = 'method'`);
  if (!options.omitAffectedChannels) {
    let scanned = 0;
    for (const [receiver, directories] of selected) {
      await onYield();
      // Range bounds cover the literal `Receiver::` prefix. A final receiver
      // and directory check keeps namesakes and nested qualifiers separate.
      for (const { id } of candidates.iterate(`${receiver}::`, `${receiver}:;`)) {
        if ((++scanned & 63) === 0) await onYield();
        const method = queries.getNodeById(id);
        if (method && goOwnershipReceiver(method) === receiver && directories.has(goOwnershipDirectory(method.filePath))) {
          insert.run(id);
        }
      }
    }
  }

  const methods: Node[] = [];
  // This is the order observe/recompute would get from the full stock method scan.
  for (const { id } of db.prepare(`SELECT n.id FROM temp.e1_go_ownership_selected s
    CROSS JOIN main.nodes n ON n.id = s.id ORDER BY n.file_path, n.start_line, n.id`).iterate()) {
    const method = queries.getNodeById(id);
    if (!method) throw new Error('E1 selected Go method disappeared during ownership replay');
    methods.push(method);
    if ((methods.length & 63) === 0) await onYield();
  }

  // Keep only prior rows whose endpoints survived and whose receiver channel
  // was not selected. A selected method with no new owner gets no row. Reusing
  // stock's stage hides the withdrawn rows from every downstream reader, even
  // when the old owner and method are both still in main.nodes.
  const priorSchema = options.priorDatabasePath === undefined ? 'main' : 'e1_ownership_prior';
  if (options.priorDatabasePath !== undefined) {
    if (!isAbsolute(options.priorDatabasePath)) throw new Error('E1 ownership prior path must be absolute');
    const prior = pathToFileURL(options.priorDatabasePath);
    prior.searchParams.set('mode', 'ro');
    db.prepare('ATTACH DATABASE ? AS e1_ownership_prior').run(prior.href);
  }
  try {
    await onYield();
    db.prepare(`INSERT OR IGNORE INTO edges (source, target, kind, metadata, line, col, provenance)
      SELECT e.source, e.target, e.kind, e.metadata, e.line, e.col, e.provenance
      FROM ${priorSchema}.edges e INDEXED BY idx_edges_synthesis_site
      CROSS JOIN main.nodes method ON method.id = e.target
      CROSS JOIN main.nodes owner ON owner.id = e.source
      WHERE (${SYNTHESIZED_EDGE.replaceAll('metadata', 'e.metadata')})
        AND CASE WHEN json_valid(e.metadata) THEN json_extract(e.metadata, '$.synthesizedBy') END = 'go-method-contains'
        AND method.language = 'go' AND method.kind = 'method' AND owner.language = 'go'
        AND NOT EXISTS (SELECT 1 FROM temp.e1_go_ownership_selected s WHERE s.id = e.target)
      ORDER BY method.file_path, method.start_line, method.id`).run();
  } finally {
    if (priorSchema === 'e1_ownership_prior') db.exec('DETACH DATABASE e1_ownership_prior');
  }
  // INSERT through an INSTEAD OF trigger reports zero direct changes.
  const { n: retainedEdges } = db.prepare('SELECT count(*) AS n FROM temp.synthesis_edges').get() as { n: number };
  return { queries, methods, selectedChannels, methodsEvaluated: methods.length, retainedEdges };
}
