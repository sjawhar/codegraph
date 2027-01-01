import type { SqliteDatabase } from '../db/sqlite-adapter';
import { SYNTH_PASSES } from '../resolution/callback-synthesizer';
import { GO_OWNERSHIP_PASS } from '../resolution/go-method-contains-synthesizer';
import type { GoFuncFieldSynthesis } from './go-func-field-replay';
import { readBaseSynthesisEdgeSpan, recordsSealedSynthesisSpan } from './replay-base-schedule';
import { publishDerivedPartitions } from './replay-derived-dependencies';
import { initializeReplayEdgeOrder, REPLAY_EDGE_ORDER_ANCHORS, REPLAY_EDGE_ORDER_WINNERS } from './replay-logical-order';
import { EDGE_PAYLOAD } from './replay-row-fields';
import { openSynthesisEdgeOrder, synthesisAttempt, synthesisEdgePhase, type SynthesisEdgeOrder } from './replay-synthesis-edge-order';
import { publishSynthesisProposalReplacements } from './replay-synthesis-proposals';
import { requireIntact } from './replay-refusals';
import type { Unsealed } from './replay-unsealed-cause';
import { deleteDerivedReadsByPartition, DEPENDENCY_POSTINGS, DERIVED_PARTITION_POSTING_KIND,
  seekDerivedReadsByPartition } from './resolution-dependencies';
import { SYNTHESIS_MEMBERSHIP } from './scoped-synthesis-membership';
import { openSynthesisProposalReceipt, sealSynthesisProposals, synthesisProposalKey, synthesisProposalPartition,
  type SynthesisProposal, type SynthesisProposalReceipt, type SynthesisProposalReplacement } from './synthesis-proposals';

/**
 * Repair plan D2, seal family 1: exact replay with a prior overlay seeds and seals the synthesis
 * receipts the keyed route reads, as the base build does. It captures synthesis through the base
 * build's own path (`synthesizeCallbackEdges` with `sealProposals`, which writes the proposal
 * receipt and the derived reads into this stage), then stores the difference from the base in the
 * overlay format keyed replay writes: proposal partition replacements, derived partition
 * replacements, and an edge-order winner for each synthesized overlay edge.
 */

/** Tables the base build's capture writes; the overlay keeps only their difference from the base. */
const CAPTURE_TABLES = ['synthesis_proposals', 'synthesis_go_structural', 'synthesis_proposal_receipt',
  'synthesis_go_dependencies', 'synthesis_go_dependency_receipt'];
const EXPLAINED = 'initial_synthesis_explained';
const registry = SYNTH_PASSES.map(({ name }) => name);
const STRUCTURAL = ['goMethodContains', 'goImplements'] as const;
// Every pass whose derived reads the synthesis capture writes; a group outside it is another writer's.
const SYNTHESIS_PASSES = new Set<string>([...registry, ...STRUCTURAL, SYNTHESIS_MEMBERSHIP.pass]);

export interface InitialSynthesisSeed {
  /**
   * Call inside the seed's publication transaction, after the exact graph is sealed and before the
   * schedule seal. Returns the tables to seal and the temp table of base synthesized edges the
   * seeded receipts account for.
   */
  publish(): { tables: readonly string[]; explainedBaseEdges: string };
}

export interface InitialSynthesisCapture {
  /** The base build's synthesis capture into this stage (`ReferenceResolver.goFuncFieldSynthesis`). */
  readonly synthesis: GoFuncFieldSynthesis;
  /** After resolution: the seed, or why the captured outputs cannot seed keyed receipts. */
  prepare(): InitialSynthesisSeed | Unsealed;
  /** Drop the capture from an overlay that publishes no keyed receipts. */
  discard(): void;
}

type Group = { pass: string; partition: string; proposals: SynthesisProposal[] };
type PartitionAddress = { prefix: string; boundary: string; pass: string; partition: string };

/** The (boundary, pass, partition) fields that start a derived-partition posting key. */
function partitionAddress(key: string): PartitionAddress | undefined {
  const fields: string[] = [];
  let offset = 0;
  while (fields.length < 3) {
    const separator = key.indexOf(':', offset);
    const units = Number(key.slice(offset, separator));
    if (separator <= offset || !Number.isSafeInteger(units) || units < 0) return undefined;
    const end = separator + 1 + units * 4;
    if (key[end] !== ':') return undefined;
    fields.push(Buffer.from(key.slice(separator + 1, end), 'hex').toString('utf16le'));
    offset = end + 1;
  }
  return { prefix: key.slice(0, offset), boundary: fields[0]!, pass: fields[1]!, partition: fields[2]! };
}

const identity = (row: Record<string, unknown>) => JSON.stringify(EDGE_PAYLOAD.map(field => row[field] ?? null));

