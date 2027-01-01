import type { SqliteDatabase } from '../db/sqlite-adapter';
import { EMITTER_PASS } from '../resolution/event-emitter-synthesizer';
import { GO_OWNERSHIP_BOUNDARY, GO_OWNERSHIP_PASS } from '../resolution/go-method-contains-synthesizer';
import { asUnreadableInput } from './edit-shape-exit';
import { IncompatibleOrDamaged } from './replay-refusals';
import { dependencyReceipt, seekDerivedReadsByLookup } from './resolution-dependencies';
import {
  decodeSynthesisProposal, openSynthesisProposalReceipt, synthesisProposalPartition,
  synthesisProposalKey, type SynthesisProposal, type SynthesisProposalReceipt, type SynthesisProposalReplacement,
} from './synthesis-proposals';

const REPLACEMENTS = 'synthesis_proposal_replacements';
const REPLACEMENT_PAIRS = 'synthesis_proposal_replacement_pairs';
const REPLACEMENT_FORMAT = 'shared_synthesis_proposal_replacements';
const REPLACEMENT_VERSION = '1';
const STRUCTURAL = new Set([GO_OWNERSHIP_PASS, 'goImplements']);

export interface PriorSynthesisProposals extends SynthesisProposalReceipt {
  readonly work: { baseRows: number; overlayRows: number; maskReads: number; orderPostingRows: number; orderNodeReads: number };
  hasReplacement(pass: string): boolean;
}

/** Read effective proposals by the pair index. An empty partition replacement hides its base rows. */
export function openPriorSynthesisProposals(db: SqliteDatabase, registry: readonly string[]): PriorSynthesisProposals | undefined {
  try {
    const base = openSynthesisProposalReceipt(db, registry);
    if (!base?.scopedEmitter || dependencyReceipt(db, 'base') !== 'sealed' ||
        dependencyReceipt(db, 'prior_overlay') !== 'sealed') return undefined;
    const format = db.prepare('SELECT value FROM prior_overlay.project_metadata WHERE key = ?').get(REPLACEMENT_FORMAT);
    const table = db.prepare(`SELECT 1 FROM prior_overlay.sqlite_schema WHERE type = 'table' AND name = ?`).get(REPLACEMENTS);
    if (table ? format?.value !== REPLACEMENT_VERSION : format !== undefined) return undefined;
    const readOverlay = table && db.prepare(`SELECT pass, partition, ordinal, proposal
      FROM prior_overlay.${REPLACEMENTS} INDEXED BY ${REPLACEMENT_PAIRS} WHERE pair_key = ? AND ordinal >= 0`);
    const readMask = table && db.prepare(`SELECT 1 FROM prior_overlay.${REPLACEMENTS}
      WHERE pass = ? AND partition = ? AND pair_key = '' AND ordinal = -1`);
    const readPassReplacement = table && db.prepare(`SELECT 1 FROM prior_overlay.${REPLACEMENTS} WHERE pass = ? LIMIT 1`);
    const methodFile = db.prepare('SELECT file_path FROM base.nodes WHERE id = ?');
    const registryPasses = new Set(registry);
    const work = { baseRows: 0, overlayRows: 0, maskReads: 0, orderPostingRows: 0, orderNodeReads: 0 };

    const isMasked = (pass: string, partition: string) => {
      if (!readMask) return false;
      work.maskReads++;
      return readMask.get(pass, partition) !== undefined;
    };

    function withStructuralOrder(proposal: SynthesisProposal): SynthesisProposal | undefined {
      if (proposal.pass !== GO_OWNERSHIP_PASS) return proposal;
      const { edge } = proposal;
      const pair = JSON.stringify([edge.source, edge.target]);
      const members = [...seekDerivedReadsByLookup(db, 'base', GO_OWNERSHIP_BOUNDARY, GO_OWNERSHIP_PASS, 'proposal-pair', pair)];
      work.orderPostingRows += members.length;
      work.orderNodeReads++;
      const file = methodFile.get(edge.target)?.file_path;
      if (members.length !== 1 || members[0]!.empty || typeof file !== 'string' || edge.line === undefined) return undefined;
      return { ...proposal, order: { partition: members[0]!.partition, file, offset: edge.line, ordinal: 0 } };
    }

    function seek(source: string, target: string, structural: boolean): SynthesisProposal[] | undefined {
      try {
        const inherited = structural ? base!.seekGoStructural(source, target) : base!.seek(source, target);
        if (!inherited) return undefined;
        work.baseRows += inherited.length;
        const proposals: SynthesisProposal[] = [];
        for (const row of inherited) {
          const proposal = structural ? withStructuralOrder(row) : row;
          if (!proposal) return undefined;
          if (!isMasked(proposal.pass, synthesisProposalPartition(proposal))) proposals.push(proposal);
        }
        if (readOverlay) {
          const key = synthesisProposalKey(source, target);
          for (const row of readOverlay.iterate(key)) {
            work.overlayRows++;
            if (!STRUCTURAL.has(row.pass) && !registryPasses.has(row.pass)) return undefined;
            if (structural !== STRUCTURAL.has(row.pass)) continue;
            const proposal = decodeSynthesisProposal(row.pass, row.ordinal, row.proposal, key,
              row.pass === EMITTER_PASS || row.pass === GO_OWNERSHIP_PASS ? true : 'optional');
            if (!proposal || synthesisProposalPartition(proposal) !== row.partition || !isMasked(row.pass, row.partition)) return undefined;
            proposals.push(proposal);
          }
        }
        return proposals;
      } catch (error) {
        // A pair read that fails proves nothing about the pair (B1Lead decision D-c):
        // a busy or unreadable read refuses the sync, a schema error in the sealed
        // receipts is damage, and any other error is a defect (M5). Only the open
        // below reads around an older receipt format. A payload that is not
        // JSON is damage: both writers store JSON.stringify output.
        if (error instanceof SyntaxError) throw Object.assign(new IncompatibleOrDamaged('damaged-synthesis-proposal-receipt'), { cause: error });
        throw asUnreadableInput(error);
      }
    }

    return {
      scopedEmitter: true, scopedTier: base.scopedTier, work,
      seek: (source, target) => seek(source, target, false),
      seekGoStructural: (source, target) => seek(source, target, true),
      hasReplacement: pass => readPassReplacement ? readPassReplacement.get(pass) !== undefined : false,
    };
  } catch (error) {
    // A SQLite schema error is a receipt format read around (no usable
    // proposals). A busy or unreadable read refuses the sync, and any other
    // error is a defect (M5); neither is a receipt format.
    const typed = asUnreadableInput(error);
    if (typed !== error && typed instanceof IncompatibleOrDamaged) return undefined;
    throw typed;
  }
}

