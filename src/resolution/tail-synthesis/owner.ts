/**
 * The evaluators of the c4 passes keyed by an owner (INFRA-6812 R9, D6, PR c4;
 * design section 2, family N): each pass's domain and per-key function from its
 * wave A split in callback-synthesizer.ts, run by the shared key loop
 * (./partitioned.ts). A key is an owner node's id (a class or struct) or a name
 * the pass groups its nodes by; `candidates` gives the keys the changed rows can
 * create or join, from the rows alone (and the owner of a changed child).
 */
import type { Node } from '../../types';
import {
  arkuiStateBuildDomain,
  arkuiStateBuildStructEdges,
  cppOverrideClassEdges,
  cppOverrideDomain,
  expoCrossPlatformDomain,
  expoCrossPlatformMethodEdges,
  expoModuleMethodKey,
  flutterBuildClassEdges,
  flutterBuildDomain,
  kotlinExpectActualDomain,
  kotlinExpectActualNameEdges,
  mybatisJavaXmlDomain,
  mybatisJavaXmlStatementEdges,
  mybatisStatementKey,
} from '../callback-synthesizer';
import type { CapturedView, SynthesisChange } from '../synthesis-pass-evaluators';
import { partitionedEvaluator, prefixedKeys, type PartitionedEvaluator } from './partitioned';

/**
 * The owners of the changed rows: each row `isOwner` accepts, and the owner of
 * each row `isChild` accepts, through the child's incoming `contains` edge. A
 * child that is gone has no edge left; its owner's stored reads meet its removal.
 */
function changedOwners(
  change: SynthesisChange,
  view: CapturedView,
  isOwner: (node: Node) => boolean,
  isChild: (node: Node) => boolean,
): Set<string> {
  const owners = new Set<string>();
  for (const node of change.changedNodes) {
    if (isOwner(node)) {
      owners.add(node.id);
    } else if (isChild(node)) {
      for (const edge of view.queries.getIncomingEdges(node.id, ['contains'])) {
        const owner = view.queries.getNodeById(edge.source);
        if (owner && isOwner(owner)) owners.add(owner.id);
      }
    }
  }
  return owners;
}

/** The keys `keyOf` gives for the changed rows (old and new). */
function changedKeys(change: SynthesisChange, keyOf: (node: Node) => string | undefined): Set<string> {
  const keys = new Set<string>();
  for (const node of change.changedNodes) {
    const key = keyOf(node);
    if (key !== undefined) keys.add(key);
  }
  return keys;
}

/** The raw value of a prefixed key; a partition without the prefix is no key of the pass. */
function rawKey(pass: string, keys: ReturnType<typeof prefixedKeys>, key: string): string {
  const raw = keys.raw(key);
  if (raw === undefined) throw new Error(`${pass}: ${JSON.stringify(key)} is not one of its partitions`);
  return raw;
}

/** kotlinExpectActual's keys: `q:` and the qualified name, which can be empty. */
const KOTLIN_QUALIFIED = prefixedKeys('q:');

/** expoXPlatEdges's keys: `m:` and the `<module>.<method>`, which comes from source text. */
const EXPO_METHOD = prefixedKeys('m:');

/** The owner-keyed evaluators, by pass. */
export const OWNER_EVALUATORS: Record<string, PartitionedEvaluator> = {
  /** One partition per Dart class, by id. */
  flutterEdges: partitionedEvaluator({
    pass: 'flutterEdges',
    domain: (view) => flutterBuildDomain(view.queries),
    item: (key, view) => { view.queries.getAllFiles(); return flutterBuildClassEdges(key, view.queries, view.ctx); },
    candidates: (change, view) => changedOwners(change, view,
      (node) => node.kind === 'class' && node.language === 'dart',
      (node) => node.kind === 'method' && node.language === 'dart'),
  }),
  /** One partition per ArkTS struct, by id. */
  arkuiStateEdges: partitionedEvaluator({
    pass: 'arkuiStateEdges',
    domain: (view) => arkuiStateBuildDomain(view.queries),
    item: (key, view) => { view.queries.getAllFiles(); return arkuiStateBuildStructEdges(key, view.queries, view.ctx); },
    candidates: (change, view) => changedOwners(change, view,
      (node) => node.kind === 'struct' && node.language === 'arkts',
      (node) => (node.kind === 'method' || node.kind === 'property') && node.language === 'arkts'),
  }),
  /**
   * One partition per C++ class (the subclass), by id. A changed base method
   * meets the stored reads of each subclass that read it.
   */
  cppEdges: partitionedEvaluator({
    pass: 'cppEdges',
    domain: (view) => cppOverrideDomain(view.queries),
    item: (key, view) => { view.queries.getAllFiles(); return cppOverrideClassEdges(key, view.queries, view.ctx); },
    candidates: (change, view) => changedOwners(change, view,
      (node) => node.kind === 'class' && node.language === 'cpp',
      (node) => node.kind === 'method' && node.language === 'cpp'),
  }),
  /**
   * One partition per qualified name of a Kotlin `actual`. A declaration that
   * joins a name meets the name's stored `qualified` read.
   */
  kotlinExpectActual: partitionedEvaluator({
    pass: 'kotlinExpectActual',
    domain: (view) => kotlinExpectActualDomain(view.queries).map((name) => KOTLIN_QUALIFIED.key(name)),
    item: (key, view) => { view.queries.getAllFiles(); return kotlinExpectActualNameEdges(rawKey('kotlinExpectActual', KOTLIN_QUALIFIED, key), view.queries); },
    candidates: (change) => changedKeys(change, (node) =>
      node.language === 'kotlin' && node.decorators?.includes('actual') ? KOTLIN_QUALIFIED.key(node.qualifiedName) : undefined),
  }),
  /**
   * One partition per Expo `<module>.<method>`. A platform's method that joins a
   * key meets the key's stored `name` read.
   */
  expoXPlatEdges: partitionedEvaluator({
    pass: 'expoXPlatEdges',
    domain: (view) => expoCrossPlatformDomain(view.queries).map((key) => EXPO_METHOD.key(key)),
    item: (key, view) => { view.queries.getAllFiles(); return expoCrossPlatformMethodEdges(rawKey('expoXPlatEdges', EXPO_METHOD, key), view.queries); },
    candidates: (change) => changedKeys(change, (node) => {
      if (node.kind !== 'method' || (node.language !== 'swift' && node.language !== 'kotlin')) return undefined;
      if (!node.id.startsWith('expo-module:')) return undefined;
      const key = expoModuleMethodKey(node);
      return key ? EXPO_METHOD.key(key) : undefined;
    }),
  }),
  /**
   * One partition per `<ClassName>::<id>` of a MyBatis XML statement (it always
   * holds `::`, so it is never a reserved partition). A Java or Kotlin method that
   * joins a key meets the key's stored `name` read.
   */
  mybatisEdges: partitionedEvaluator({
    pass: 'mybatisEdges',
    domain: (view) => mybatisJavaXmlDomain(view.queries),
    item: (key, view) => { view.queries.getAllFiles(); return mybatisJavaXmlStatementEdges(key, view.queries); },
    candidates: (change) => changedKeys(change, (node) =>
      node.kind === 'method' && node.language === 'xml' ? mybatisStatementKey(node) : undefined),
  }),
};

// CONTROL (ii), scratch only: every owner candidates() returns nothing.
for (const e of Object.values(OWNER_EVALUATORS)) Object.assign(e.partitioner, { candidates: () => [] });