export function captureInitialSynthesis(db: SqliteDatabase): InitialSynthesisCapture {
  const discard = () => { for (const table of CAPTURE_TABLES) db.exec(`DROP TABLE IF EXISTS main.${table}`); };
  return {
    synthesis: { sealProposals: (run, betweenBatches) => sealSynthesisProposals(db, run, betweenBatches) },
    discard,
    prepare() {
      // The capture seals this stage's receipt from every pass (sealProposals is set, so a failed pass
      // throws, callback-synthesizer.ts), and it reads the same registry: a miss is an engine defect.
      const current = openSynthesisProposalReceipt(db, registry, 'main');
      if (!current) throw new Error('The exact replay synthesis capture sealed no proposal receipt');
      // The base's receipt is one the keyed route reads, and exact replay does not: an older format or
      // another ICU stamp publishes the exact graph, and the next edit refuses the base as the keyed route does.
      const base = openSynthesisProposalReceipt(db, registry, 'base');
      if (!base || base.scopedEmitter !== current.scopedEmitter || base.scopedTier !== current.scopedTier) {
        return { unsealed: 'incompatible-base-synthesis-receipt' };
      }
      const order = openSynthesisEdgeOrder(db);
      if (!order) return { unsealed: 'incompatible-base-synthesis-receipt' };
      const before = proposalGroups(db, 'base', base);
      if (!before) return { unsealed: 'damaged-base-synthesis-receipt' };
      const after = proposalGroups(db, 'main', current);
      if (!after) throw new Error('The exact replay synthesis capture stored a proposal it cannot read');
      // The schedule seal accounts for hidden base synthesized edges only inside the base's certified span.
      // A base whose schedule records a sealed span that its span row no longer certifies is damaged (F9); a
      // base that records none (an older base, or a base seal that declined the span) certifies no span. Either
      // way record why the overlay is no keyed predecessor instead of refusing the rebuild at the closure check.
      if ((before.size || after.size) && !readBaseSynthesisEdgeSpan(db)) {
        return { unsealed: recordsSealedSynthesisSpan(db) ? 'damaged-base-synthesis-span' : 'unproved-initial-synthesis-span' };
      }
      const replacements: SynthesisProposalReplacement[] = [];
      for (const [address, group] of new Map([...before, ...after])) {
        const next = after.get(address)?.proposals ?? [];
        if (proposalText(before.get(address)?.proposals ?? []) === proposalText(next)) continue;
        // Keyed replay orders Go ownership proposals by their derived pair reads (replay-synthesis-proposals.ts
        // withStructuralOrder); the capture stores none, so a changed partition cannot be replaced here.
        if (group.pass === GO_OWNERSHIP_PASS) return { unsealed: 'unproved-initial-go-ownership-order' };
        replacements.push({ pass: group.pass, partition: group.partition, proposals: next });
      }
      const owners = synthesisOwners(db, after, order);
      if (!owners) return { unsealed: 'unproved-initial-synthesis-owner' };
      const derived = changedDerivedPartitions(db);
      if (!derived) return { unsealed: 'unproved-initial-synthesis-reads' };
      return {
        publish() {
          // A partition equal to the base's is inherited; another writer's partitions (post-extract) stay.
          for (const { boundary, pass, partition } of derived.unchanged) deleteDerivedReadsByPartition(db, boundary, pass, partition);
          publishDerivedPartitions(db, derived.changed.map(address => ({ ...address,
            reads: [...seekDerivedReadsByPartition(db, 'main', address.boundary, address.pass, address.partition)] })));
          publishSynthesisProposalReplacements(db, replacements);
          discard();
          initializeReplayEdgeOrder(db);
          const winner = db.prepare(`INSERT INTO main.${REPLAY_EDGE_ORDER_WINNERS} VALUES (?, 'synthesis', NULL, ?, 0)`);
          // A synthesized edge is one no extraction or resolution attempt of this stage writes.
          for (const edge of db.prepare(`SELECT e.id, ${EDGE_PAYLOAD.map(field => `e.${field}`).join(', ')} FROM main.edges e
            WHERE NOT EXISTS (SELECT 1 FROM main.raw_edges r WHERE ${same('r')})
              AND NOT EXISTS (SELECT 1 FROM main.resolution_edge_attempts a WHERE ${same('a')})`).all()) {
            const position = owners.get(identity(edge));
            if (position !== undefined) winner.run(edge.id, position);
          }
          explainHiddenBaseEdges(db, base, replacements);
          return { tables: [REPLAY_EDGE_ORDER_WINNERS, REPLAY_EDGE_ORDER_ANCHORS], explainedBaseEdges: EXPLAINED };
        },
      };
    },
  };
}