/** Publish in the same graph transaction as derived reads, before restoring the dependency seal. */
export function publishSynthesisProposalReplacements(db: SqliteDatabase, replacements: readonly SynthesisProposalReplacement[]): void {
  if (!replacements.length) return;
  if (db.prepare('SELECT 1 FROM main.resolution_dependency_seal LIMIT 1').get()) {
    throw new Error('Cannot replace synthesis proposals while the dependency receipt is sealed');
  }
  db.exec('SAVEPOINT synthesis_proposal_replacements');
  try {
    const format = db.prepare('SELECT value FROM main.project_metadata WHERE key = ?').get(REPLACEMENT_FORMAT);
    const table = db.prepare(`SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?`).get(REPLACEMENTS);
    if (table ? format?.value !== REPLACEMENT_VERSION : format !== undefined) throw new Error('Invalid synthesis proposal replacement format');
    if (!table) {
      db.exec(`CREATE TABLE main.${REPLACEMENTS} (
        pass TEXT NOT NULL, partition TEXT NOT NULL, pair_key TEXT NOT NULL, ordinal INTEGER NOT NULL, proposal TEXT,
        CHECK ((ordinal = -1 AND pair_key = '' AND proposal IS NULL) OR (ordinal >= 0 AND pair_key <> '' AND proposal IS NOT NULL)),
        PRIMARY KEY (pass, partition, pair_key, ordinal)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX main.${REPLACEMENT_PAIRS} ON ${REPLACEMENTS}(pair_key) WHERE ordinal >= 0;
      ${['INSERT', 'UPDATE', 'DELETE'].map(operation => `CREATE TRIGGER main.dependency_${REPLACEMENTS}_${operation.toLowerCase()}
        AFTER ${operation} ON ${REPLACEMENTS} BEGIN DELETE FROM resolution_dependency_seal; END;`).join('\n')}`);
      db.prepare('INSERT INTO main.project_metadata (key, value, updated_at) VALUES (?, ?, ?)')
        .run(REPLACEMENT_FORMAT, REPLACEMENT_VERSION, Date.now());
    }
    const remove = db.prepare(`DELETE FROM main.${REPLACEMENTS} WHERE pass = ? AND partition = ?`);
    const mask = db.prepare(`INSERT INTO main.${REPLACEMENTS} VALUES (?, ?, '', -1, NULL)`);
    const put = db.prepare(`INSERT INTO main.${REPLACEMENTS} VALUES (?, ?, ?, ?, ?)`);
    const seen = new Set<string>();
    for (const { pass, partition, proposals } of replacements) {
      const address = JSON.stringify([pass, partition]);
      if (seen.has(address)) throw new Error('Duplicate synthesis proposal replacement');
      seen.add(address);
      remove.run(pass, partition);
      mask.run(pass, partition);
      for (const proposal of proposals) {
        const { edge, ordinal, order } = proposal;
        const key = synthesisProposalKey(edge.source, edge.target);
        const payload = JSON.stringify(order ? { edge, order } : edge);
        if (proposal.pass !== pass || synthesisProposalPartition(proposal) !== partition ||
            !decodeSynthesisProposal(pass, ordinal, payload, key, pass === EMITTER_PASS || pass === GO_OWNERSHIP_PASS ? true : 'optional')) {
          throw new Error('Invalid synthesis proposal in partition replacement');
        }
        put.run(pass, partition, key, ordinal, payload);
      }
    }
    db.exec('RELEASE synthesis_proposal_replacements');
  } catch (error) {
    db.exec('ROLLBACK TO synthesis_proposal_replacements; RELEASE synthesis_proposal_replacements');
    throw error;
  }
}
