import type { SqliteDatabase, SqliteStatement } from '../db/sqlite-adapter';
import { SYNTH_PASSES } from '../resolution/callback-synthesizer';
import { GO_OWNERSHIP_PASS } from '../resolution/go-method-contains-synthesizer';
import type { GoFuncFieldSynthesis } from './go-func-field-replay';
import { readBaseSynthesisEdgeSpan, recordsSealedSynthesisSpan } from './replay-base-schedule';
import { publishDerivedPartitions } from './replay-derived-dependencies';
import { initializeReplayEdgeOrder, REPLAY_EDGE_ORDER_ANCHORS, REPLAY_EDGE_ORDER_WINNERS } from './replay-logical-order';
import { EDGE_PAYLOAD } from './replay-row-fields';
import type { BundleSynthesisPhase } from './replay-bundle-synthesis';
import { openSynthesisEdgeOrder, synthesisAttempt, synthesisEdgePhase, type SynthesisEdgeOrder } from './replay-synthesis-edge-order';
import { publishSynthesisProposalReplacements } from './replay-synthesis-proposals';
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
// The stage's synthesis derived partitions equal to the base's, from prepare() to publish().
const UNCHANGED = 'initial_synthesis_unchanged';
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
      // The capture seals this stage's receipt from every pass with the registry it reads: a miss is a defect.
      const current = openSynthesisProposalReceipt(db, registry, 'main');
      if (!current) throw new Error('The exact replay synthesis capture sealed no proposal receipt');
      // The base's receipt is one the keyed route reads and exact replay does not. Another version, registry or ICU
      // stamp, or an older receipt without scoped emitters, is a receipt format: the exact graph publishes, and the
      // next edit refuses the base as the keyed route does (review2 finding 6).
      const base = openSynthesisProposalReceipt(db, registry, 'base');
      if (!base || base.scopedEmitter !== current.scopedEmitter || base.scopedTier !== current.scopedTier) {
        return { unsealed: 'unproved-synthesis-proposal-receipt' };
      }
      const order = openSynthesisEdgeOrder(db);
      if (!order) return { unsealed: 'unproved-synthesis-proposal-receipt' };
      const candidates = changedProposalAddresses(db, base, current);
      if (!(candidates instanceof Set)) return candidates;
      const before = proposalGroups(db, 'base', base, candidates);
      if (!('groups' in before)) return before;
      const after = proposalGroups(db, 'main', current, candidates, order);
      if (!('groups' in after)) return after;
      // The schedule seal accounts for hidden base synthesized edges only inside the base's certified span. A schedule
      // that records a sealed span its span row no longer certifies is damage (F9); a schedule that records none is an
      // engine older than the span seal, which declines on no base this engine builds (review2 finding 4).
      if ((before.proposals || after.proposals) && !readBaseSynthesisEdgeSpan(db)) {
        return { unsealed: recordsSealedSynthesisSpan(db) ? 'damaged-predecessor-synthesis-span' : 'missing-base-synthesis-span' };
      }
      const replacements: SynthesisProposalReplacement[] = [];
      for (const [address, group] of new Map([...before.groups, ...after.groups])) {
        const next = after.groups.get(address)?.proposals ?? [];
        if (proposalText(before.groups.get(address)?.proposals ?? []) === proposalText(next)) continue;
        // Keyed replay orders Go ownership proposals by their derived pair reads (replay-synthesis-proposals.ts
        // withStructuralOrder); the capture stores none, so a changed partition cannot be replaced here.
        if (group.pass === GO_OWNERSHIP_PASS) return { unsealed: 'unproved-initial-go-ownership-order' };
        replacements.push({ pass: group.pass, partition: group.partition, proposals: next });
      }
      if (!after.ownersProved) return { unsealed: 'unproved-initial-synthesis-owner' };
      const derived = changedDerivedPartitions(db);
      // Before the seed publishes, the capture is the only writer of derived reads in this stage (post-extract
      // partitions publish after it): a partition of another pass is a defect.
      if (!derived) throw new Error('A derived partition of a pass the synthesis capture does not run is in the exact replay stage');
      return {
        publish() {
          // A partition equal to the base's is inherited; another writer's partitions (post-extract) stay.
          for (const { boundary, pass, partition } of db.prepare(`SELECT boundary, pass, partition FROM temp.${UNCHANGED}`).iterate()) {
            deleteDerivedReadsByPartition(db, boundary, pass, partition);
          }
          db.exec(`DROP TABLE temp.${UNCHANGED}`);
          publishDerivedPartitions(db, derived.map(address => ({ ...address,
            reads: [...seekDerivedReadsByPartition(db, 'main', address.boundary, address.pass, address.partition)] })));
          publishSynthesisProposalReplacements(db, replacements);
          // Each synthesized overlay edge's owner reads the stage's receipt, which discard() drops.
          // A synthesized edge is one no extraction or resolution attempt of this stage writes.
          const positions = new Map<number, string>();
          for (const edge of db.prepare(`SELECT e.id, ${EDGE_PAYLOAD.map(field => `e.${field}`).join(', ')} FROM main.edges e
            WHERE NOT EXISTS (SELECT 1 FROM main.raw_edges r WHERE ${same('r')})
              AND NOT EXISTS (SELECT 1 FROM main.resolution_edge_attempts a WHERE ${same('a')})`).all()) {
            const position = synthesisOwner(current, order, edge);
            if (position !== undefined) positions.set(edge.id as number, position);
          }
          discard();
          initializeReplayEdgeOrder(db);
          const winner = db.prepare(`INSERT INTO main.${REPLAY_EDGE_ORDER_WINNERS} VALUES (?, 'synthesis', NULL, ?, 0)`);
          for (const [id, position] of positions) winner.run(id, position);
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

const PROPOSAL_TABLES = [['synthesis_proposals', 'seek'], ['synthesis_go_structural', 'seekGoStructural']] as const;
// json_extract raises on a payload that is not JSON: read endpoints only from a valid payload.
const endpoint = (field: string) => `CASE WHEN json_valid(edge) THEN
  coalesce(json_extract(edge, '$.edge.${field}'), json_extract(edge, '$.${field}')) END`;

/**
 * A stored proposal that is not what its writer stores (a payload that is not JSON, an unknown pass or shape). In the
 * base's receipt it is damage: the seal stores JSON.stringify output of known proposals (B1Lead decision D-c), so the
 * seed records it as the overlay's cause, the exact rebuild publishes its graph, and the next edit raises the damage
 * the keyed route raises. In the stage's receipt, which this capture wrote, it is a defect and throws (review MEDIUM-2).
 */
function unreadableProposal(schema: 'base' | 'main'): Unsealed {
  if (schema === 'main') throw new Error('The exact replay synthesis capture stored a proposal it cannot read');
  return { unsealed: 'damaged-synthesis-proposal-receipt' };
}

/**
 * The (pass, partition) addresses whose proposals can differ from the base's: every address of a
 * pair with a receipt row the other schema does not have, or why the receipts prove none. A group
 * whose proposals differ has such a row, so the seed reads only these addresses, not every proposal
 * of the repository (review finding 7).
 */
function changedProposalAddresses(db: SqliteDatabase, base: SynthesisProposalReceipt,
  current: SynthesisProposalReceipt): Set<string> | Unsealed {
  const addresses = new Set<string>();
  for (const [table, seek] of PROPOSAL_TABLES) {
    const changed = (schema: 'base' | 'main', other: string) => `SELECT '${schema}' AS schema, json_valid(edge) AS valid,
        ${endpoint('source')} AS source, ${endpoint('target')} AS target FROM ${schema}.${table} r
      WHERE NOT EXISTS (SELECT 1 FROM ${other}.${table} o WHERE o.pair_key = r.pair_key AND o.pass_index = r.pass_index
        AND o.ordinal = r.ordinal AND o.edge = r.edge)`;
    const pairs = new Map<string, { source: string; target: string }>();
    for (const { schema, valid, source, target } of db.prepare(`${changed('base', 'main')} UNION ALL ${changed('main', 'base')}`).iterate()) {
      // This engine writes the stage's rows, so a damaged base row never equals one of them.
      if (!valid) return unreadableProposal(schema);
      pairs.set(synthesisProposalKey(source, target), { source, target });
    }
    for (const { source, target } of pairs.values()) {
      for (const [schema, receipt] of [['base', base], ['main', current]] as const) {
        const proposals = receipt[seek](source, target);
        if (!proposals) return unreadableProposal(schema);
        for (const proposal of proposals) addresses.add(JSON.stringify([proposal.pass, synthesisProposalPartition(proposal)]));
      }
    }
  }
  return addresses;
}

/**
 * The proposals of one receipt at the candidate addresses, grouped by the (pass, partition) keyed replay
 * replaces, or why the receipt proves none. It reads the receipt one pair at a time and keeps only the
 * candidates' proposals. With `order` (the stage's receipt), it also proves that every synthesized payload
 * has the winning position the base build's receipt would give it (baseOwner); publish() looks up only the
 * overlay's own synthesized edges (synthesisOwner).
 */
function proposalGroups(db: SqliteDatabase, schema: 'base' | 'main', receipt: SynthesisProposalReceipt,
  candidates: ReadonlySet<string>, order?: SynthesisEdgeOrder,
): { groups: Map<string, Group>; proposals: number; ownersProved: boolean } | Unsealed {
  const groups = new Map<string, Group>();
  let proposals = 0;
  let ownersProved = true;
  const baseNode = order && db.prepare('SELECT file_path, start_line FROM base.nodes WHERE id = ?');
  for (const [table, seek] of PROPOSAL_TABLES) {
    // Every row of a pair has the same endpoints; a payload that is not JSON is damage, found above.
    for (const { source, target } of db.prepare(`SELECT ${endpoint('source')} AS source, ${endpoint('target')} AS target
      FROM ${schema}.${table} WHERE json_valid(edge) GROUP BY pair_key`).iterate()) {
      const pair = receipt[seek](source, target);
      if (!pair) return unreadableProposal(schema);
      proposals += pair.length;
      if (order && baseNode && ownersProved) ownersProved = provesOwners(baseNode, pair, order);
      for (const proposal of pair) {
        const partition = synthesisProposalPartition(proposal);
        const address = JSON.stringify([proposal.pass, partition]);
        if (!candidates.has(address)) continue;
        let group = groups.get(address);
        if (!group) groups.set(address, group = { pass: proposal.pass, partition, proposals: [] });
        group.proposals.push(proposal);
      }
    }
  }
  return { groups, proposals, ownersProved };
}

/** An ordered proposal ranks by its order; an unordered one by its ordinal in the pass. */
function proposalText(proposals: readonly SynthesisProposal[]): string {
  return JSON.stringify(proposals.map(({ edge, order, ordinal }) => JSON.stringify(order ? [edge, order] : [ordinal, edge])).sort());
}

const proposalPhase = (pass: string): BundleSynthesisPhase => pass === STRUCTURAL[0] || pass === STRUCTURAL[1] ? pass : 'registry';
/** The phase a proposal's payload synthesizes in, when it is the phase of its pass; the seed orders only those. */
const orderedPhase = (proposal: SynthesisProposal): BundleSynthesisPhase | undefined => {
  const phase = proposalPhase(proposal.pass);
  return synthesisEdgePhase(proposal.edge.metadata === undefined ? null : JSON.stringify(proposal.edge.metadata)) === phase ? phase : undefined;
};

/**
 * Whether each ordered proposal of one pair has a winning position, as the base build's receipt gives a base edge
 * (baseOwner). The one proposal it cannot order is a structural proposal with no stored order whose target the base
 * lacks: it takes its position from its target's base node (openSynthesisEdgeOrder). Any other error is a defect and
 * propagates (b1's M5 condition, review2 finding 5).
 */
function provesOwners(baseNode: SqliteStatement, proposals: readonly SynthesisProposal[], order: SynthesisEdgeOrder): boolean {
  for (const proposal of proposals) {
    const phase = orderedPhase(proposal);
    if (!phase) continue;
    if (phase !== 'registry' && !proposal.order) {
      const target = baseNode.get(proposal.edge.target);
      if (typeof target?.file_path !== 'string' || typeof target.start_line !== 'number') return false;
    }
    order.owner(phase, proposal);
  }
  return true;
}

/** A synthesized edge's winning position: the least over the stage's ordered proposals with its payload. */
function synthesisOwner(receipt: SynthesisProposalReceipt, order: SynthesisEdgeOrder, edge: Record<string, unknown>): string | undefined {
  const key = identity(edge);
  let position: string | undefined;
  for (const [, seek] of PROPOSAL_TABLES) {
    for (const proposal of receipt[seek](edge.source as string, edge.target as string) ?? []) {
      const phase = orderedPhase(proposal);
      if (!phase || identity(synthesisAttempt(proposal.edge)) !== key) continue;
      const next = order.owner(phase, proposal).position;
      if (position === undefined || next < position) position = next;
    }
  }
  return position;
}

/**
 * Synthesis derived partitions whose reads differ from the base's: the overlay replaces exactly these.
 * Each partition equal to the base's goes to temp table UNCHANGED, which publish() drops from the stage,
 * so the seed holds no list that grows with the repository (review finding 7).
 * Before the seed publishes, the capture is the only writer of derived reads in this stage.
 */
function changedDerivedPartitions(db: SqliteDatabase): PartitionAddress[] | undefined {
  function* groups(schema: 'base' | 'main'): IterableIterator<PartitionAddress & { rows: string[] }> {
    let group: (PartitionAddress & { rows: string[] }) | undefined;
    for (const row of db.prepare(`SELECT key, empty FROM ${schema}.${DEPENDENCY_POSTINGS}
      WHERE kind = ? AND producer = 0 ORDER BY key COLLATE BINARY`).iterate(DERIVED_PARTITION_POSTING_KIND)) {
      const address = partitionAddress(row.key);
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
  db.exec(`DROP TABLE IF EXISTS temp.${UNCHANGED};
    CREATE TEMP TABLE ${UNCHANGED} (boundary TEXT NOT NULL, pass TEXT NOT NULL, partition TEXT NOT NULL)`);
  const unchanged = db.prepare(`INSERT INTO temp.${UNCHANGED} VALUES (?, ?, ?)`);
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
        if (left.value.rows.join('\n') !== right.value.rows.join('\n')) changed.push(address(right.value));
        else unchanged.run(right.value.boundary, right.value.pass, right.value.partition);
        left = before.next();
        right = after.next();
      }
    }
  } finally {
    // Close both range reads on an early return.
    before.return?.(undefined);
    after.return?.(undefined);
  }
  return changed;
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
  // R9 CONTROL (scratch, never pushed): the seed explains no hidden base edge, so the arms must fire.
  const explain = { run: (_id: unknown) => undefined };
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
