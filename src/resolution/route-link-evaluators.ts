/**
 * The evaluators of the route passes (INFRA-6812 R9, PR c3, D6 step 3, group
 * G1): nextLinkEdges, nextProxyEdges, tanstackLinkEdges, vueRouterLinkEdges,
 * expoRouterReturnEdges and angularTemplateEdges, each with a partitioner, so a
 * scoped sync re-runs only the partitions an edit meets or can create.
 *
 * A pass's domain (which partitions it has) is read in `DOMAIN_PARTITION`, and
 * every partition is evaluated by the same per-partition function at a base
 * build, in a fresh run and in a scoped run, so a scoped partition's result
 * equals the full run's. A file pass's domain is the files whose own text can
 * hold a link, never decided by the route table or by another file, so a
 * partition is created or left only by its own file's edit (the candidates).
 * Each partition reads the route table itself: a route change meets every
 * partition that read it. nextProxyEdges's partitions are app roots, and a
 * route in a new root names its root's partition. angularTemplateEdges's
 * partitions are component files; a template tag's components come from the
 * tag's `angular-selector` content class, so a new, edited or deleted declarer
 * meets exactly the partitions whose templates use its selector.
 */
import type { Edge } from '../types';
import {
  ANGULAR_TEMPLATE_PASS, angularComponentFiles, angularComponentFilesAmong, angularTemplateFileEdges,
} from './angular-template-synthesizer';
import type { MaybeYield } from './cooperative-yield';
import { EXPO_ROUTER_RETURN_PASS, expoRouterReturnFileEdges, expoRouterReturnFiles, expoRouterReturnFilesAmong } from './expo-router-synthesizer';
import { nextjsResolver } from './frameworks/nextjs';
import { dependsOn } from './frameworks/package-deps';
import {
  NEXT_LINK_PASS, NEXT_PROXY_PASS, nextLinkFileEdges, nextLinkFiles, nextLinkFilesAmong, nextProxyAppEdges, nextProxyRoots,
  nextProxyRootsOf,
} from './next-router-synthesizer';
import { DOMAIN_PARTITION } from './synthesis-pass-constants';
import type { CapturedView, SynthesisChange, SynthesisEmit, SynthPassEvaluator } from './synthesis-pass-evaluators';
import { TANSTACK_LINK_PASS, tanstackLinkFileEdges, tanstackLinkFiles, tanstackLinkFilesAmong } from './tanstack-router-synthesizer';
import { VUE_ROUTER_LINK_PASS, vueRouterLinkFileEdges, vueRouterLinkFiles, vueRouterLinkFilesAmong } from './vue-router-synthesizer';

/** The receipt version of a partitioned evaluator: a base written by the default evaluator (version 1) does not open it. */
const ROUTE_LINK_VERSION = 2;

/** One proposal of a partition. */
interface PartitionProposal {
  readonly edge: Edge;
}

/** A pass in partitions: its domain, one partition's proposals, and the partitions an edit can create or join. */
interface PartitionedPass<Shared> {
  readonly pass: string;
  readonly boundary: string;
  /** The partitions, in the order the full run evaluates them; the reads made are the domain's. */
  domain(view: CapturedView, onYield: MaybeYield): Promise<string[]>;
  /**
   * What every partition of one run shares (a project gate), read with no
   * partition recording; each partition records the keys it stands for.
   */
  shared(view: CapturedView): Shared;
  /** One partition's proposals, its reads recorded in the partition. */
  partition(view: CapturedView, partition: string, shared: Shared): readonly PartitionProposal[];
  /** The partitions the changed files or nodes can create or join. */
  candidates(change: SynthesisChange, view: CapturedView): Iterable<string>;
  /**
   * The file a partition's proposals are written in. Each proposal then carries
   * the order (file, place), the full run's emit order, stored unchanged: the
   * winner at a pair two partitions propose is the first file's, as the full
   * run's first-seen merge takes it, and a re-run partition's proposals keep
   * their place among the stored ones (a run-order ordinal restarts at 0 in a
   * scoped run and repeats the stored ordinals of other partitions: Job
   * c3-g1-greena1, "repeated published edge ordinal").
   */
  readonly orderedBy?: (partition: string) => string;
}

function partitionedEvaluator<Shared>(def: PartitionedPass<Shared>): SynthPassEvaluator {
  const run = async (view: CapturedView, partitions: Iterable<string>, emit: SynthesisEmit, onYield: MaybeYield) => {
    const shared = def.shared(view);
    let ordinal = 0;
    for (const partition of partitions) {
      const pause = onYield();
      if (pause) await pause;
      const proposals = view.reads.inPartition(partition, () => def.partition(view, partition, shared));
      const file = def.orderedBy?.(partition);
      for (const [place, { edge }] of proposals.entries()) {
        // (file, place) is the full run's emit order: files in path order, then each file's proposals in turn.
        const order = file === undefined ? undefined : { partition, file, offset: 0, ordinal: place };
        emit({
          partition, source: edge.source, target: edge.target, edge, ordered: order !== undefined, ordinal: ordinal++,
          ...(order ? { order } : {}),
        });
      }
    }
  };
  return {
    pass: def.pass,
    boundary: def.boundary,
    version: ROUTE_LINK_VERSION,
    async evaluateAll(view, emit, onYield) {
      const partitions = await view.reads.inPartitionAsync(DOMAIN_PARTITION, () => def.domain(view, onYield));
      await run(view, partitions, emit, onYield);
    },
    partitioner: {
      candidates: (change, view) => def.candidates(change, view),
      evaluate: (selection, view, emit, onYield) => run(view, selection.partitions, emit, onYield),
    },
  };
}