function same(alias: string): string {
  return `e.source = ${alias}.source AND e.target = ${alias}.target AND e.kind = ${alias}.kind
    AND ifnull(e.line, -1) = ifnull(${alias}.line, -1) AND ifnull(e.col, -1) = ifnull(${alias}.col, -1)
    AND e.metadata IS ${alias}.metadata AND e.provenance IS ${alias}.provenance`;
}

/** Every proposal of a receipt, grouped by the (pass, partition) keyed replay replaces; undefined for a stored proposal it cannot read. */
function proposalGroups(db: SqliteDatabase, schema: 'base' | 'main', receipt: SynthesisProposalReceipt) {
  const groups = new Map<string, Group>();
  const endpoint = (field: string) => `coalesce(json_extract(edge, '$.edge.${field}'), json_extract(edge, '$.${field}'))`;
  for (const [table, seek] of [['synthesis_proposals', receipt.seek], ['synthesis_go_structural', receipt.seekGoStructural]] as const) {
    // The seal stores JSON.stringify output; a payload that is not JSON cannot be grouped (json_extract would raise).
    if (db.prepare(`SELECT 1 FROM ${schema}.${table} WHERE NOT json_valid(edge) LIMIT 1`).get()) return undefined;
    const pairs = db.prepare(`SELECT DISTINCT ${endpoint('source')} AS source, ${endpoint('target')} AS target
      FROM ${schema}.${table}`).all() as { source: string; target: string }[];
    for (const { source, target } of pairs) {
      const proposals = seek(source, target);
      if (!proposals) return undefined;
      for (const proposal of proposals) {
        const partition = synthesisProposalPartition(proposal);
        const address = JSON.stringify([proposal.pass, partition]);
        let group = groups.get(address);
        if (!group) groups.set(address, group = { pass: proposal.pass, partition, proposals: [] });
        group.proposals.push(proposal);
      }
    }
  }
  return groups;
}

/** An ordered proposal ranks by its order; an unordered one by its ordinal in the pass. */
function proposalText(proposals: readonly SynthesisProposal[]): string {
  return JSON.stringify(proposals.map(({ edge, order, ordinal }) => JSON.stringify(order ? [edge, order] : [ordinal, edge])).sort());
}

/**
 * The winning position of each synthesized payload, as the base build's receipt gives a base edge (baseOwner).
 * A structural proposal without a stored order takes its position from its target's base node
 * (openSynthesisEdgeOrder): a target the base lacks has none, so the seed cannot order it.
 */
function synthesisOwners(db: SqliteDatabase, groups: ReadonlyMap<string, Group>, order: SynthesisEdgeOrder): Map<string, string> | undefined {
  const owners = new Map<string, string>();
  const baseNode = db.prepare('SELECT file_path, start_line FROM base.nodes WHERE id = ?');
  for (const { pass, proposals } of groups.values()) {
    const phase = pass === STRUCTURAL[0] || pass === STRUCTURAL[1] ? pass : 'registry';
    for (const proposal of proposals) {
      if (synthesisEdgePhase(proposal.edge.metadata === undefined ? null : JSON.stringify(proposal.edge.metadata)) !== phase) continue;
      if (phase !== 'registry') {
        // owner() takes these two fields, and throws without them.
        const target = proposal.order ? undefined : baseNode.get(proposal.edge.target);
        if (typeof (proposal.order?.file ?? target?.file_path) !== 'string' ||
            typeof (proposal.order?.offset ?? target?.start_line) !== 'number') return undefined;
      }
      const key = identity(synthesisAttempt(proposal.edge));
      const { position } = order.owner(phase, proposal);
      const previous = owners.get(key);
      if (previous === undefined || position < previous) owners.set(key, position);
    }
  }
  return owners;
}

type Partitions = { changed: PartitionAddress[]; unchanged: PartitionAddress[] };

/**
 * Synthesis derived partitions whose reads differ from the base's: the overlay replaces exactly these.
 * Before the seed publishes, the capture is the only writer of derived reads in this stage.
 */
