import { rowToNode } from '../db/queries';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { SYNTHESIS_KEY_KIND, touchedSynthesisKeys } from '../resolution/tail-synthesis/synthesis-keys';
import { LANGUAGES, type Node } from '../types';
import { overlayNodeMasks } from './attachment';
import type { BundleSynthesisInput, SynthesisChangedLookup } from './replay-bundle-synthesis';
import type { BundleSettlement } from './replay-bundle-settlement';
import type { DependencySelection } from './replay-dependency-selection';
import { DEPENDENCY_POST_EXTRACT_NODES } from './replay-dependency-stage';

function toNode(row: Parameters<typeof rowToNode>[0]): Node {
  return rowToNode(row);
}

function sameNode(before: Record<string, unknown>, after: Record<string, unknown>): boolean {
  return Object.keys(before).every(field => field === 'updated_at' || before[field] === after[field]);
}

/** Supply both versions of touched endpoint facts at the linked barrier. */
export function bundleSynthesisInputs(
  db: SqliteDatabase, bundle: BundleSettlement, selection: DependencySelection,
  changedFiles: ReadonlySet<string>, inputPaths: readonly string[],
): Pick<BundleSynthesisInput, 'changedFiles' | 'changedNodes' | 'changedLookups' | 'competingPairs' |
  'previousContext' | 'previousLanguages' | 'nextLanguages'> {
  const masks = overlayNodeMasks(db, 'prior_overlay');
  const priorNode = db.prepare(`SELECT * FROM prior_overlay.nodes WHERE id = @id
    UNION ALL SELECT n.* FROM base.nodes n WHERE id = @id
    AND NOT EXISTS (SELECT 1 FROM ${masks} m WHERE m.node_id = n.id) LIMIT 1`);
  const priorFilesOfLanguage = db.prepare(`SELECT 1 FROM prior_overlay.files WHERE language = @language
    UNION ALL SELECT 1 FROM base.files f WHERE language = @language
    AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_path m WHERE m.path = f.path) LIMIT 1`);
  const nextFilesOfLanguage = db.prepare('SELECT 1 FROM temp.files WHERE language = ? LIMIT 1');
  const previousLanguages = new Set<string>();
  const nextLanguages = new Set<string>();
  for (const language of LANGUAGES) {
    if (priorFilesOfLanguage.get({ language })) previousLanguages.add(language);
    if (nextFilesOfLanguage.get(language)) nextLanguages.add(language);
  }

  const priorByFile = db.prepare(`SELECT * FROM prior_overlay.nodes WHERE file_path = @file
    UNION ALL SELECT n.* FROM base.nodes n WHERE file_path = @file
    AND NOT EXISTS (SELECT 1 FROM ${masks} m WHERE m.node_id = n.id)`);
  const nextByFile = db.prepare('SELECT * FROM temp.nodes WHERE file_path = ?');
  const nextNode = db.prepare('SELECT * FROM temp.nodes WHERE id = ? LIMIT 1');
  const nodeIds = new Set(selection.changedNodes);
  for (const file of changedFiles) {
    for (const row of priorByFile.iterate({ file })) nodeIds.add(row.id);
    for (const row of nextByFile.iterate(file)) nodeIds.add(row.id);
  }
  for (const row of db.prepare(`SELECT id FROM temp.${DEPENDENCY_POST_EXTRACT_NODES}`).iterate()) nodeIds.add(row.id);
  const changedNodes: Node[] = [];
  const changedLookups: SynthesisChangedLookup[] = [];
  const address = (kind: string, key: string) => changedLookups.push({ kind, key });
  for (const [kind, key] of selection.changedLookups) address(kind, key);
  const changedPaths = new Set([...changedFiles, ...inputPaths]);
  for (const file of changedPaths) {
    address('source', file);
    address('path-exists', file);
  }
  for (const id of nodeIds) {
    const old = priorNode.get({ id });
    const current = nextNode.get(id);
    if (old && current && sameNode(old, current)) continue;
    for (const row of [old, current]) {
      if (!row) continue;
      const node = toNode(row);
      changedNodes.push(node);
      address('node', id);
      address('name', node.name);
      address('graph-file', node.filePath);
    }
  }
  // Ruling 216: the `synthesis-key` keys of every old and new row and every changed path.
  for (const key of touchedSynthesisKeys(changedNodes, changedPaths)) address(SYNTHESIS_KEY_KIND, key);

  if (previousLanguages.has('go') || nextLanguages.has('go')) {
    const oldOrigin = db.prepare(`SELECT from_node_id FROM prior_overlay.raw_unresolved_refs
      WHERE id = @id AND language = 'go' AND reference_kind = 'extends'
      UNION ALL SELECT from_node_id FROM base.raw_unresolved_refs
      WHERE rowid = @id AND language = 'go' AND reference_kind = 'extends'`);
    const nextOrigin = db.prepare(`SELECT from_node_id FROM temp.dependency_raw_refs
      WHERE id = ? AND language = 'go' AND reference_kind = 'extends'`);
    for (const id of new Set([...bundle.selected, ...bundle.bundles.withdrawn])) {
      for (const { from_node_id } of oldOrigin.iterate({ id })) address('go-implements-unresolved-extends', from_node_id);
      const row = nextOrigin.get(id);
      if (row) address('go-implements-unresolved-extends', row.from_node_id);
    }
  }
  const linked = bundle.synthesisInputs();
  const linkedLookups = [...linked.changedLookups];
  // H1 (design 3.3): a changed outgoing `extends` or `implements` edge changes what
  // `getSuperclassNodes` and the supertype readers answer for the edge's source.
  for (const { kind, key } of linkedLookups) {
    if (kind !== 'outgoing') continue;
    const [id, edgeKind] = JSON.parse(key) as [string, string];
    if (edgeKind === 'extends') address('extends', id);
    if (edgeKind === 'extends' || edgeKind === 'implements') address('supertype', id);
  }
  return {
    changedFiles,
    changedNodes,
    changedLookups: [...changedLookups, ...linkedLookups],
    competingPairs: linked.competingPairs,
    previousContext: {
      getNodeById(id) {
        const row = priorNode.get({ id });
        return row ? toNode(row) : null;
      },
    },
    previousLanguages,
    nextLanguages,
  };
}