const edgesOnly = (edges: readonly Edge[]): PartitionProposal[] => edges.map(edge => ({ edge }));
const NO_SHARED = (): undefined => undefined;

/**
 * Whether the project declares a package (package-deps `dependsOn`): read once
 * per run with no partition recording, because `declaredDependencies` reads the
 * whole file list and keeps its answer per context. A partition that uses the
 * answer records `('declared-package', '')`, which every manifest edit touches,
 * as a resolver's declared-package read does.
 */
function declaredPackageRead(view: CapturedView): void {
  view.reads.read('declared-package', '');
}

/** A partition of nextProxyEdges: one app root (the root may be '', the receipt partition's name). */
const APP_PARTITION = 'app:';
const appPartition = (root: string): string => `${APP_PARTITION}${root}`;
function appRoot(partition: string): string {
  if (!partition.startsWith(APP_PARTITION)) throw new Error(`nextProxyEdges has no partition ${partition}`);
  return partition.slice(APP_PARTITION.length);
}

let table: Readonly<Record<string, SynthPassEvaluator>> | undefined;

/** G1's evaluators, by pass name. Built on first use: the synthesizer modules load with the registry. */
export function routeLinkEvaluators(): Readonly<Record<string, SynthPassEvaluator>> {
  return table ??= Object.freeze(Object.fromEntries([
    partitionedEvaluator({
      pass: EXPO_ROUTER_RETURN_PASS,
      boundary: 'expo-router-return-v1',
      domain: (view, onYield) => expoRouterReturnFiles(view.ctx, onYield),
      shared: NO_SHARED,
      partition: (view, file) => expoRouterReturnFileEdges(view.ctx, file),
      candidates: (change, view) => expoRouterReturnFilesAmong(view.ctx, change.changedFiles),
      // Two files whose calls consume one helper propose one helper-to-screen pair.
      orderedBy: file => file,
    }),
    partitionedEvaluator({
      pass: NEXT_LINK_PASS,
      boundary: 'next-link-v1',
      domain: (view, onYield) => nextLinkFiles(view.ctx, onYield),
      shared: NO_SHARED,
      partition: (view, file) => edgesOnly(nextLinkFileEdges(view.ctx, file)),
      candidates: (change, view) => nextLinkFilesAmong(view.ctx, change.changedFiles),
      orderedBy: file => file,
    }),
    partitionedEvaluator({
      pass: NEXT_PROXY_PASS,
      boundary: 'next-proxy-v1',
      // A route in a root with no route before is a changed node: the candidates name its root.
      domain: async view => nextProxyRoots(view.ctx).map(appPartition),
      shared: view => {
        const declares = dependsOn(view.ctx, 'next');
        return { declares, detected: declares || nextjsResolver.detect(view.ctx) };
      },
      partition: (view, partition, { declares, detected }) => {
        declaredPackageRead(view);
        // Without `next` declared, detection reads the file list for a Next config and a route file.
        if (!declares) view.reads.read('source-order', '');
        return edgesOnly(nextProxyAppEdges(view.ctx, appRoot(partition), detected));
      },
      candidates: change => nextProxyRootsOf(change.changedNodes).map(appPartition),
    }),
    partitionedEvaluator({
      pass: TANSTACK_LINK_PASS,
      boundary: 'tanstack-link-v1',
      domain: (view, onYield) => tanstackLinkFiles(view.ctx, onYield),
      shared: NO_SHARED,
      partition: (view, file) => edgesOnly(tanstackLinkFileEdges(view.ctx, file)),
      candidates: (change, view) => tanstackLinkFilesAmong(view.ctx, change.changedFiles),
      orderedBy: file => file,
    }),
    partitionedEvaluator({
      pass: VUE_ROUTER_LINK_PASS,
      boundary: 'vue-router-link-v1',
      domain: (view, onYield) => vueRouterLinkFiles(view.ctx, onYield),
      shared: NO_SHARED,
      partition: (view, file) => edgesOnly(vueRouterLinkFileEdges(view.ctx, file)),
      candidates: (change, view) => vueRouterLinkFilesAmong(view.ctx, change.changedFiles),
      orderedBy: file => file,
    }),
    partitionedEvaluator({
      pass: ANGULAR_TEMPLATE_PASS,
      boundary: 'angular-template-v1',
      domain: (view, onYield) => angularComponentFiles(view.ctx, onYield),
      shared: view => dependsOn(view.ctx, '@angular/core'),
      // A child's declarers come from its selector's content class, so a file that starts to declare
      // the selector meets the partition, and an edit to a declarer meets it through the declarer's source.
      partition: (view, file, declares) => {
        declaredPackageRead(view);
        return declares ? edgesOnly(angularTemplateFileEdges(view.ctx, file)) : [];
      },
      candidates: (change, view) => angularComponentFilesAmong(view.ctx, change.changedFiles),
      orderedBy: file => file,
    }),
  ].map(evaluator => [evaluator.pass, evaluator])));
}