function changedDerivedPartitions(db: SqliteDatabase): Partitions | undefined {
  function* groups(schema: 'base' | 'main'): IterableIterator<PartitionAddress & { rows: string[] }> {
    let group: (PartitionAddress & { rows: string[] }) | undefined;
    for (const row of db.prepare(`SELECT key, empty FROM ${schema}.${DEPENDENCY_POSTINGS}
      WHERE kind = ? AND producer = 0 ORDER BY key COLLATE BINARY`).iterate(DERIVED_PARTITION_POSTING_KIND)) {
      const address = partitionAddress(row.key);
      // Its only writer stores five encoded fields: a base posting that is not is damage, this stage's a defect.
      if (!address && schema === 'base') requireIntact(false, 'damaged-derived-dependency-posting');
      if (!address) throw new Error('Unreadable derived partition posting');
      if (group?.prefix !== address.prefix) {
        if (group) yield group;
        group = { ...address, rows: [] };
      }
      group.rows.push(`${row.key.slice(address.prefix.length)}\0${row.empty}`);
    }
    if (group) yield group;
  }
  const changed: PartitionAddress[] = [];
  const unchanged: PartitionAddress[] = [];
  // Keep the address only: a group's rows are compared once and dropped.
  const address = ({ prefix, boundary, pass, partition }: PartitionAddress) => ({ prefix, boundary, pass, partition });
  const before = groups('base');
  const after = groups('main');
  try {
    let left = before.next();
    let right = after.next();
    while (!left.done || !right.done) {
      if (!right.done && (left.done || right.value.prefix < left.value.prefix)) {
        if (!SYNTHESIS_PASSES.has(right.value.pass)) return undefined;
        changed.push(address(right.value));
        right = after.next();
      } else if (!left.done && (right.done || left.value.prefix < right.value.prefix)) {
        // A base partition no synthesis pass reads any more: the overlay masks it with no reads.
        if (SYNTHESIS_PASSES.has(left.value.pass)) changed.push(address(left.value));
        left = before.next();
      } else if (!left.done && !right.done) {
        if (!SYNTHESIS_PASSES.has(right.value.pass)) return undefined;
        (left.value.rows.join('\n') === right.value.rows.join('\n') ? unchanged : changed).push(address(right.value));
        left = before.next();
        right = after.next();
      }
    }
  } finally {
    // Close both range reads on an early return.
    before.return?.(undefined);
    after.return?.(undefined);
  }
  return { changed, unchanged };
}

/**
 * The base synthesized edges this overlay hides or repeats, each accounted for by the seeded receipts:
 * the overlay holds the same edge with a synthesis winner, or replaces a partition of the pair's base
 * proposals, or proposes the pair anew. The schedule seal closes only over these.
 */
function explainHiddenBaseEdges(db: SqliteDatabase, base: SynthesisProposalReceipt,
  replacements: readonly SynthesisProposalReplacement[]): void {
  db.exec(`CREATE TEMP TABLE ${EXPLAINED} (id INTEGER PRIMARY KEY)`);
  const span = readBaseSynthesisEdgeSpan(db);
  if (!span) return;
  const replaced = new Set(replacements.map(({ pass, partition }) => JSON.stringify([pass, partition])));
  const proposedPairs = new Set(replacements.flatMap(({ proposals }) =>
    proposals.map(({ edge }) => synthesisProposalKey(edge.source, edge.target))));
  const fields = EDGE_PAYLOAD.map(field => `b.${field}`).join(', ');
  const hidden = db.prepare(`SELECT b.id, ${fields} FROM base.edges b WHERE b.id > @after AND b.id <= @through AND (
      EXISTS (SELECT 1 FROM main.mask_edge m WHERE m.base_id = b.id)
      OR EXISTS (SELECT 1 FROM main.mask_node m WHERE m.node_id = b.source)
      OR EXISTS (SELECT 1 FROM main.mask_node m WHERE m.node_id = b.target)
      OR EXISTS (SELECT 1 FROM main.edges e WHERE e.source = b.source AND e.target = b.target
        AND e.kind = b.kind AND ifnull(e.line, -1) = ifnull(b.line, -1) AND ifnull(e.col, -1) = ifnull(b.col, -1)))`);
  const seeded = db.prepare(`SELECT 1 FROM main.edges e CROSS JOIN main.${REPLAY_EDGE_ORDER_WINNERS} w ON w.edge_id = e.id
    WHERE w.phase = 'synthesis' AND e.source = @source AND e.target = @target AND e.kind = @kind
      AND ifnull(e.line, -1) = ifnull(@line, -1) AND ifnull(e.col, -1) = ifnull(@col, -1)
      AND e.metadata IS @metadata AND e.provenance IS @provenance LIMIT 1`);
  const explain = db.prepare(`INSERT INTO temp.${EXPLAINED} VALUES (?)`);
  for (const edge of hidden.all(span)) {
    const pair = synthesisProposalKey(edge.source, edge.target);
    const phase = synthesisEdgePhase(edge.metadata);
    const proposals = (phase === 'registry' ? base.seek : base.seekGoStructural)(edge.source, edge.target) ?? [];
    const payload = Object.fromEntries(EDGE_PAYLOAD.map(field => [field, edge[field] ?? null]));
    if (seeded.get(payload) || proposedPairs.has(pair) ||
        proposals.some(proposal => replaced.has(JSON.stringify([proposal.pass, synthesisProposalPartition(proposal)])))) {
      explain.run(edge.id);
    }
  }
}
