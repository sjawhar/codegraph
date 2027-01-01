/**
 * Callback / observer edge synthesis — Phase 1 + 2.
 *
 * Closes dynamic-dispatch holes where a dispatcher invokes callbacks registered
 * elsewhere. Two channel shapes:
 *
 *  (1) Field-backed observer (Phase 1):
 *      onUpdate(cb) { this.callbacks.add(cb); }            // registrar
 *      triggerUpdate() { for (cb of this.callbacks) cb(); } // dispatcher
 *      scene.onUpdate(this.triggerRender)                  // registration
 *      → synthesize triggerUpdate → triggerRender
 *
 *  (2) String-keyed EventEmitter (Phase 2, ./event-emitter-synthesizer):
 *      this.on('mount', function onmount(){...})           // registration
 *      fn.emit('mount', this)                              // dispatch
 *      → synthesize (method containing emit('mount')) → onmount
 *
 * Whole-graph pass after base resolution. High-precision/low-recall by design:
 * named callbacks only; field channels paired by file+field; EventEmitter
 * channels paired by event and receiver, and capped by event fan-out (generic
 * names like 'error' skipped). All synthesized edges are tagged
 * `provenance:'heuristic'`. See docs/design/callback-edge-synthesis.md.
 */
import { createHash } from 'node:crypto';
import type { Edge, Language, Node, NodeKind } from '../types';
import type { QueryBuilder } from '../db/queries';
import type { ResolutionContext } from './types';
import type { GoFuncFieldSynthesis } from '../shared/go-func-field-replay';
import { synthesisProposalKey } from '../shared/synthesis-proposals';
import { isGeneratedFile } from '../extraction/generated-detection';
import { stripCommentsForRegex } from './strip-comments';
import { escapeRegExp, maxOf } from '../utils';
import { C_FN_PTR_PASS, cFnPointerDispatchEdges } from './c-fnptr-synthesizer';
import { cppTemplateArgumentEdges } from './cpp-template-instantiations';
import { goframeEvaluator, goframeRouteEdges } from './goframe-synthesizer';
import { GO_FUNC_FIELD_PASS, goFuncFieldEdges } from './go-func-field-synthesizer';
import { FIELD_CHANNEL_PASS, fieldChannelEdges, isFieldChannelName, MAX_CALLBACKS_PER_CHANNEL } from './field-channel-synthesizer';
import { GoFuncFieldCapture, type GoFuncFieldProof } from './go-func-field-inputs';
import { goCrossFileMethodContainsEdges, goOwnershipKey, type OwnershipPartition } from './go-method-contains-synthesizer';
import type { GoImplementsPartition } from './go-implements-synthesis';
import type { DerivedRead } from '../shared/resolution-dependencies';
import { expoRouterReturnEdges } from './expo-router-synthesizer';
import { nextLinkEdges, nextProxyEdges } from './next-router-synthesizer';
import { CONST_ALIAS_PASS, constAliasEdges, hasConstAliasShape } from './const-alias-synthesizer';
import { nextRouteForFile } from './frameworks/nextjs';
import { NEXT_PROXY_FILE } from './frameworks/next-proxy';
import { REACT_ROUTER_LINK_PASS, reactRouterLinkEdges } from './react-router-synthesizer';
import { REACT_RENDER_PASS, reactRenderEdges } from './react-render-synthesizer';
import { tanstackLinkEdges } from './tanstack-router-synthesizer';
import { vueRouterLinkEdges } from './vue-router-synthesizer';
import { VUEX_DISPATCH_PASS, vuexDispatchEdges } from './vuex-dispatch-synthesizer';
import { angularTemplateEdges } from './angular-template-synthesizer';
import { svelteKitLinkEdges, svelteKitPageComponentEdges } from './sveltekit-synthesizer';
import { createYielder, type MaybeYield } from './cooperative-yield';
import { crossTierEdges, hasCrossTierPattern, hasTestRequestPattern, testRequestEdges, TIER_PASS } from './tier-synthesizer';
import {
  createSynthesisAdmissionCapture, GIN_DISPATCH_RE, LARAVEL_EVENT_DISPATCH, LARAVEL_PHP_EXT,
  SIDEKIQ_DISPATCH_GATE, SIDEKIQ_RB_EXT,
} from '../shared/scoped-synthesis-admission';
import {
  createJsxSynthesisReads, JSX_SYNTHESIS_BOUNDARY, JSX_SYNTHESIS_CANDIDATE, JSX_SYNTHESIS_PAIR,
  JSX_SYNTHESIS_PASS, JSX_SYNTHESIS_RECEIPT, type JsxSynthesisScope,
} from '../shared/scoped-jsx-synthesis';
import { SYNTHESIS_MEMBER, SYNTHESIS_MEMBERSHIP, type SynthesisInputFile } from '../shared/scoped-synthesis-membership';
import { SynthesisReads } from './synthesis-reads';
import { hasTauriPattern, tauriEdges } from './tauri-synthesizer';
import { enclosingFn, makeLineAt, releaseLineAtTexts } from './synth-utils';
import { compareSynthesisPaths, EMITTER_PASS, eventEmitterEdges } from './event-emitter-synthesizer';
import {
  recordSynthPassGate, runSynthPassEvaluator, synthPassEvaluators,
  type CapturedView, type SynthesisEmit, type SynthPassCapture, type SynthPassEnvironment, type SynthPassEvaluator, type SynthPassRun,
} from './synthesis-pass-evaluators';
import { DOMAIN_PARTITION, SYNTH_PASS_BOUNDARY } from './synthesis-pass-constants';
import {
  emitInOrder, keyedEmitter, pairTie, PARTITIONED_PASS_VERSION, storedKeys, uncapturedEdges, yieldEvery, type KeyedProposal,
} from './synthesis-partitions';
import { requirePatch } from '../shared/replay-patch-proof';
import { resolveImportPath } from './import-resolver';
import { cppSpecializationArguments, crossesCodeBoundary, goRefQualification, isManualMockHiddenFrom, isManualMockPath, jsCodeBindsName } from './name-matcher';
import { goStdlibMethods } from './go-stdlib-methods';
import { GO_EXPORTED_NAME, goMethodKey, IFACE_OVERRIDE_PASS, interfaceOverrideEdges,
  interfaceOverrideGate, isGoEmbedding } from './interface-override-synthesis';
import { objectRegistryEdges, OBJECT_REGISTRY_PASS } from './object-registry-synthesizer';
import { declaredComponent, exportedComponent, lazyValueModules, wrappedComponentName } from './frameworks/react';
import { jsxCode } from './jsx-code';
import { isTestPath } from '../search/query-utils';
import { isStoredOverSourceLimit, withoutLongRuns } from '../file-limits';
import { nodesNamed } from './nodes-around';
import { countSyncWork } from '../shared/sync-record';

export { MAX_CALLBACKS_PER_CHANNEL } from './field-channel-synthesizer';
const EVENT_FANOUT_CAP = 6; // skip events with more handlers/dispatchers than this (too generic without type info)

const FLUTTER_SETSTATE_RE = /\bsetState\s*\(/; // Flutter: setState((){…}) / this.setState
const JS_FAMILY = ['typescript', 'javascript', 'tsx', 'jsx'];
/** The languages that can write JSX: not TypeScript's `.ts` files. */
const JSX_FAMILY = ['tsx', 'jsx', 'javascript'];
// A tag's name ends at whitespace, `/` or `>`, or at the `<` of the type
// arguments a generic component's tag passes: `<PaginatedList<Document>
// items={…} />` renders PaginatedList. The lookahead leaves that `<` to open
// the next match, which `opensTag` reads as a type argument, not a tag.
const JSX_TAG_RE = /<([A-Z][A-Za-z0-9_]*)(?=[\s/><])/g;
const MAX_JSX_CHILDREN = 30;
// A wrapper around a component — `styled(ActionButton)`, `memo(Button)`,
// `forwardRef(Render)` — renders it without a tag (`wrappedComponentName`).
const WRAPPER_CALL_RE = /\b(?:styled|memo|forwardRef)\s*\(\s*[A-Z]/;
// Vue SFC templates: kebab-case child components (<el-button> → ElButton) and
// event bindings (@click="fn" / v-on:click="fn"). PascalCase children (<VPNav/>)
// are already caught by JSX_TAG_RE via the SFC component node.
const VUE_KEBAB_RE = /<([a-z][a-z0-9]*(?:-[a-z0-9]+)+)[\s/>]/g;
// PascalCase component tags — `<MediaCard ...>`, `<NavBar/>`. HTML elements are
// lowercase, so an uppercase-initial tag is a component usage; built-ins
// (`<NuxtLink>`, `<Transition>`) simply resolve to nothing and emit no edge.
const VUE_PASCAL_RE = /<([A-Z][A-Za-z0-9]*)[\s/>]/g;
const VUE_HANDLER_RE = /(?:@|v-on:)([a-zA-Z][\w-]*)(?:\.[\w]+)*\s*=\s*"([^"]+)"/g;
// Composable/hook destructure: `const { close: closeSidebar } = useSidebarControl()`.
// Captures the destructure body + the called composable; only `use*` calls qualify.
const VUE_DESTRUCTURE_RE = /(?:const|let|var)\s*\{([^}]+)\}\s*=\s*(\w+)\s*\(/g;

// Closure-collection dynamic dispatch (language-agnostic, Swift-first). A method
// appends a closure to a collection property; another method iterates that
// property *invoking each element* (`coll.forEach { $0() }` / `{ it() }`). The
// element-invoke (`$0(` / `it(`) PROVES the collection holds closures, so pairing
// a dispatcher to same-named registrars (`.append`/`.add`/`.push`/`.insert`,
// incl. Swift `prop.write { $0.append }`) is high-precision. Cross-file/class by
// design: Alamofire appends in `DataRequest.validate` but iterates in the base
// `Request.didCompleteTask` — neither same-file nor same-class pairing reaches it.
const CC_DISPATCH_RE = /(\w+)\.forEach\s*\{\s*(?:\$0|it)\s*\(/g;
const CC_APPEND_WRITE_RE = /(\w+)\.write\s*\{\s*\$0(?:\.(\w+))?\.(?:append|add|push|insert)\s*\(/g;
const CC_APPEND_DIRECT_RE = /(\w+)\.(?:append|add|push|insert)\s*\(/g;
const CC_FANOUT_CAP = 8; // skip a field name with more dispatchers/registrars than this (too generic to pair confidently)
// The dispatcher gate — `{ $0( ` / `{ it( ` element-invocation — is Swift/Kotlin
// trailing-closure syntax, so ONLY those languages can ever contribute a
// dispatcher, and a cross-language registrar pairing (a JS `.push(` against a
// Swift dispatcher's field name) would be a wrong edge, not a missed one.
// Gating both sides here isn't just precision: `.push(`/`.add(` is everywhere
// in JS/PHP, so an ungated scan slices + regexes nearly every function on repos
// where the pass cannot emit a single edge — on a 12k-file PHP/JS app that was
// 20+ minutes of the "Resolving refs" tail and a #850 watchdog kill (#1235).
const CC_LANGUAGES = new Set(['swift', 'kotlin']);

function kebabToPascal(s: string): string {
  return s.split('-').map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join('');
}

/**
 * Nuxt auto-import name for a component, derived from its path UNDER `components/`:
 * `components/media/Card.vue` → `MediaCard`, `components/base/foo/Bar.vue` →
 * `BaseFooBar`. Each directory segment and the filename is PascalCased and
 * concatenated; a directory whose PascalCase name prefixes the next segment is
 * collapsed (Nuxt's de-dup: `base/BaseButton.vue` → `BaseButton`, not
 * `BaseBaseButton`). Returns null for a flat component (`components/NavBar.vue`)
 * — its node is already named by basename, so a direct tag match finds it.
 */
function nuxtComponentName(filePath: string): string | null {
  const marker = filePath.lastIndexOf('components/');
  if (marker === -1) return null;
  const rel = filePath.slice(marker + 'components/'.length).replace(/\.(vue|ts|tsx|js|jsx)$/i, '');
  const segs = rel.split('/').filter(Boolean).map(kebabToPascal);
  if (segs.length < 2) return null;
  const out: string[] = [];
  for (const s of segs) {
    const prev = out[out.length - 1];
    if (prev && s.startsWith(prev)) out[out.length - 1] = s;
    else out.push(s);
  }
  return out.join('');
}

// Passes call sliceLines once per node, so splitting the whole file each
// time is quadratic in a file's node count. Keep the last file's lines.
let sliceLinesSource: string | null = null;
let sliceLinesSplit: string[] = [];
function sliceLines(content: string, startLine?: number, endLine?: number): string | null {
  if (!startLine || !endLine) return null;
  if (content !== sliceLinesSource) {
    sliceLinesSource = content;
    sliceLinesSplit = content.split('\n');
  }
  return sliceLinesSplit.slice(startLine - 1, endLine).join('\n');
}

// `src.slice(0, idx).split('\n').length` per match is quadratic in a file's
// match count. The newline index is built once per text, and the last text's
// index is kept.
let lineOfSource: string | null = null;
let lineOfIndex: (idx: number) => number = () => 1;
function lineOf(src: string, idx: number): number {
  if (src !== lineOfSource) {
    lineOfSource = src;
    lineOfIndex = makeLineAt(src, 1);
  }
  return lineOfIndex(idx);
}

/** Forget the last file sliceLines and lineOf keep, once a synthesis run is over. */
function releaseLineCaches(): void {
  sliceLinesSource = null;
  sliceLinesSplit = [];
  lineOfSource = null;
  lineOfIndex = () => 1;
  releaseLineAtTexts();
}

/** The node kinds a closure collection is dispatched or filled in. */
const CC_KINDS: readonly NodeKind[] = ['method', 'function'];

export const CLOSURE_COLL_PASS = 'closureCollEdges';

function isClosureCollNode(node: Pick<Node, 'kind' | 'language'>): boolean {
  return (node.kind === 'method' || node.kind === 'function') && CC_LANGUAGES.has(node.language);
}

/** One method's closure-collection sites by field: its first dispatch (line, and offset in its own lines) and its first append line. */
interface ClosureSites {
  readonly dispatches: ReadonlyMap<string, { readonly line: number; readonly offset: number }>;
  readonly appends: ReadonlyMap<string, number>;
}

/**
 * A Swift/Kotlin method or function's dispatch sites (the element-invoke gate:
 * a `.forEach` that does NOT invoke its element is ignored) and append sites
 * (both forms), read from its own lines of `content`; null when it has none.
 */
function closureSites(m: Node, content: string | null): ClosureSites | null {
  const src = content && sliceLines(content, m.startLine, m.endLine);
  if (!src) return null;
  const hasForEach = src.includes('.forEach');
  const hasAppend = src.includes('.append(') || src.includes('.add(') || src.includes('.push(') || src.includes('.insert(');
  if (!hasForEach && !hasAppend) return null;
  const lineAt = makeLineAt(src, m.startLine ?? 1);
  const dispatches = new Map<string, { line: number; offset: number }>();
  const appends = new Map<string, number>();
  if (hasForEach) {
    CC_DISPATCH_RE.lastIndex = 0;
    let d: RegExpExecArray | null;
    while ((d = CC_DISPATCH_RE.exec(src))) {
      if (!dispatches.has(d[1]!)) dispatches.set(d[1]!, { line: lineAt(d.index), offset: d.index });
    }
  }
  const addReg = (field: string | undefined, index: number) => {
    if (!field || /^\d+$/.test(field)) return; // `$0.append` mis-captures the `0`; the write-RE owns that field
    if (!appends.has(field)) appends.set(field, lineAt(index));
  };
  if (hasAppend) {
    CC_APPEND_WRITE_RE.lastIndex = 0;
    let w: RegExpExecArray | null;
    while ((w = CC_APPEND_WRITE_RE.exec(src))) addReg(w[2] || w[1], w.index); // nested `$0.streams` else the `.write` receiver
    CC_APPEND_DIRECT_RE.lastIndex = 0;
    let a: RegExpExecArray | null;
    while ((a = CC_APPEND_DIRECT_RE.exec(src))) addReg(a[1], a.index);
  }
  return dispatches.size || appends.size ? { dispatches, appends } : null;
}

/**
 * The files that hold each field's sites among `nodes`, and whether a dispatcher
 * of the field is among them (only `field`'s, when named). Called with no
 * partition active: it finds partitions and their members, and records nothing.
 */
async function closureFieldFiles(
  ctx: ResolutionContext, nodes: Iterable<Node>, onYield: MaybeYield, field?: string,
): Promise<Map<string, { files: Set<string>; dispatched: boolean }>> {
  const byField = new Map<string, { files: Set<string>; dispatched: boolean }>();
  const entry = (name: string) => {
    let found = byField.get(name);
    if (!found) byField.set(name, found = { files: new Set(), dispatched: false });
    return found;
  };
  // Slices every Swift/Kotlin method/function's source (no cheap name-gate), so
  // on a repo with a huge file this is the heaviest synthesis scan: yield so it
  // can't wedge the #850 watchdog on its own (#1091, #1235).
  const pause = yieldEvery(onYield, 127);
  for (const m of nodes) {
    const paused = pause();
    if (paused) await paused;
    if (!isClosureCollNode(m)) continue;
    const sites = closureSites(m, ctx.readFile(m.filePath));
    if (!sites) continue;
    for (const name of sites.dispatches.keys()) {
      if (field !== undefined && name !== field) continue;
      const found = entry(name);
      found.files.add(m.filePath);
      found.dispatched = true;
    }
    for (const name of sites.appends.keys()) if (field === undefined || name === field) entry(name).files.add(m.filePath);
  }
  return byField;
}

/** The Swift/Kotlin methods and functions of `files`. */
function* closureNodesOf(ctx: ResolutionContext, files: Iterable<string>): IterableIterator<Node> {
  for (const file of files) for (const m of ctx.getNodesInFile(file)) if (isClosureCollNode(m)) yield m;
}

/**
 * One field's proposals (the pass's partition): each dispatcher of the field onto
 * each registrar of it, from the Swift/Kotlin methods of `files`, the files that
 * hold the field's sites. Reads each file's text and nodes, so the partition
 * records exactly its members. Each proposal's order key is (dispatcher's file,
 * dispatch offset in the dispatcher, pair), so a pair two fields propose keeps
 * the field whose dispatch comes first in the dispatcher: the key is stable while
 * the dispatcher's file is unchanged, and every field the dispatcher's file holds
 * reads that file.
 */
function closureFieldProposals(ctx: ResolutionContext, field: string, files: Iterable<string>): KeyedProposal[] {
  const disps: Array<{ node: Node; line: number; offset: number }> = [];
  const regs: Array<{ node: Node; line: number }> = [];
  for (const file of [...files].sort(compareSynthesisPaths)) {
    const content = ctx.readFile(file);
    for (const m of ctx.getNodesInFile(file)) {
      if (!isClosureCollNode(m)) continue;
      const sites = closureSites(m, content);
      const dispatch = sites?.dispatches.get(field);
      if (dispatch) disps.push({ node: m, ...dispatch });
      const append = sites?.appends.get(field);
      if (append !== undefined) regs.push({ node: m, line: append });
    }
  }
  if (disps.length === 0 || regs.length === 0) return [];
  if (disps.length > CC_FANOUT_CAP || regs.length > CC_FANOUT_CAP) return []; // generic field — can't pair confidently
  const proposals: KeyedProposal[] = [];
  for (const disp of disps) for (const reg of regs) {
    if (disp.node.id === reg.node.id) continue;
    const edge: Edge = {
      source: disp.node.id, target: reg.node.id, kind: 'calls', line: disp.line,
      provenance: 'heuristic',
      metadata: { synthesizedBy: 'closure-collection', field, registeredAt: `${reg.node.filePath}:${reg.line}` },
    };
    proposals.push({ partition: field, edge, file: disp.node.filePath, offset: disp.offset, tie: pairTie(edge) });
  }
  return proposals;
}

async function closureFieldPartition(
  view: CapturedView, field: string, files: Iterable<string>, out: KeyedProposal[], onYield: MaybeYield,
): Promise<void> {
  out.push(...view.reads.inPartition(field, () => closureFieldProposals(view.ctx, field, files)));
  const paused = onYield();
  if (paused) await paused;
}

/**
 * Closure-collection dispatch: dispatcher iterates a closure-collection property
 * invoking each element; registrar appends a closure to the same-named property.
 * Emits dispatcher → registrar so a flow reaches the registration site (where the
 * appended closure's body — and its callers — live). High-precision: the
 * dispatcher's element-invoke is the gate (a `.forEach` that does NOT invoke its
 * element is ignored), so a repo with no closure-collection dispatch yields zero
 * edges regardless of how many `.append`/`.push` sites it has.
 *
 * Pairs globally by field name (cross-file/class is required — see Alamofire's
 * base-class `Request.didCompleteTask` iterating `validators` appended by the
 * subclass `DataRequest.validate`), bounded by a fan-out cap so a generic field
 * name shared across unrelated classes can't fan out into noise.
 *
 * Partitioned by field (INFRA-6812 R9, D6): a field with a dispatcher is a
 * partition, whose reads are the text and nodes of the files that hold its
 * sites. The domain (every Swift/Kotlin method and function) is read in
 * `DOMAIN_PARTITION` as its `language-kind` keys only. A scoped sync re-runs a
 * field from its stored files plus the changed files; `candidates` are the fields
 * a changed file dispatches or appends; a field that gains its first dispatcher
 * finds its members with one scan of the domain.
 */
export function closureCollEvaluator(): SynthPassEvaluator {
  const domain = (queries: QueryBuilder) => queries.iterateNodesByKindIn(CC_KINDS, [...CC_LANGUAGES]);
  return {
    pass: CLOSURE_COLL_PASS, boundary: SYNTH_PASS_BOUNDARY, version: PARTITIONED_PASS_VERSION,
    async evaluateAll(view, emit, onYield) {
      const nodes = view.reads.inPartition(DOMAIN_PARTITION, () => domain(view.queries));
      const out: KeyedProposal[] = [];
      for (const [field, { files, dispatched }] of await closureFieldFiles(view.ctx, nodes, onYield)) {
        if (dispatched) await closureFieldPartition(view, field, files, out, onYield);
      }
      emitInOrder(emit, out);
    },
    partitioner: {
      candidates(change, view) {
        const fields = new Set<string>();
        for (const file of change.changedFiles) {
          let content: string | null | undefined;
          for (const m of closureNodesOf(view.ctx, [file])) {
            content ??= view.ctx.readFile(file);
            const sites = closureSites(m, content);
            for (const field of sites?.dispatches.keys() ?? []) fields.add(field);
            for (const field of sites?.appends.keys() ?? []) fields.add(field);
          }
        }
        return fields;
      },
      async evaluate(selection, view, emit, onYield) {
        const changed = await closureFieldFiles(view.ctx, closureNodesOf(view.ctx, selection.change.changedFiles), onYield);
        const out: KeyedProposal[] = [];
        for (const field of [...selection.partitions].sort()) {
          const now = changed.get(field);
          const stored = storedKeys(selection.priorReads(field), 'source');
          // A field with stored reads had a dispatcher when it last ran, so its
          // stored files are all its members then; one with none had no
          // dispatcher, so only a changed file can give it one, and then its
          // members are found in the domain.
          const members = stored.length
            ? (await closureFieldFiles(view.ctx, closureNodesOf(view.ctx, stored), onYield, field)).get(field)
            : now?.dispatched ? (await closureFieldFiles(view.ctx, domain(view.queries), onYield, field)).get(field) : undefined;
          const files = new Set([...members?.files ?? [], ...now?.files ?? []]);
          // With no dispatcher left the field proposes nothing and reads nothing.
          if (!members?.dispatched && !now?.dispatched) continue;
          await closureFieldPartition(view, field, files, out, onYield);
        }
        emitInOrder(emit, out);
      },
    },
  };
}

async function closureCollectionEdges(queries: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  return uncapturedEdges(closureCollEvaluator(), queries, ctx, onYield);
}

/**
 * Phase 4b: Flutter setState → build (the Dart analog of react-render). In a
 * StatefulWidget's State class, `setState(() {…})` re-runs `build(context)`, but
 * that hop is framework-internal (Flutter calls build), so a flow like
 * "onPressed → _increment → setState → rebuilt UI" dead-ends at setState. Bridge
 * it: for each Dart class with a `build` method, link every sibling method whose
 * body calls `setState(` → `build`. The setState gate + `.dart` file keep this to
 * Flutter State classes. Over-approximation accepted (reachability-correct).
 */
async function flutterBuildEdges(queries: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  const edges: Edge[] = [];
  let scanned255 = 0;
  for (const id of flutterBuildDomain(queries)) {
    if ((++scanned255 & 63) === 0) await onYield();
    for (const edge of flutterBuildClassEdges(id, queries, ctx)) edges.push(edge);
  }
  return edges;
}

/**
 * The classes flutterEdges looks at, by id, in the pass's order: its domain. The
 * partitioner (INFRA-6812 R9, D6, PR c4) keeps one partition per class.
 */
export function flutterBuildDomain(queries: QueryBuilder): string[] {
  const ids: string[] = [];
  for (const cls of queries.iterateNodesByKindIn('class', ['dart'])) ids.push(cls.id);
  return ids;
}

/** flutterEdges for one class: each sibling method whose body calls `setState(` → the class's `build`. */
export function flutterBuildClassEdges(classId: string, queries: QueryBuilder, ctx: ResolutionContext): Edge[] {
  const edges: Edge[] = [];
  const cls = queries.getNodeById(classId);
  if (!cls) return edges;
  const children = queries.getOutgoingEdges(cls.id, ['contains'])
    .map((e) => queries.getNodeById(e.target))
    .filter((n): n is Node => !!n && n.kind === 'method');
  const build = children.find((n) => n.name === 'build');
  if (!build || !build.filePath.endsWith('.dart')) return edges;
  const seen = new Set<string>();
  for (const m of children) {
    if (edges.length >= MAX_CALLBACKS_PER_CHANNEL) break;
    if (m.id === build.id) continue;
    const content = ctx.readFile(m.filePath);
    const src = content && sliceLines(content, m.startLine, m.endLine);
    if (!src || !FLUTTER_SETSTATE_RE.test(src)) continue;
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    edges.push({
      source: m.id, target: build.id, kind: 'calls', line: m.startLine,
      provenance: 'heuristic',
      metadata: { synthesizedBy: 'flutter-build', via: 'setState', registeredAt: `${build.filePath}:${build.startLine}` },
    });
  }
  return edges;
}

/**
 * Reactive ArkUI property decorators: assigning a property carrying one of
 * these re-runs the owning struct's `build()`. Covers both state models —
 * V1 (`@Component`: State/Prop/Link/Provide/Consume/Storage*) and V2
 * (`@ComponentV2`: Local/Provider/Consumer; `@Param` is read-only in V2 so
 * the assignment gate never fires on it, and `@Trace` lives on `@ObservedV2`
 * data classes, not struct properties).
 */
const ARKUI_REACTIVE_DECORATORS = new Set([
  'State', 'Prop', 'Link', 'Provide', 'Consume', 'StorageLink', 'StorageProp',
  'LocalStorageLink', 'LocalStorageProp', 'ObjectLink',
  'Local', 'Provider', 'Consumer',
]);

/** ArkUI-observed array mutators — `this.todos.push(x)` re-renders like an assignment. */
const ARKUI_ARRAY_MUTATORS = 'push|pop|shift|unshift|splice|sort|reverse|fill';

/**
 * Phase 4b-ets: ArkUI state → build (the ArkTS analog of react-render /
 * flutter-build). Assigning a reactive-decorated property (`@State count`,
 * `@Link selected`, …) re-runs the `@Component struct`'s `build()`, but that
 * hop is framework-internal — no static edge — so "onClick → markAllDone →
 * this.todos = […] → rebuilt list" dead-ends at the assignment. Bridge it:
 * for each arkts struct with a `build()` method and at least one reactive
 * property, link every sibling method whose body ASSIGNS (or array-mutates)
 * one of those properties → `build`. Assignment-gated on the struct's OWN
 * reactive property names — a method that merely reads state, or a struct
 * with no reactive properties, gets nothing (this is the precision line the
 * all-sibling-methods design would erase).
 */
async function arkuiStateBuildEdges(queries: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  const edges: Edge[] = [];
  let scanned255 = 0;
  for (const id of arkuiStateBuildDomain(queries)) {
    if ((++scanned255 & 63) === 0) await onYield();
    for (const edge of arkuiStateBuildStructEdges(id, queries, ctx)) edges.push(edge);
  }
  return edges;
}

/**
 * The ArkTS structs arkuiStateEdges looks at, by id, in the pass's order: its
 * domain. The partitioner (INFRA-6812 R9, D6, PR c4) keeps one partition per struct.
 */
export function arkuiStateBuildDomain(queries: QueryBuilder): string[] {
  const ids: string[] = [];
  for (const struct of queries.iterateNodesByKindIn('struct', ['arkts'])) ids.push(struct.id);
  return ids;
}

/** arkuiStateEdges for one struct: each sibling method that assigns a reactive property → the struct's `build`. */
export function arkuiStateBuildStructEdges(structId: string, queries: QueryBuilder, ctx: ResolutionContext): Edge[] {
  const edges: Edge[] = [];
  const struct = queries.getNodeById(structId);
  if (!struct) return edges;
  const children = queries.getOutgoingEdges(struct.id, ['contains'])
    .map((e) => queries.getNodeById(e.target))
    .filter((n): n is Node => !!n);
  const build = children.find((n) => n.kind === 'method' && n.name === 'build');
  if (!build) return edges;
  const reactiveProps = children.filter(
    (n) => n.kind === 'property' && (n.decorators ?? []).some((d) => ARKUI_REACTIVE_DECORATORS.has(d))
  );
  if (reactiveProps.length === 0) return edges;
  const propAlternation = reactiveProps
    .map((p) => p.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  // `this.count = …` / `+=` / `++` / `--` / `this.todos.push(…)`. The
  // `=(?!=)` keeps `this.done == x` comparisons out.
  const mutationRe = new RegExp(
    `this\\.(?:${propAlternation})\\s*(?:=(?!=)|\\+\\+|--|[+\\-*/%&|^]=|\\.(?:${ARKUI_ARRAY_MUTATORS})\\s*\\()`
  );
  const seen = new Set<string>();
  for (const m of children) {
    if (edges.length >= MAX_CALLBACKS_PER_CHANNEL) break;
    if (m.kind !== 'method' || m.id === build.id) continue;
    const content = ctx.readFile(m.filePath);
    const src = content && sliceLines(content, m.startLine, m.endLine);
    if (!src || !mutationRe.test(stripCommentsForRegex(src, 'typescript'))) continue;
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    edges.push({
      source: m.id, target: build.id, kind: 'calls', line: m.startLine,
      provenance: 'heuristic',
      metadata: { synthesizedBy: 'arkui-state', via: 'state assignment', registeredAt: `${build.filePath}:${build.startLine}` },
    });
  }
  return edges;
}

/**
 * A channel pass's site (INFRA-6812 R9, D6, PR c4): one place in one file that
 * joins a channel (an event type, a request type, a callback, a bucket). `key`
 * names the channel; a channel pass keeps one partition per key.
 */
export interface ChannelSite {
  key: string;
  file: string;
  offset: number;
}

/** One edge of a channel, with the file and offset of the site the pass's own order sorts it by. */
export interface ChannelEdge {
  edge: Edge;
  file: string;
  offset: number;
}

/** A channel's sites in one of its files, in the file's order. */
export type ChannelSitesOf<S extends ChannelSite> = (file: string, key: string) => readonly S[];

/**
 * A channel pass over its whole domain: each file scanned once, its sites
 * grouped by channel, then each channel's edges from that channel's files
 * (in domain order), merged by {@link mergeChannelEdges}.
 */
async function channelPassEdges<S extends ChannelSite>(
  files: readonly string[],
  scan: (file: string) => readonly S[],
  channel: (key: string, keyFiles: readonly string[], sitesOf: ChannelSitesOf<S>) => readonly ChannelEdge[],
  onYield: MaybeYield,
): Promise<Edge[]> {
  const byFile = new Map<string, Map<string, S[]>>();
  const keyFiles = new Map<string, string[]>();
  let scanned = 0;
  for (const file of files) {
    if ((++scanned & 15) === 0) await onYield();
    for (const site of scan(file)) {
      let byKey = byFile.get(file);
      if (!byKey) byFile.set(file, (byKey = new Map()));
      const sites = byKey.get(site.key);
      if (sites) sites.push(site);
      else {
        byKey.set(site.key, [site]);
        const known = keyFiles.get(site.key);
        if (known) known.push(file);
        else keyFiles.set(site.key, [file]);
      }
    }
  }
  const sitesOf: ChannelSitesOf<S> = (file, key) => byFile.get(file)?.get(key) ?? [];
  const channels: (readonly ChannelEdge[])[] = [];
  for (const [key, inFiles] of keyFiles) {
    if ((++scanned & 15) === 0) await onYield();
    channels.push(channel(key, inFiles, sitesOf));
  }
  return mergeChannelEdges(files, channels);
}

/**
 * Channel edges in the pass's own order: by the ordering site's file (in
 * `files` order), then its offset; the sort is stable, so one site's edges keep
 * their channel's order. The first edge of each (source, target) pair is kept,
 * as the pass's run-wide `seen` set kept it.
 */
function mergeChannelEdges(files: readonly string[], channels: readonly (readonly ChannelEdge[])[]): Edge[] {
  const rank = new Map<string, number>();
  files.forEach((file, i) => rank.set(file, i));
  const ordered: ChannelEdge[] = [];
  for (const channel of channels) for (const e of channel) ordered.push(e);
  ordered.sort((a, b) => rank.get(a.file)! - rank.get(b.file)! || a.offset - b.offset);
  const edges: Edge[] = [];
  const seen = new Set<string>();
  for (const { edge } of ordered) {
    const pair = `${edge.source}>${edge.target}`;
    if (seen.has(pair)) continue;
    seen.add(pair);
    edges.push(edge);
  }
  return edges;
}

/** A channel's sites in `file`, from a fresh scan of that file. */
function channelSitesOf<S extends ChannelSite>(scan: (file: string) => readonly S[]): ChannelSitesOf<S> {
  return (file, key) => scan(file).filter((site) => site.key === key);
}

/** Emit/subscribe call sites of HarmonyOS's `@ohos.events.emitter` bus. */
const ARKUI_EMITTER_CALL_RE = /\bemitter\s*\.\s*(emit|on|once)\s*\(\s*([A-Za-z_$][\w$.]*|\{[^)]{0,120}?\beventId\s*:\s*[^,}]+[^)]*?\})/g;

/** Cap per event bucket — a generic key with many parties is dynamic routing, not a static pair. */
const ARKUI_EMITTER_FANOUT_CAP = 8;

/**
 * Phase 4b-ets2: HarmonyOS `@ohos.events.emitter` bridge. The cross-component
 * bus — `emitter.emit(eventId)` fires `emitter.on(eventId, cb)` — is
 * framework-internal, so an order flow riding it (OrangeShopping's
 * add-to-cart) dead-ends at the emit. Link emit-site enclosing
 * function/method → on/once-site enclosing function/method when both
 * reference the SAME statically-recoverable event key.
 *
 * Key recovery, per call site (comment-stripped enclosing-file source): the
 * first argument is an `{ eventId: K }` literal, a `Names.Dotted` constant, or
 * a local whose same-file declaration is `new EventsId(K)` / `= K` — chase one
 * level. Precision scoping learned from the samples monorepo (thousands of
 * unrelated samples, most using eventId 1): NUMERIC keys pair within the same
 * FILE only; NAMED keys pair within the same workspace module directory (or
 * the whole project when it declares no modules — the single-app case), both
 * behind a fan-out cap. Inline `on(id, (e) => {…})` arrows need no special
 * handling — their bodies' calls already attribute to the registering method,
 * so targeting that method keeps the chain connected.
 */
async function arkuiEmitterEdges(ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  const moduleDirs = arkuiEmitterModuleDirs(ctx);
  return channelPassEdges(
    arkuiEmitterDomain(ctx),
    (file) => arkuiEmitterSites(file, ctx, moduleDirs),
    (key, files, sitesOf) => arkuiEmitterBucketEdges(key, files, ctx, moduleDirs, sitesOf),
    onYield,
  );
}

/** An emit, on or once site of the emitter bus, keyed by its bucket (`num:<file>:<id>` or `name:<scope>:<name>`). */
export interface ArkuiEmitterSite extends ChannelSite {
  verb: string;
  nodeId: string;
  line: number;
}

/** The `.ets` files arkuiEmitter reads, in path order: its domain. */
export function arkuiEmitterDomain(ctx: ResolutionContext): string[] {
  return ctx.getAllFiles().filter((file) => file.endsWith('.ets'));
}

/** The workspace module directories, longest first: the scope of a named bucket. A domain read. */
export function arkuiEmitterModuleDirs(ctx: ResolutionContext): string[] {
  const ws = ctx.getWorkspacePackages?.();
  return ws ? [...new Set(ws.byName.values())].sort((a, b) => b.length - a.length) : [];
}

/** arkuiEmitter's sites in one `.ets` file, each with its bucket key. */
export function arkuiEmitterSites(file: string, ctx: ResolutionContext, moduleDirs: readonly string[]): ArkuiEmitterSite[] {
  const sites: ArkuiEmitterSite[] = [];
  const content = ctx.readFile(file);
  if (!content || !content.includes('emitter.')) return sites;
  const moduleScope = (): string => {
    for (const dir of moduleDirs) {
      if (file === dir || file.startsWith(dir + '/')) return dir;
    }
    return '';
  };
  const safe = stripCommentsForRegex(content, 'typescript');
  const nodes = ctx.getNodesInFile(file)
    .filter((n) => n.kind === 'method' || n.kind === 'function');

  ARKUI_EMITTER_CALL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ARKUI_EMITTER_CALL_RE.exec(safe))) {
    const verb = m[1]!;
    const arg = m[2]!.trim();
    const line = lineOf(safe, m.index);
    const encl = nodes
      .filter((n) => n.startLine <= line && n.endLine >= line)
      .sort((a, b) => (a.endLine - a.startLine) - (b.endLine - b.startLine))[0];
    if (!encl) continue;

    // Recover the event key from the first argument.
    let key: string | null = null;
    const idLit = arg.startsWith('{') ? arg.match(/\beventId\s*:\s*([\w$.]+)/)?.[1] : undefined;
    const token = idLit ?? arg;
    if (token !== undefined) {
      if (/^\d+$/.test(token)) {
        key = `num:${file}:${token}`; // numeric: same-file only
      } else if (token.includes('.')) {
        key = `name:${moduleScope()}:${token}`;
      } else {
        // Local variable — chase its same-file declaration one level:
        // `let x = new EventsId(K)` / `const x = K`.
        const declRe = new RegExp(
          `\\b${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b\\s*(?::[^=\\n]+)?=\\s*(?:new\\s+[\\w$.]+\\(\\s*([^)\\n]+?)\\s*\\)|([\\w$.]+))`
        );
        const decl = safe.match(declRe);
        const inner = (decl?.[1] ?? decl?.[2])?.trim();
        if (inner && /^\d+$/.test(inner)) key = `num:${file}:${inner}`;
        else if (inner && /^[\w$.]+$/.test(inner)) key = `name:${moduleScope()}:${inner}`;
      }
    }
    if (!key) continue;
    sites.push({ key, file, offset: m.index, verb, nodeId: encl.id, line });
  }
  return sites;
}

/**
 * arkuiEmitter for one bucket: each emit site's method → each on/once site's
 * method, from the bucket's sites in `files` (in path order). Each edge is
 * ordered by its own emit site. Two buckets can give the same pair (one method
 * emits both, one method subscribes to both); both emit sites are then in the
 * source method's file, so the earlier of them keeps the pair, and a scoped
 * re-run of one bucket orders it by the site's offset alone.
 */
export function arkuiEmitterBucketEdges(
  key: string,
  files: readonly string[],
  ctx: ResolutionContext,
  moduleDirs: readonly string[],
  sitesOf: ChannelSitesOf<ArkuiEmitterSite> = channelSitesOf((file) => arkuiEmitterSites(file, ctx, moduleDirs)),
): ChannelEdge[] {
  const emitSites: ArkuiEmitterSite[] = [];
  const handlerSites: ArkuiEmitterSite[] = [];
  for (const file of new Set(files)) {
    for (const site of sitesOf(file, key)) (site.verb === 'emit' ? emitSites : handlerSites).push(site);
  }
  const edges: ChannelEdge[] = [];
  const first = emitSites[0];
  if (!first || handlerSites.length === 0) return edges;
  if (emitSites.length > ARKUI_EMITTER_FANOUT_CAP || handlerSites.length > ARKUI_EMITTER_FANOUT_CAP) return edges;
  const eventLabel = key.slice(key.lastIndexOf(':') + 1);
  const seen = new Set<string>();
  for (const e of emitSites) for (const h of handlerSites) {
    if (e.nodeId === h.nodeId) continue;
    const dedupe = `${e.nodeId}>${h.nodeId}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    edges.push({
      edge: {
        source: e.nodeId, target: h.nodeId, kind: 'calls', line: e.line,
        provenance: 'heuristic',
        metadata: { synthesizedBy: 'arkui-emitter', event: eventLabel, registeredAt: `${h.file}:${h.line}` },
      },
      file: e.file,
      offset: e.offset,
    });
  }
  return edges;
}

/** `router.pushUrl({ url: 'pages/Detail' })` / replaceUrl — literal urls only. */
const ARKUI_ROUTER_RE = /\brouter\s*\.\s*(?:pushUrl|replaceUrl)\s*\(\s*\{[^)]{0,200}?\burl\s*:\s*['"]([\w\-./]+)['"]/g;

/**
 * Phase 4b-ets3: HarmonyOS page navigation. `router.pushUrl({ url:
 * 'pages/Detail' })` reaches the `@Entry struct` of
 * `<module>/src/main/ets/pages/Detail.ets`, but the hop is a string — no
 * static edge — so "tap → openDetail → ???" ends at the router call. Bridge
 * literal urls to the page struct: the url resolves against the standard
 * `src/main/ets/` layout (what main_pages.json entries name); candidates
 * prefer the caller's own workspace module (routes are module-scoped), and
 * anything still ambiguous is dropped rather than guessed. Only `@Entry`
 * structs qualify as targets — the decorator is what makes a file a page.
 */
async function arkuiRouterEdges(ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  const edges: Edge[] = [];
  let scannedFiles = 0;
  for (const file of arkuiRouterDomain(ctx)) {
    if ((++scannedFiles & 15) === 0) await onYield();
    for (const edge of arkuiRouterFileEdges(file, ctx)) edges.push(edge);
  }
  return edges;
}

/**
 * The `.ets` files arkuiRoutes reads for `router.` calls, in the pass's order:
 * its domain. The partitioner (INFRA-6812 R9, D6, PR c4) keeps one partition
 * per navigating file.
 */
export function arkuiRouterDomain(ctx: ResolutionContext): string[] {
  return ctx.getAllFiles().filter((file) => file.endsWith('.ets'));
}

/**
 * The indexed files whose path ends with `suffix` (`/src/main/ets/<url>.ets`),
 * found by key: the file nodes named by the suffix's basename, in place of a
 * match over every indexed path. Each file the extractor parsed has a file node
 * named by its basename.
 */
function arkuiRouteTargetFiles(suffix: string, ctx: ResolutionContext): string[] {
  const basename = suffix.slice(suffix.lastIndexOf('/') + 1);
  const files = new Set<string>();
  for (const n of ctx.getNodesByName(basename)) {
    if (n.kind === 'file' && n.filePath.endsWith(suffix)) files.add(n.filePath);
  }
  return [...files];
}

/**
 * arkuiRoutes for one navigating file: each literal `router.pushUrl/replaceUrl`
 * url → the `@Entry` struct of the page it names. Every edge starts at a
 * function of this file, so no other file can emit the same pair.
 */
export function arkuiRouterFileEdges(file: string, ctx: ResolutionContext): Edge[] {
  const edges: Edge[] = [];
  const content = ctx.readFile(file);
  if (!content || !content.includes('router.')) return edges;
  const seen = new Set<string>();
  let moduleDirs: string[] | null = null;
  const moduleScopeOf = (candidate: string): string => {
    if (moduleDirs === null) {
      const ws = ctx.getWorkspacePackages?.();
      moduleDirs = ws ? [...new Set(ws.byName.values())].sort((a, b) => b.length - a.length) : [];
    }
    for (const dir of moduleDirs) {
      if (candidate === dir || candidate.startsWith(dir + '/')) return dir;
    }
    return '';
  };

  const safe = stripCommentsForRegex(content, 'typescript');
  const nodes = ctx.getNodesInFile(file)
    .filter((n) => n.kind === 'method' || n.kind === 'function');

  ARKUI_ROUTER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ARKUI_ROUTER_RE.exec(safe))) {
    const url = m[1]!;
    const line = lineOf(safe, m.index);
    const encl = nodes
      .filter((n) => n.startLine <= line && n.endLine >= line)
      .sort((a, b) => (a.endLine - a.startLine) - (b.endLine - b.startLine))[0];
    if (!encl) continue;

    const suffix = `/src/main/ets/${url}.ets`;
    let candidates = arkuiRouteTargetFiles(suffix, ctx);
    if (candidates.length > 1) {
      const scope = moduleScopeOf(file);
      const sameModule = candidates.filter((f) => moduleScopeOf(f) === scope);
      if (sameModule.length > 0) candidates = sameModule;
    }
    if (candidates.length !== 1) continue; // ambiguous or unresolved — never guess
    if (!ctx.fileExists(candidates[0]!)) continue;

    const page = ctx.getNodesInFile(candidates[0]!).find(
      (n) => n.kind === 'struct' && (n.decorators ?? []).includes('Entry')
    );
    if (!page) continue;

    const key = `${encl.id}>${page.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({
      source: encl.id, target: page.id, kind: 'calls', line,
      provenance: 'heuristic',
      metadata: { synthesizedBy: 'arkui-route', event: url, registeredAt: `${candidates[0]}:${page.startLine}` },
    });
  }
  return edges;
}

/**
 * Phase 4c: C++ virtual override. A call through a base/interface pointer
 * (`db->Get(...)`, `iter->Next()`) dispatches at runtime to a subclass override,
 * but that hop is a vtable indirection — no static call edge — so a flow stops at
 * the abstract base method. Bridge it like react-render: for each C++ class that
 * `extends` a base, link each base method → the subclass method of the same name
 * (the override), so trace/callees from the interface method reach the
 * implementation(s). Over-approximation accepted (reachability-correct); capped
 * per class and gated to C++ to avoid touching other languages' dispatch.
 * An explicit specialization of a member template, which shares the
 * template's name, overrides nothing and is overridden by nothing.
 */
async function cppOverrideEdges(queries: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  const edges: Edge[] = [];
  let scanned255 = 0;
  for (const id of cppOverrideDomain(queries)) {
    if ((++scanned255 & 63) === 0) await onYield();
    for (const edge of cppOverrideClassEdges(id, queries, ctx)) edges.push(edge);
  }
  return edges;
}

/**
 * The C++ classes cppEdges looks at, by id, in the pass's order: its domain. The
 * partitioner (INFRA-6812 R9, D6, PR c4) keeps one partition per subclass.
 */
export function cppOverrideDomain(queries: QueryBuilder): string[] {
  const ids: string[] = [];
  for (const cls of queries.iterateNodesByKindIn('class', ['cpp'])) ids.push(cls.id);
  return ids;
}

/** cppEdges for one class: each base method → the class's method of the same name (the override). */
export function cppOverrideClassEdges(classId: string, queries: QueryBuilder, ctx: ResolutionContext): Edge[] {
  const edges: Edge[] = [];
  const methodsOf = (id: string): Node[] =>
    queries
      .getOutgoingEdges(id, ['contains'])
      .map((e) => queries.getNodeById(e.target))
      .filter((n): n is Node => !!n && n.kind === 'method');
  const overridable = (m: Node): boolean => cppSpecializationArguments(m, ctx) === null;
  const cls = queries.getNodeById(classId);
  if (!cls) return edges;
  const subMethods = methodsOf(cls.id).filter((n) => n.language === 'cpp');
  if (subMethods.length === 0) return edges;
  const seen = new Set<string>();
  for (const ext of queries.getOutgoingEdges(cls.id, ['extends'])) {
    const base = queries.getNodeById(ext.target);
    if (!base || base.language !== 'cpp' || base.id === cls.id) continue;
    const baseMethods = new Map(methodsOf(base.id).filter(overridable).map((m) => [m.name, m]));
    let added = 0;
    for (const m of subMethods) {
      if (added >= MAX_CALLBACKS_PER_CHANNEL) break;
      const bm = baseMethods.get(m.name);
      if (!bm || bm.id === m.id || !overridable(m)) continue;
      const key = `${bm.id}>${m.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({
        source: bm.id,
        target: m.id,
        kind: 'calls',
        line: bm.startLine,
        provenance: 'heuristic',
        metadata: { synthesizedBy: 'cpp-override', via: m.name, registeredAt: `${m.filePath}:${m.startLine}` },
      });
      added++;
    }
  }
  return edges;
}

/**
 * {@link goMethodKey} for a method of a standard-library type: its name, and
 * for an unexported one (`testing.TB`'s `private`) the declaring package,
 * spelled so it is no directory of the project's.
 */
function goStdlibMethodKey(importPath: string | null, name: string): string {
  return GO_EXPORTED_NAME.test(name) ? name : `std:${importPath ?? ''}\0${name}`;
}
/** What a Go type has, or an interface asks for. */
interface GoMethodNames {
  /**
   * Its methods by {@link goMethodKey}: its own, the project types' it
   * embeds, and those the standard-library types it embeds bring
   * (./go-stdlib-methods), `error`'s included.
   */
  readonly methods: Set<string>;
  /** Embedded types from outside the index whose methods nothing names, by package and name. */
  readonly opaque: ReadonlySet<string>;
}
/**
 * The top-level items of the Go bracketed list opening at `text[open]` — the
 * parameters of `(ctx context.Context, a, b int)` are `ctx context.Context`, `a`
 * and `b int` — and the offset where the list closes. Nested brackets, string
 * literals and comments are skipped whole. Null when the list never closes.
 */
function goListItems(text: string, open: number): { items: string[]; end: number } | null {
  const items: string[] = [];
  let depth = 0;
  let item = '';
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (c === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      const end = text[i + 1] === '/' ? text.indexOf('\n', i) : text.indexOf('*/', i + 2) + 1;
      if (end <= 0) return null;
      i = end;
      item += ' ';
      continue;
    }
    if (c === '"' || c === '`' || c === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += c !== '`' && text[j] === '\\' ? 2 : 1;
      if (j >= text.length) return null;
      item += text.slice(i, j + 1);
      i = j;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') {
      if (depth++ === 0) continue;
    } else if (c === ')' || c === ']' || c === '}') {
      if (--depth === 0) {
        if (item.trim()) items.push(item.trim());
        return { items, end: i };
      }
    } else if (c === ',' && depth === 1) {
      if (item.trim()) items.push(item.trim());
      item = '';
      continue;
    }
    item += c;
  }
  return null;
}

/**
 * A Go signature as extraction stores it for a function or method — the
 * parameter list's text, then the result's — split into its parameters and
 * results: `(ctx context.Context, a, b int) (int, error)` has the parameters
 * `ctx context.Context`, `a` and `b int`. Null when the text has another shape.
 */
function goSignatureParts(signature: string | undefined): { params: string[]; results: string[] } | null {
  const sig = signature?.trim();
  if (!sig || sig[0] !== '(') return null;
  const params = goListItems(sig, 0);
  if (!params) return null;
  const rest = sig.slice(params.end + 1).trim();
  if (rest[0] !== '(') return { params: params.items, results: rest ? [rest] : [] };
  const results = goListItems(rest, 0);
  if (!results || rest.slice(results.end + 1).trim()) return null;
  return { params: params.items, results: results.items };
}

/**
 * How many parameters and results a Go signature has, as `params/results`:
 * `(ctx context.Context, keys ...string) (int, error)` is `2/2`, and a grouped
 * `a, b int` is two parameters. Null when the signature doesn't read.
 */
export function goSignatureArity(signature: string | undefined): string | null {
  const parts = goSignatureParts(signature);
  return parts ? `${parts.params.length}/${parts.results.length}` : null;
}

/** Words that start a Go type, in a parameter that could otherwise read as a name and its type. */
const GO_TYPE_WORDS: ReadonlySet<string> = new Set(['func', 'chan', 'map', 'struct', 'interface']);

/**
 * The types of a Go parameter or result list's items: `ctx context.Context`
 * is a `context.Context`, the `a` of `a, b int` an `int`, and in a list with
 * no names each item is a type.
 */
function goItemTypes(items: readonly string[]): string[] {
  const named = items.map((item) => {
    const m = /^([A-Za-z_]\w*)\s+(\S[\s\S]*)$/.exec(item);
    return m && !GO_TYPE_WORDS.has(m[1]!) ? m[2]! : null;
  });
  if (named.every((type) => type === null)) return [...items];
  const types: string[] = [];
  let type = '';
  for (let i = items.length - 1; i >= 0; i--) types[i] = type = named[i] ?? type;
  return types;
}

/**
 * A Go type as two declarations can compare it: with no spaces or package
 * qualifiers, as the two may sit in different packages and write `Context` and
 * `caddy.Context`. Null for a type that holds a list of its own (a `func`, a
 * `struct`), whose text differs by more than that.
 */
function goComparableType(written: string): string | null {
  const flat = written.replace(/\s+/g, '').replace(/interface\{\}/g, 'any');
  if (/\bfunc\(|\bstruct\{|\binterface\{/.test(flat)) return null;
  return flat.replace(/[A-Za-z_]\w*\./g, '').replace(/\buint8\b/g, 'byte').replace(/\bint32\b/g, 'rune');
}

/** A Go method's parameter and result types, each as goComparableType gives it, one list. Null when the signature doesn't read. */
function goMethodTypes(signature: string | undefined): Array<string | null> | null {
  const parts = goSignatureParts(signature);
  return parts ? [...goItemTypes(parts.params), ...goItemTypes(parts.results)].map(goComparableType) : null;
}

/** The source a Go type declaration starts with: its line, and the next two for a list that wraps. */
function goDeclarationText(n: Node, ctx: ResolutionContext): string {
  const lines = ctx.getFileLines?.(n.filePath) ?? ctx.readFile(n.filePath)?.split(/\r?\n/) ?? [];
  return lines.slice(n.startLine - 1, n.startLine + 2).join('\n');
}

/** The type parameters a Go type declares: `K` and `V` of `type Cache[K comparable, V any] struct`. */
function goTypeParameterNames(n: Node, ctx: ResolutionContext): string[] {
  const text = goDeclarationText(n, ctx);
  const open = /^\s*(?:type\s+)?[A-Za-z_]\w*\s*\[/.exec(text);
  const list = open ? goListItems(text, open[0].length - 1) : null;
  return list ? list.items.flatMap((item) => /^[A-Za-z_]\w*/.exec(item)?.[0] ?? []) : [];
}

/** Whether a Go `type_alias` node is a true alias, `type A = B`, rather than a defined type. */
function isGoTrueAlias(n: Node, ctx: ResolutionContext): boolean {
  return /^\s*(?:type\s+)?[A-Za-z_]\w*\s*(?:\[[^\]]*\]\s*)?=/.test(goDeclarationText(n, ctx));
}

/**
 * The arity a gRPC server implements an RPC with, read off the signature the
 * generated client has for it. A unary call (`Range(ctx, in *RangeRequest,
 * opts ...grpc.CallOption) (*RangeResponse, error)`) is served without the
 * call options (`Range(ctx, *RangeRequest) (*RangeResponse, error)`); a
 * streaming one (`Watch(ctx, opts ...grpc.CallOption) (Watch_WatchClient,
 * error)`) gets its stream in their place and returns an error
 * (`Watch(Watch_WatchServer) error`). Null when it isn't a client's.
 */
function goGrpcServerArity(signature: string | undefined): string | null {
  const parts = goSignatureParts(signature);
  const opts = parts?.params[parts.params.length - 1];
  if (!parts || !opts || !/^(?:[A-Za-z_]\w*\s+)?\.\.\.\s*(?:grpc\.)?CallOption$/.test(opts)) return null;
  const unary = parts.results.length === 2 && parts.results[0]!.startsWith('*');
  return `${parts.params.length - 1}/${unary ? 2 : 1}`;
}

export const GO_IMPLEMENTS_PASS = 'goImplements';
export const GO_IMPLEMENTS_TYPES = 'callback-go-implements-types';
export const GO_IMPLEMENTS_COHORTS = 'callback-go-implements-cohorts';
export const GO_IMPLEMENTS_UNRESOLVED_EXTENDS = 'go-implements-unresolved-extends';

export function isGoImplementsType(node: Node | null): node is Node & {
  language: 'go'; kind: 'struct' | 'type_alias' | 'interface';
} {
  return node?.language === 'go' &&
    (node.kind === 'struct' || node.kind === 'type_alias' || node.kind === 'interface');
}

export function compareGoImplementsNodes(a: Node, b: Node): number {
  return compareSynthesisPaths(a.filePath, b.filePath) || a.startLine - b.startLine || compareSynthesisPaths(a.id, b.id);
}

function goImplementsReady(): GoImplementsPartition {
  const boundary = GO_IMPLEMENTS_TYPES;
  const pass = GO_IMPLEMENTS_PASS;
  const partition = '';
  return { boundary, pass, partition, proposals: [],
    reads: [{ boundary, pass, partition, lookupKind: 'format', lookupKey: '1', empty: false }] };
}

type GoEmbed = { stdlib: ReadonlyMap<string, string>[]; opaque: string[] };

/**
 * Go implicit interface satisfaction (#584). Go has no `implements` keyword — a
 * type satisfies an interface structurally when its method set covers the
 * interface's. Synthesize the missing `implements` edge (type → interface) by
 * matching method sets, so impl-navigation works and the interface-dispatch
 * bridge ({@link interfaceOverrideEdges}, now 'go'-enabled) can link an interface
 * method call to the concrete overrides, and to the methods embedding promotes.
 *
 * The implementers are structs and defined types. A defined type declares
 * methods as a struct does — gin's `type formSource map[string][]string` has
 * `TrySet`, prometheus's `type staticDiscoverer []*targetgroup.Group` has `Run`,
 * an adapter `type HandlerFunc func(…)` has `ServeHTTP` — and is extracted as a
 * `type_alias` that owns them through `contains` edges. Go gives it none of
 * the methods declared on the type it is written over, so it is matched by
 * the methods it declares. A true alias (`type A = B`) is B, not a type of its
 * own: its `type_alias` owns only methods written with it as the receiver
 * (`func (c *KumaSDConfig) Name()`), which are B's, and stands in for B with
 * those. One without any is no implementer.
 *
 * Both method sets include what embedding brings in, read off the declared
 * `extends`/`implements` edge each embedded type is. An interface has the
 * methods of the interfaces it embeds: etcd's `AuthReadTx` is `RLock` and
 * `RUnlock` plus all of `UnsafeAuthReader`, so an `RWMutex` is not one. A struct
 * has the methods promoted from the structs, interfaces and defined types it
 * embeds, at any depth: counting embedded interfaces alone would drop every
 * struct that satisfies one through promoted methods. Synthesized edges are
 * never followed (this pass writes them).
 *
 * A type embedded from outside the index leaves only the resolver's failed
 * `extends` row. The methods of a standard-library type, and of `error`, are
 * known (./go-stdlib-methods), with their counts: prometheus's `TBRun` is all
 * of `testing.TB` plus `Run`, not any struct with a `Run`, and a struct
 * embedding `sync.Mutex` is hugo's `Locker` but not etcd's gRPC `LockClient`,
 * whose `Lock` takes a context and a request. Any other outside type's
 * methods are unknown, so a struct embedding the same type has them, and
 * otherwise only the one type with every method the interface does name is
 * taken to implement it — kapacitor's `Diagnostic` (a third-party `Logger`
 * plus `Log`) has no more claim on every struct with a `Log` than on none.
 *
 * Methods match by name, and an unexported name by its package too
 * ({@link goMethodKey}). prometheus has a `refresher { refresh(…) }` in each of
 * several discovery packages, and only a type with a `refresh` declared in that
 * package satisfies it, its own or one embedding brings in: aws's
 * EC2Discovery, with a `refresh` of package aws, is no hetzner refresher. etcd's
 * gRPC servers sit outside the generated package and still satisfy its
 * `KVServer`, whose `mustEmbedUnimplementedKVServer` the `UnsafeKVServer` or
 * `UnimplementedKVServer` they embed declares there.
 *
 * Each wanted method also needs a declaration with its parameter and result
 * counts, read off the stored signatures: Go wants the signatures identical,
 * and the counts are what the text settles for certain — a cache's `Get(ctx,
 * key, opts ...OpOption)` is no `Get(id types.ID) Peer`. A standard-library
 * method carries its counts in the table, so an `io.Writer`'s `Write` asks for
 * one parameter and two results. A signature that doesn't read rules nothing
 * out. A gRPC client interface also takes the structs serving its service
 * (see `wantedArities`), the bridge a client's call crosses to reach its
 * handler.
 *
 * At those counts its types must be the interface's too, each by its name with
 * the package left off, since the two may sit in different packages (see
 * `typesFit`): caddy's TLS `MatchServerName`, with `Match(*tls.ClientHelloInfo)
 * bool`, is no HTTP `RequestMatcher`, whose `Match` takes an `*http.Request`.
 * A true alias, a declaration's type parameter and a type that holds a list of
 * its own rule nothing out, nor does a method a standard-library embedding
 * brings.
 *
 * A promoted name counts even where Go finds it ambiguous or hidden by a field
 * — over-approximation accepted, in line with the other dispatch synthesizers;
 * capped per interface. Empty interfaces (`any`) are skipped so they don't
 * match every type, and a struct that embeds the interface keeps the edge its
 * embedding already is.
 */
export function createGoImplementsEvaluator(
  queries: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield,
  hasAlias: (name: string) => boolean, capture: boolean,
) {
  const nodeMemo = new Map<string, Node | null>();
  const getNode = (id: string): Node | null => {
    if (!nodeMemo.has(id)) nodeMemo.set(id, queries.getNodeById(id));
    return nodeMemo.get(id) ?? null;
  };
  const kindOf = (id: string): NodeKind | null => {
    const node = getNode(id);
    return isGoImplementsType(node) ? node.kind : null;
  };
  const addresses = new Map<string, Map<string, { kind: string; key: string; empty: boolean }>>();
  const observe = (id: string, kind: string, key: string, empty = false) => {
    if (!capture) return;
    let reads = addresses.get(id);
    if (!reads) addresses.set(id, reads = new Map());
    reads.set(JSON.stringify([kind, key]), { kind, key, empty });
  };

  // A type's own methods, each by its goMethodKey, so every method set below
  // holds an unexported name with its package. Each method's stored signature
  // rides along under the same key for the arity check below. Memoized: an
  // embedded base is read once, however many types embed it.
  const ownMemo = new Map<string, Set<string>>();
  const ownSignatures = new Map<string, Map<string, (string | undefined)[]>>();
  const ownMethods = (id: string): Set<string> => {
    let names = ownMemo.get(id);
    if (!names) {
      names = new Set();
      const signatures = new Map<string, (string | undefined)[]>();
      const edges = queries.getOutgoingEdges(id, ['contains']);
      if (capture) observe(id, 'outgoing', JSON.stringify([id, 'contains']), edges.length === 0);
      for (const e of edges) {
        const n = queries.getNodeById(e.target);
        observe(id, 'node', e.target, !n);
        if (!n || n.kind !== 'method') continue;
        const key = goMethodKey(n);
        names.add(key);
        const list = signatures.get(key);
        if (list) list.push(n.signature);
        else signatures.set(key, [n.signature]);
      }
      ownMemo.set(id, names);
      ownSignatures.set(id, signatures);
    }
    return names;
  };

  const embedMemo = new Map<string, string[]>();
  const outside = new Map<string, GoEmbed>();
  const loadEmbeddings = (ids: readonly string[]): void => {
    for (const id of ids) {
      embedMemo.set(id, []);
      observe(id, 'hierarchy', id);
    }
    const immediate = queries.getOutgoingEdgesFrom(ids, ['extends', 'implements']);
    const nonempty = new Set<string>();
    for (const e of immediate) {
      if (e.provenance === 'heuristic') continue;
      if (capture) nonempty.add(JSON.stringify([e.source, e.kind]));
      const target = getNode(e.target);
      observe(e.source, 'node', e.target, !target);
      if (isGoEmbedding(e, kindOf)) embedMemo.get(e.source)!.push(e.target);
    }
    if (capture) {
      for (const id of ids) {
        for (const kind of ['extends', 'implements']) {
          const key = JSON.stringify([id, kind]);
          observe(id, 'outgoing', key, !nonempty.has(key));
        }
      }
    }
    // A standard-library type contributes known methods. Another external
    // type is matched by its qualified name.
    for (const ref of queries.getUnresolvedReferencesFromNodes(ids, ['extends'])) {
      if (ref.language !== 'go' || !ref.filePath) continue;
      const name = ref.referenceName;
      observe(ref.fromNodeId, 'source', ref.filePath);
      const { written, imported } = goRefQualification({ ...ref, filePath: ref.filePath, language: 'go' }, ctx);
      const importPath = imported?.source ?? null;
      const known = imported ? goStdlibMethods(importPath, name) : written ? undefined : goStdlibMethods(null, name);
      let found = outside.get(ref.fromNodeId);
      if (!found) outside.set(ref.fromNodeId, (found = { stdlib: [], opaque: [] }));
      if (known) found.stdlib.push(new Map([...known].map(([m, arity]) => [goStdlibMethodKey(importPath, m), arity])));
      else if (imported) found.opaque.push(`${imported.source}.${name}`);
      else if (written) found.opaque.push(`${written}.${name}`);
      else found.opaque.push(`${ref.filePath.replace(/\\/g, '/').replace(/\/?[^/]*$/, '')}#${name}`);
    }
    for (const id of ids) observe(id, GO_IMPLEMENTS_UNRESOLVED_EXTENDS, id, !outside.has(id));
  };
  const embeds = (id: string): string[] => {
    if (!embedMemo.has(id)) loadEmbeddings([id]);
    return embedMemo.get(id)!;
  };

  // The type and every type it embeds, down to the last level. Go allows a
  // struct to embed a pointer to itself, or to one embedding it back.
  const embedClosure = (id: string): string[] => {
    if (embeds(id).length === 0) return [id];
    const reached = new Set<string>([id]);
    const pending = [id];
    while (pending.length > 0) {
      const at = pending.pop()!;
      for (const t of embeds(at)) {
        if (reached.has(t)) continue;
        reached.add(t);
        pending.push(t);
      }
    }
    return [...reached];
  };

  // The cold pass batches the graph reads that scoped replay seeks by ID.
  const preload = async (nodes: readonly Node[]) => {
    for (const node of nodes) nodeMemo.set(node.id, node);
    for (let i = 0; i < nodes.length; i += 2000) {
      loadEmbeddings(nodes.slice(i, i + 2000).map(node => node.id));
      await onYield();
    }
  };

  // Own methods plus every embedded type's, a standard-library one's too.
  const NONE_OPAQUE: ReadonlySet<string> = new Set();
  const namesMemo = new Map<string, GoMethodNames>();
  const methodNames = (id: string): GoMethodNames => {
    const cached = namesMemo.get(id);
    if (cached) return cached;
    const types = embedClosure(id);
    if (types.length === 1 && !outside.has(id)) {
      const value = { methods: ownMethods(id), opaque: NONE_OPAQUE };
      namesMemo.set(id, value);
      return value;
    }
    const methods = new Set<string>();
    const opaque = new Set<string>();
    for (const t of types) {
      for (const m of ownMethods(t)) methods.add(m);
      const out = outside.get(t);
      if (!out) continue;
      for (const known of out.stdlib) for (const key of known.keys()) methods.add(key);
      for (const type of out.opaque) opaque.add(type);
    }
    const value = { methods, opaque };
    namesMemo.set(id, value);
    return value;
  };

  const covers = (have: Set<string>, want: Set<string>): boolean => {
    if (have.size < want.size) return false;
    for (const m of want) {
      if (!have.has(m)) return false;
    }
    return true;
  };
  const coversOpaque = (have: GoMethodNames, want: GoMethodNames): boolean => {
    for (const type of want.opaque) {
      if (!have.opaque.has(type)) return false;
    }
    return true;
  };

  // Each method in a type's method set, by its goMethodKey, → the arities
  // (`params/results`) its declarations there have, or null when one of their
  // signatures doesn't read (then the name rules nothing out). A method a
  // standard-library embedding brings has the table's. Built only for the
  // pairs whose names already match.
  const arityMemo = new Map<string, Map<string, Set<string> | null>>();
  const methodArities = (id: string): Map<string, Set<string> | null> => {
    let arities = arityMemo.get(id);
    if (arities) return arities;
    arities = new Map();
    for (const t of embedClosure(id)) {
      ownMethods(t);
      for (const [name, signatures] of ownSignatures.get(t) ?? []) {
        let known = arities.get(name);
        if (known === null) continue;
        if (!known) arities.set(name, (known = new Set()));
        for (const signature of signatures) {
          const arity = goSignatureArity(signature);
          if (arity === null) {
            arities.set(name, null);
            break;
          }
          known.add(arity);
        }
      }
      for (const methods of outside.get(t)?.stdlib ?? []) {
        for (const [name, arity] of methods) {
          let known = arities.get(name);
          if (known === null) continue;
          if (!known) arities.set(name, (known = new Set()));
          known.add(arity);
        }
      }
    }
    arityMemo.set(id, arities);
    return arities;
  };
  // The arities an implementer may declare each of an interface's methods
  // with: the interface's own. A gRPC client interface (every method takes
  // `opts ...grpc.CallOption` last) also takes its service's server side, so
  // the structs serving it (etcd's `kvServer` for `KVClient`) stay linked and
  // a client's call keeps reaching the handler that serves it.
  const wantedArities = (iface: Node): Map<string, Set<string> | null> => {
    const own = methodArities(iface.id);
    const wanted = new Map<string, Set<string> | null>();
    for (const t of embedClosure(iface.id)) {
      for (const [name, signatures] of ownSignatures.get(t) ?? []) {
        let arities = wanted.get(name);
        if (!arities) wanted.set(name, (arities = new Set(own.get(name))));
        for (const signature of signatures) {
          const served = goGrpcServerArity(signature);
          if (served === null) return own;
          arities.add(served);
        }
      }
    }
    // What only a standard-library embedding asks for keeps the table's arity.
    for (const [name, arities] of own) if (!wanted.has(name)) wanted.set(name, arities);
    return wanted;
  };

  // Go accepts an implementation only when each method's signature is the
  // interface's. The stored text settles how many parameters and results
  // there are: a type with no declaration of a wanted name at a wanted arity
  // can't satisfy it.
  const aritiesFit = (typeId: string, wanted: Map<string, Set<string> | null>): boolean => {
    const have = methodArities(typeId);
    for (const [name, arities] of wanted) {
      const got = have.get(name);
      if (!arities || !got) continue;
      let fits = false;
      for (const arity of arities) {
        if (got.has(arity)) {
          fits = true;
          break;
        }
      }
      if (!fits) return false;
    }
    return true;
  };

  // Each method in a type's method set → the types of its declarations there;
  // null when one of them doesn't read or a standard-library embedding brings
  // it, whose types the table doesn't hold. Built only for the pairs whose
  // counts already fit.
  const typesMemo = new Map<string, Map<string, Array<Array<string | null>> | null>>();
  const methodTypes = (id: string): Map<string, Array<Array<string | null>> | null> => {
    let types = typesMemo.get(id);
    if (types) return types;
    types = new Map();
    for (const t of embedClosure(id)) {
      ownMethods(t);
      for (const [name, signatures] of ownSignatures.get(t) ?? []) {
        let known = types.get(name);
        if (known === null) continue;
        if (!known) types.set(name, (known = []));
        for (const signature of signatures) {
          const read = goMethodTypes(signature);
          if (!read) {
            types.set(name, null);
            break;
          }
          known.push(read);
        }
      }
      for (const methods of outside.get(t)?.stdlib ?? []) for (const name of methods.keys()) types.set(name, null);
    }
    typesMemo.set(id, types);
    return types;
  };
  // The names that stand for some other type: the project's true aliases, and
  // the type parameters of a type or of what it embeds.
  const parameterMemo = new Map<string, string[]>();
  const typeParameters = (id: string): string[] => {
    let names = parameterMemo.get(id);
    if (!names) {
      const type = getNode(id);
      parameterMemo.set(id, (names = type ? goTypeParameterNames(type, ctx) : []));
    }
    return names;
  };
  // Go wants each method's types to be the interface's. A declaration at
  // another count is the gRPC server `wantedArities` lets through: the
  // parameters are its service's, not the client's.
  const typesFit = (s: Node, iface: Node): boolean => {
    const parameters = new Set([...embedClosure(s.id), ...embedClosure(iface.id)].flatMap(typeParameters));
    const open = (type: string | null): boolean => type === null ||
      type.split(/\W+/).some((word) => parameters.has(word) || hasAlias(word));
    const sameType = (a: string | null, b: string | null): boolean => a === b || open(a) || open(b);
    const have = methodTypes(s.id);
    for (const [name, wantedTypes] of methodTypes(iface.id)) {
      const got = have.get(name);
      if (!wantedTypes || !got) continue;
      const fits = wantedTypes.some((want) => got.some((type) =>
        type.length !== want.length || type.every((t, i) => sameType(t, want[i]!))));
      if (!fits) return false;
    }
    return true;
  };

  // Keep members that currently miss an interface or rank below its cap.
  const wordsMemo = new Map<string, Set<string>>();
  const declarationInputs = new Map<string, string>();
  function typePartition(node: Node): GoImplementsPartition {
    const partition = node.id;
    const boundary = GO_IMPLEMENTS_TYPES;
    const pass = GO_IMPLEMENTS_PASS;
    const reads = new Map<string, DerivedRead>();
    const add = (lookupKind: string, lookupKey: string, empty = false) => {
      reads.set(JSON.stringify([lookupKind, lookupKey]), { boundary, pass, partition, lookupKind, lookupKey, empty });
    };
    const names = methodNames(partition);
    const requirement = node.kind === 'interface';
    add('type', node.kind);
    for (const method of names.methods) add(requirement ? 'interface-method' : 'implementer-method', method);
    if (!requirement || names.methods.size === 0) {
      for (const opaque of names.opaque) add(requirement ? 'interface-opaque' : 'implementer-opaque', opaque);
    }
    if (node.kind === 'type_alias' && isGoTrueAlias(node, ctx)) add('true-alias', node.name);
    // File edits can invalidate several declaration reads. Compare the
    // evaluator's inputs before selecting any of their interface cohorts.
    const inputs = createHash('sha256');
    inputs.update(JSON.stringify([node.filePath, node.startLine, node.name, node.kind, [...embeds(partition)].sort()]));
    for (const id of embedClosure(partition)) {
      add('node', id);
      add('source', getNode(id)!.filePath);
      for (const { kind, key, empty } of addresses.get(id)?.values() ?? []) add(kind, key, empty);
      let declaration = declarationInputs.get(id);
      if (declaration === undefined) {
        const external = outside.get(id);
        declaration = JSON.stringify([id, [...ownSignatures.get(id) ?? []], typeParameters(id),
          external?.stdlib.map(methods => [...methods]), external?.opaque]);
        declarationInputs.set(id, declaration);
      }
      inputs.update(declaration);
      let words = wordsMemo.get(id);
      if (!words) {
        words = new Set();
        for (const signatures of ownSignatures.get(id)?.values() ?? []) {
          for (const signature of signatures) {
            for (const type of goMethodTypes(signature) ?? []) {
              for (const word of type?.split(/\W+/) ?? []) if (word) words.add(word);
            }
          }
        }
        wordsMemo.set(id, words);
      }
      for (const word of words) add('signature-word', word);
    }
    add('evaluator-input', inputs.digest('hex'));
    return { boundary, pass, partition, reads: [...reads.values()], proposals: [] };
  }

  async function evaluateInterface(iface: Node, candidates: Iterable<Node>): Promise<Edge[]> {
    const want = methodNames(iface.id);
    if (want.methods.size + want.opaque.size === 0) return []; // `any` matches everything
    const edges: Edge[] = [];
    const seen = new Set<string>();
    let added = 0;
    const link = (s: Node): void => {
      const key = `${s.id}>${iface.id}`;
      if (seen.has(key)) return;
      seen.add(key);
      edges.push({
        source: s.id,
        target: iface.id,
        kind: 'implements',
        line: s.startLine,
        provenance: 'heuristic',
        metadata: { synthesizedBy: 'go-implements', via: iface.name, registeredAt: `${s.filePath}:${s.startLine}` },
      });
      added++;
    };
    // A struct that needs promoted methods waits for the types declaring all
    // of them, every defined type among them: under the cap, those are what
    // the interface-dispatch bridge links a call through the interface to. A
    // namesake it declares of an unexported method from another package is
    // not one of them: the method it needs is promoted. One that lacks only
    // the embedded types nothing names the methods of counts when no other
    // type has the rest.
    const throughEmbedding: Node[] = [];
    let wanted: Map<string, Set<string> | null> | undefined;
    let covering = 0;
    let sole: Node | undefined;
    let scanned = 0;
    for (const s of candidates) {
      if (added >= MAX_CALLBACKS_PER_CHANNEL) break;
      if ((++scanned & 63) === 0) await onYield();
      const have = methodNames(s.id);
      if (have.methods.size + have.opaque.size === 0) continue;
      if (!covers(have.methods, want.methods)) continue;
      if (!wanted) wanted = wantedArities(iface);
      if (!aritiesFit(s.id, wanted) || !typesFit(s, iface)) continue;
      covering++;
      if (embeds(s.id).includes(iface.id)) continue; // declared by embedding it
      if (!coversOpaque(have, want)) {
        if (covering === 1) sole = s;
        continue;
      }
      const own = ownMethods(s.id);
      if (want.opaque.size > 0 || (own !== have.methods && !covers(own, want.methods))) throughEmbedding.push(s);
      else link(s);
    }
    if (sole && covering === 1 && want.methods.size > 0) throughEmbedding.push(sole);
    for (const s of throughEmbedding) {
      if (added >= MAX_CALLBACKS_PER_CHANNEL) break;
      link(s);
    }
    return edges;
  }
  return { preload, evaluateInterface, typePartition, methodNames };
}

export function goImplementsCohort(iface: Node, edges: readonly Edge[]): GoImplementsPartition {
  const boundary = GO_IMPLEMENTS_COHORTS;
  const pass = GO_IMPLEMENTS_PASS;
  const partition = iface.id;
  return {
    boundary, pass, partition,
    reads: edges.map(edge => ({ boundary, pass, partition, lookupKind: 'proposal-pair',
      lookupKey: JSON.stringify([edge.source, edge.target]), empty: false })),
    proposals: edges.map((edge, ordinal) => ({
      pass, ordinal, edge, order: { partition, file: iface.filePath, offset: iface.startLine, ordinal },
    })),
  };
}

export async function goImplementsEdges(
  queries: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield,
  output?: (partition: GoImplementsPartition) => void,
): Promise<Edge[]> {
  async function collect(kinds: NodeKind | NodeKind[]): Promise<Node[]> {
    const found: Node[] = [];
    for (const node of queries.iterateNodesByKindIn(kinds, ['go'])) {
      found.push(node);
      if ((found.length & 63) === 0) await onYield();
    }
    return found;
  }
  // SQL orders structs and defined types together, which sets the cap's ranking.
  const implementers = await collect(['struct', 'type_alias']);
  const interfaces = await collect('interface');
  let aliases: Set<string> | undefined;
  const evaluator = createGoImplementsEvaluator(queries, ctx, onYield, name => {
    aliases ??= new Set(implementers.filter(node => node.kind === 'type_alias' && isGoTrueAlias(node, ctx))
      .map(node => node.name));
    return aliases.has(name);
  }, output !== undefined);
  await evaluator.preload([...implementers, ...interfaces]);
  if (output) {
    output(goImplementsReady());
    for (const nodes of [implementers, interfaces]) {
      for (const node of nodes) {
        output(evaluator.typePartition(node));
        await onYield();
      }
    }
  }
  const candidates: Node[] = [];
  let scanned = 0;
  for (const node of implementers) {
    if ((++scanned & 63) === 0) await onYield();
    const have = evaluator.methodNames(node.id);
    if (have.methods.size + have.opaque.size > 0) candidates.push(node);
  }
  const edges: Edge[] = [];
  for (const iface of interfaces) {
    if ((++scanned & 63) === 0) await onYield();
    const proposed = await evaluator.evaluateInterface(iface, candidates);
    if (output) output(goImplementsCohort(iface, proposed));
    for (const edge of proposed) edges.push(edge);
  }
  return edges;
}

/**
 * Kotlin Multiplatform `expect`/`actual` linking. A `common` source set declares
 * `expect fun foo()` / `expect class Bar`; each platform source set (jvm, native,
 * js, …) provides an `actual` implementation with the IDENTICAL fully-qualified
 * name in a different file. Callers in common code resolve to the `expect`
 * declaration, so every `actual` impl ends up with zero dependents — invisible to
 * impact/affected even though editing it can break every caller of the API.
 *
 * Synthesize a `calls` edge from the common declaration to each platform `actual`
 * (mirroring the interface-impl bridge: abstract → concrete), so editing a
 * platform impl surfaces the common `expect` and its callers, and the impl file
 * participates in the graph.
 *
 * `expect`/`actual` are captured onto the node's `decorators` list at extraction
 * (kotlin.ts `extractModifiers`). Members of an `expect class` are NOT themselves
 * keyword-marked, so the declaration side is matched as the same-FQN, same-kind
 * node that is NOT marked `actual`. Requiring an `actual`-marked counterpart also
 * gates out plain cross-file overloads (neither side is marked).
 */
// Kinds that an `expect`/`actual` pair may legitimately straddle. `expect class`
// is routinely fulfilled by an `actual typealias` (e.g. `actual typealias
// CancellationException = …`, `actual typealias SchedulerTask = Task`), so a
// strict kind match would miss those one-line alias files. Same-FQN + the
// `actual` marker already gates out unrelated symbols, so widening to the
// type-like kinds is safe.
const KMP_TYPE_KINDS = new Set(['class', 'interface', 'struct', 'enum', 'type_alias']);
function kmpKindsCompatible(a: string, b: string): boolean {
  return a === b || (KMP_TYPE_KINDS.has(a) && KMP_TYPE_KINDS.has(b));
}

async function kotlinExpectActualEdges(queries: QueryBuilder, onYield: MaybeYield): Promise<Edge[]> {
  const edges: Edge[] = [];
  let scanned255 = 0;
  for (const qualifiedName of kotlinExpectActualDomain(queries)) {
    if ((++scanned255 & 63) === 0) await onYield();
    for (const edge of kotlinExpectActualNameEdges(qualifiedName, queries)) edges.push(edge);
  }
  return edges;
}

/**
 * The qualified names of the Kotlin `actual` declarations, in the pass's order
 * (each name where its first `actual` comes): kotlinExpectActual's domain. The
 * partitioner (INFRA-6812 R9, D6, PR c4) keeps one partition per name.
 */
export function kotlinExpectActualDomain(queries: QueryBuilder): string[] {
  const names = new Set<string>();
  // SQL-side language+decorator pre-filter, streamed. The old
  // `getAllNodes().filter(...)` hydrated the ENTIRE node table into one array
  // just to find kotlin `actual` declarations — on a 2M-node graph that alone
  // exceeded Node's default heap and killed the index (#1212). The LIKE
  // pre-filter can over-match (substring), so the exact decorator check stays.
  for (const act of queries.iterateNodesByLanguageWithDecorator('kotlin', 'actual')) {
    if (act.decorators?.includes('actual')) names.add(act.qualifiedName);
  }
  return [...names];
}

/**
 * kotlinExpectActual for one qualified name: each declaration of that name → each
 * `actual` of it. One exact qualified-name lookup finds both sides, in the
 * domain's node order, so the actuals come in the pass's order.
 */
export function kotlinExpectActualNameEdges(qualifiedName: string, queries: QueryBuilder): Edge[] {
  const edges: Edge[] = [];
  const seen = new Set<string>();
  const named = queries.getNodesByQualifiedNameExact(qualifiedName);
  for (const act of named) {
    if (act.language !== 'kotlin' || !act.decorators?.includes('actual')) continue;
    let added = 0;
    for (const cand of named) {
      if (added >= MAX_CALLBACKS_PER_CHANNEL) break;
      // The declaration side: same FQN + compatible kind, a different file, NOT
      // itself an `actual` (that would be a sibling platform impl, not the decl).
      if (cand.language !== 'kotlin' || cand.id === act.id) continue;
      if (!kmpKindsCompatible(cand.kind, act.kind) || cand.filePath === act.filePath) continue;
      if (cand.decorators?.includes('actual')) continue;
      const key = `${cand.id}>${act.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({
        source: cand.id,
        target: act.id,
        kind: 'calls',
        line: cand.startLine,
        provenance: 'heuristic',
        metadata: {
          synthesizedBy: 'kotlin-expect-actual',
          via: act.name,
          registeredAt: `${act.filePath}:${act.startLine}`,
        },
      });
      added++;
    }
  }
  return edges;
}

export const GO_GRPC_PASS = 'goGrpcEdges';
const GRPC_STUB_RE = /^Unimplemented.*Server$/;
// gRPC internal-helper methods that appear on every Unimplemented*Server;
// not part of the service contract, so exclude when computing the RPC-method
// signature used to match impls.
const isGrpcInternalMarker = (n: string) => n.startsWith('mustEmbed') || n === 'testEmbeddedByValue';

/** A Go struct's methods: the method nodes its `contains` edges reach. */
function goStructMethods(queries: QueryBuilder, id: string): Node[] {
  return queries
    .getOutgoingEdges(id, ['contains'])
    .map((e) => queries.getNodeById(e.target))
    .filter((n): n is Node => !!n && n.kind === 'method');
}

/**
 * A protoc stub: an `Unimplemented*Server` Go struct in a generated file. The
 * generated-file gate tells a protoc-emitted scaffold from someone naming a
 * struct `UnimplementedXxxServer` by hand, whose edges would mislead.
 */
function isGrpcStub(node: Node): boolean {
  return node.kind === 'struct' && node.language === 'go' && GRPC_STUB_RE.test(node.name) && isGeneratedFile(node.filePath);
}

/**
 * A candidate implementer: a Go struct outside generated files. Generated-file
 * candidates are siblings (msgClient, UnsafeMsgServer, …) whose method sets
 * coincidentally match.
 */
function isGrpcCandidate(node: Node): boolean {
  return node.kind === 'struct' && node.language === 'go' && !isGeneratedFile(node.filePath);
}

/** The Go structs that contain a method named `name`. */
function goStructsWithMethod(queries: QueryBuilder, name: string): Node[] {
  const found = new Map<string, Node>();
  for (const m of queries.getNodesByName(name)) {
    if (m.kind !== 'method' || m.language !== 'go') continue;
    for (const e of queries.getIncomingEdges(m.id, ['contains'])) {
      const parent = queries.getNodeById(e.source);
      if (parent?.kind === 'struct' && parent.language === 'go') found.set(parent.id, parent);
    }
  }
  return [...found.values()];
}

/** A stub's RPC method names, once each; empty when it has none. */
function grpcStubNames(queries: QueryBuilder, stub: Node): string[] {
  return [...new Set(goStructMethods(queries, stub.id).map((m) => m.name).filter((n) => !isGrpcInternalMarker(n)))];
}

/**
 * Subset: every RPC method must exist on the candidate by name. Signature-level
 * match would tighten this further, but name-match alone already gives
 * one-to-one pairing in real codebases because gRPC method-name sets are highly
 * distinctive (Send + MultiSend + UpdateParams + SetSendEnabled is unique to
 * bank's MsgServer).
 */
function grpcImplements(stubNames: readonly string[], candNames: ReadonlySet<string>): boolean {
  return stubNames.length > 0 && stubNames.every((n) => candNames.has(n));
}

/** The implementers of a stub (candidates that hold each of its RPC method names), found through its first name. */
function grpcImplementers(queries: QueryBuilder, stub: Node): Node[] {
  const names = grpcStubNames(queries, stub);
  if (names.length === 0) return [];
  return goStructsWithMethod(queries, names[0]!).filter((cand) => cand.id !== stub.id && isGrpcCandidate(cand) &&
    grpcImplements(names, new Set(goStructMethods(queries, cand.id).map((m) => m.name))));
}

/** The stubs a candidate implements, found through its method names; none when it is not a candidate. */
function grpcStubsOf(queries: QueryBuilder, candId: string): Node[] {
  const cand = queries.getNodeById(candId);
  if (!cand || !isGrpcCandidate(cand)) return [];
  const candNames = new Set(goStructMethods(queries, candId).map((m) => m.name));
  const stubs = new Map<string, Node>();
  for (const name of candNames) {
    if (isGrpcInternalMarker(name)) continue;
    for (const s of goStructsWithMethod(queries, name)) {
      if (!stubs.has(s.id) && isGrpcStub(s) && grpcImplements(grpcStubNames(queries, s), candNames)) stubs.set(s.id, s);
    }
  }
  return [...stubs.values()].sort((a, b) => compareSynthesisPaths(a.filePath, b.filePath) ||
    a.startLine - b.startLine || compareSynthesisPaths(a.id, b.id));
}

/**
 * One implementer's edges (the pass's partition is the implementer's id): each
 * stub it implements, method onto same-named method. Re-reads the implementer,
 * each stub and both method sets, so an edit to any of them meets the partition.
 * Multiple candidates per stub is allowed and capped at MAX_CALLBACKS_PER_CHANNEL
 * per (stub, implementer) — a service often has both a production impl and one or
 * more test mocks; linking to all preserves trace utility without false-favoring.
 */
function grpcImplementerEdges(queries: QueryBuilder, candId: string, stubIds: readonly string[]): Edge[] {
  const cand = queries.getNodeById(candId);
  if (!cand || !isGrpcCandidate(cand)) return [];
  const candMethods = goStructMethods(queries, candId);
  const candNames = new Set(candMethods.map((m) => m.name));
  const edges: Edge[] = [];
  const seen = new Set<string>();
  for (const stubId of stubIds) {
    const stub = queries.getNodeById(stubId);
    if (!stub || stub.id === candId || !isGrpcStub(stub)) continue;
    const stubMethods = goStructMethods(queries, stubId).filter((m) => !isGrpcInternalMarker(m.name));
    if (!grpcImplements(stubMethods.map((m) => m.name), candNames)) continue;
    let added = 0;
    for (const sm of stubMethods) {
      if (added >= MAX_CALLBACKS_PER_CHANNEL) break;
      for (const cm of candMethods) {
        if (added >= MAX_CALLBACKS_PER_CHANNEL) break;
        if (cm.name !== sm.name) continue;
        const key = `${sm.id}>${cm.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        edges.push({
          source: sm.id,
          target: cm.id,
          kind: 'calls',
          line: sm.startLine,
          provenance: 'heuristic',
          metadata: {
            synthesizedBy: 'go-grpc-stub-impl',
            via: cm.name,
            registeredAt: `${cm.filePath}:${cm.startLine}`,
          },
        });
        added++;
      }
    }
  }
  return edges;
}

/**
 * Go gRPC stub → impl bridge. The protoc-gen-go-grpc codegen emits an
 * `UnimplementedXxxServer` struct in `*_grpc.pb.go` carrying one method
 * per service RPC; the real handler is a hand-written struct in another
 * file (`x/bank/keeper/msg_server.go::msgServer.Send` in cosmos-sdk).
 * Go's structural typing means no `implements` edge exists for our
 * resolver to follow, so `trace("Send","SendCoins")` lands on the
 * empty stub and reports "no path" (validated empirically — the cosmos
 * Q1 r1 trace failure that drove this work).
 *
 * Bridge: for each `UnimplementedXxxServer` whose RPC-method names are
 * a SUBSET of some other Go struct's method names, emit `calls` edges
 * `stub.method → impl.method` (paired by name). Excludes the gRPC
 * internal markers `mustEmbedUnimplementedXxxServer` and
 * `testEmbeddedByValue`, and skips candidate impls that themselves
 * live in a generated file (their `xxxClient` / sibling stubs would
 * otherwise look like impls).
 *
 * Multiple candidates is allowed and capped at MAX_CALLBACKS_PER_CHANNEL —
 * a service often has both a production impl and one or more test
 * mocks; linking to all preserves trace utility without false-favoring.
 *
 * Provenance: `heuristic`, `synthesizedBy: 'go-grpc-stub-impl'`. The
 * stub's source line is the wiring site shown in the trace trail.
 *
 * Partitioned by implementer (INFRA-6812 R9, D6): the domain is the Go structs,
 * read in `DOMAIN_PARTITION` as one `language-kind` key; which stubs an
 * implementer implements is found with no partition active, and the
 * implementer's partition re-reads it and them. An implementer's partition, not a
 * stub's: a new implementer of many stubs re-runs one partition. Each edge's
 * target is a method of its implementer, so no two partitions propose one pair.
 * `candidates` are the implementers a changed struct or method can create or
 * join: a changed stub's implementers, a changed candidate that implements a stub
 * now, and the same for the struct that owns a changed method (by its receiver,
 * in its directory, so a deleted method still names it).
 */
export function goGrpcEvaluator(): SynthPassEvaluator {
  async function implementerPartitions(
    view: CapturedView, stubsOf: ReadonlyMap<string, readonly string[]>, emit: SynthesisEmit, onYield: MaybeYield,
  ): Promise<void> {
    const out = keyedEmitter(emit);
    const pause = yieldEvery(onYield);
    for (const [candId, stubIds] of stubsOf) {
      const paused = pause();
      if (paused) await paused;
      for (const edge of view.reads.inPartition(candId, () => grpcImplementerEdges(view.queries, candId, stubIds))) out(candId, edge);
    }
    out.flush();
  }
  const stubIdsOf = (queries: QueryBuilder, candId: string) => grpcStubsOf(queries, candId).map((s) => s.id);
  return {
    pass: GO_GRPC_PASS, boundary: SYNTH_PASS_BOUNDARY, version: PARTITIONED_PASS_VERSION,
    async evaluateAll(view, emit, onYield) {
      const implementers = new Map<string, Node>();
      const pause = yieldEvery(onYield);
      for (const s of view.reads.inPartition(DOMAIN_PARTITION, () => view.queries.iterateNodesByKindIn('struct', ['go']))) {
        const paused = pause();
        if (paused) await paused;
        if (!isGrpcStub(s)) continue;
        for (const cand of grpcImplementers(view.queries, s)) implementers.set(cand.id, cand);
      }
      const order = [...implementers.values()].sort((a, b) => compareSynthesisPaths(a.filePath, b.filePath) ||
        a.startLine - b.startLine || compareSynthesisPaths(a.id, b.id));
      await implementerPartitions(view, new Map(order.map((cand): [string, string[]] => [cand.id, stubIdsOf(view.queries, cand.id)])), emit, onYield);
    },
    partitioner: {
      candidates(change, view) {
        const q = view.queries;
        const structs = new Map<string, Node>();
        for (const row of change.changedNodes) {
          if (row.language !== 'go') continue;
          if (row.kind === 'struct') {
            const now = q.getNodeById(row.id);
            if (now) structs.set(now.id, now);
          } else if (row.kind === 'method') {
            const owner = goOwnershipKey(row);
            const sep = row.qualifiedName.lastIndexOf('::');
            if (owner !== undefined && sep > 0) {
              for (const s of q.getNodesByName(row.qualifiedName.slice(0, sep))) {
                if (s.kind === 'struct' && goOwnershipKey(s) === owner) structs.set(s.id, s);
              }
            }
            if (q.getNodeById(row.id)) {
              for (const e of q.getIncomingEdges(row.id, ['contains'])) {
                const parent = q.getNodeById(e.source);
                if (parent?.kind === 'struct' && parent.language === 'go') structs.set(parent.id, parent);
              }
            }
          }
        }
        const found = new Set<string>();
        for (const s of structs.values()) {
          if (isGrpcStub(s)) for (const cand of grpcImplementers(q, s)) found.add(cand.id);
          else if (isGrpcCandidate(s) && grpcStubsOf(q, s.id).length > 0) found.add(s.id);
        }
        return found;
      },
      async evaluate(selection, view, emit, onYield) {
        // A selected implementer that implements no stub now proposes nothing and reads nothing.
        const stubsOf = new Map<string, string[]>();
        for (const candId of [...selection.partitions].sort()) {
          const stubIds = stubIdsOf(view.queries, candId);
          if (stubIds.length) stubsOf.set(candId, stubIds);
        }
        await implementerPartitions(view, stubsOf, emit, onYield);
      },
    },
  };
}

async function goGrpcStubImplEdges(queries: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  return uncapturedEdges(goGrpcEvaluator(), queries, ctx, onYield);
}

/**
 * The evaluators of the passes with no settler before c3 that this module (and
 * goframe-synthesizer.ts) partition by item (synthesis-partitions.ts), by pass
 * name: their entries in `partitionedSynthPassEvaluators`.
 */
export function itemPartitionedSynthPassEvaluators(): Record<string, SynthPassEvaluator> {
  return Object.fromEntries([closureCollEvaluator(), pascalEvaluator(), goGrpcEvaluator(), ginEvaluator(), celeryEvaluator(),
    goframeEvaluator()].map((evaluator): [string, SynthPassEvaluator] => [evaluator.pass, evaluator]));
}

/** Kinds a JSX tag can name. A tag that resolves only to a type is markup we drop. */
const JSX_CHILD_KINDS = new Set<NodeKind>(['component', 'function', 'class']);

/**
 * The languages a JSX tag can plausibly name a component in. Preferred over a
 * same-named symbol in another language, never required — a React Native tag
 * whose only match is the native class it bridges to (`requireNativeComponent`)
 * still links there.
 */
const JSX_CHILD_LANGUAGES = [...JS_FAMILY, 'vue', 'svelte'];

/** A file whose tags the JSX pass reads: a script, or a single-file component's. */
const JSX_INPUT_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/;

/**
 * Whether a JSX tag can render `node` (`jsxChild`): a script's component,
 * function or class named with a tag's capital, or any component, which a
 * default import names under a name of its own. A tag in a file a sync never
 * touched may name one the sync adds, so adding one redraws the JSX edges.
 * (A `.vue` or `.svelte` file redraws them on any change.)
 */
export function isJsxChildCandidate(node: Pick<Node, 'kind' | 'name' | 'language'>): boolean {
  return JSX_CHILD_KINDS.has(node.kind) && JS_FAMILY.includes(node.language) &&
    (node.kind === 'component' || /^[A-Z]/.test(node.name));
}

function languageForJsxFile(file: string): Language {
  if (file.endsWith('.tsx')) return 'tsx';
  if (/\.[cm]?ts$/.test(file)) return 'typescript';
  if (file.endsWith('.jsx')) return 'jsx';
  if (file.endsWith('.vue')) return 'vue';
  if (file.endsWith('.svelte')) return 'svelte';
  return 'javascript';
}

/** `localName` → the project file it is imported from, for one file's imports. */
function importedFrom(ctx: ResolutionContext, file: string, language: Language): Map<string, string> {
  const out = new Map<string, string>();
  for (const im of ctx.getImportMappings(file, language)) {
    // The mappings name the module as written; the file it is comes from the
    // same resolution the import resolver uses (aliases, extensions, index files).
    const resolved = im.resolvedPath ?? resolveImportPath(im.source, file, language, ctx);
    if (resolved) out.set(im.localName, resolved);
  }
  return out;
}

/**
 * Does `file` import `name` from a package outside the repository (`import {
 * Button } from 'antd'`)? A package means one the file's package.json, or an
 * enclosing one, declares, or one installed in a `node_modules` folder the
 * import would search, under a specifier no project file answers. That is
 * the test the name matcher applies to calls and values. What such a name
 * renders is the package's, never a project symbol that shares the name.
 */
function importedFromPackage(ctx: ResolutionContext, name: string, file: string): boolean {
  const language = languageForJsxFile(file);
  const binding = ctx.getImportMappings(file, language).find((m) => m.localName === name);
  return !!binding && ctx.isOutOfRepoImport?.(binding.source, file, language) === true;
}

/**
 * The module of the project `file` imports `name` from, and the export the
 * import names: `default` for a default import, else the imported name.
 * Undefined when the file imports no such name from a module the index holds:
 * a package's (`importedFromPackage`), or a path only the app's build resolves.
 */
function projectImport(ctx: ResolutionContext, name: string, file: string): { module: string; exported: string } | undefined {
  const language = languageForJsxFile(file);
  const binding = ctx.getImportMappings(file, language).find((m) => m.localName === name);
  if (!binding || binding.isNamespace) return undefined;
  const module = binding.resolvedPath ?? resolveImportPath(binding.source, file, language, ctx);
  if (!module || !ctx.getNodesInFile(module).some((n) => n.kind === 'file')) return undefined;
  return { module, exported: binding.isDefault || binding.exportedName === 'default' ? 'default' : binding.exportedName };
}

/**
 * The files a JSX file's project-imported tags are read through: each tag's
 * module, the index or barrel that hands its component on, and the module
 * that declares it (`exportedComponent`'s reads). A sync that edits one of
 * them — `index.ts` forwarding another module, a default export rewired —
 * redraws the tag. `memo` holds each module and export's reads for one run.
 */
function importedTagModules(
  ctx: ResolutionContext, file: string, content: string, memo: Map<string, Set<string>>, observations: SynthesisReads,
): Set<string> {
  const out = new Set<string>();
  JSX_TAG_RE.lastIndex = 0;
  const names = new Set<string>();
  for (let m = JSX_TAG_RE.exec(content); m; m = JSX_TAG_RE.exec(content)) names.add(m[1]!);
  for (const name of names) {
    const imported = projectImport(ctx, name, file);
    if (!imported) continue;
    const key = `${imported.module}\0${imported.exported}`;
    for (const read of observations.memo(memo, key, () => {
      const modules = new Set<string>();
      exportedComponent(imported.module, imported.exported, ctx, new Set(), modules);
      return modules;
    })) out.add(read);
  }
  out.delete(file);
  return out;
}

/**
 * The component a JSX tag names, among every node that shares the name.
 *
 * A tag is written in one file, and that file already says which `FrameCard` it
 * means: the one it declares, or the one it imports. Taking the FIRST node of
 * that name — which is what this did — is a coin flip once a name repeats, and
 * it costs twice over. The parent gets an edge to a component it never renders,
 * and the component it does render is left with no caller at all, so every walk
 * back from that subtree dead-ends: on an Expo app whose `<FrameCard/>` was one
 * of two, the folder sheet's `openBackgroundNoiseDetail` stood alone on Screens
 * with no screen behind it, while the edge pointed at an unrelated card in
 * another sheet.
 *
 * Same file first — a small component declared beside its use is the commonest
 * shape, and the one an import can never disambiguate. Then a name the file
 * imports from a package: that package's component, which is no node here, so
 * nothing. On SigNoz, antd's `<Button>` rendered the one project `Button` there
 * was, a styled link in a 404 page's styles. Then a name it imports from a
 * module of the project: the component that module exports under it, read the
 * way a lazy route's module is (`exportedComponent`), through an `index` or a
 * barrel that hands it on and past a wrapper call. outline's
 * `Sidebar/index.ts` is `import Sidebar from "./App"; export default
 * Sidebar`, and `./App` exports `observer(AppSidebar)`; the index declares
 * nothing, so `<Sidebar>` took the styled `Sidebar` of `Aside.tsx` by name.
 * When the module exports nothing the graph holds as a component under the
 * name — `export default () => …`, a type — no namesake elsewhere is it either,
 * though one the module itself declares still is (a CommonJS `module.exports =
 * Card`). Then the file the name is imported from. Then the language, which
 * only decides a tie: a `.tsx` tag naming both a TS component and a
 * same-named Swift class means the TS one.
 *
 * A value the file declares under the name comes first of all: `const Chart =
 * lazy(() => import('./Chart'))` renders the component that module exports,
 * `observer(function Settings() {…})` the function it wraps, and anything
 * else the declaration itself (`declaredComponent`). Kind alone left it out —
 * a value is no component node — so a lone function of that name anywhere
 * won: mantis's vite app rendered the `RegisterPage` of the repository's
 * Next.js app.
 */
function jsxChild(
  ctx: ResolutionContext,
  name: string,
  file: string,
  importsOf: () => Map<string, string>,
  ownValueOf: (name: string) => ReturnType<typeof declaredComponent>,
  exportOf: (module: string, exported: string) => Node | null
): Node | undefined {
  const own = ownValueOf(name);
  if (own) return own.component ?? own.declaration;
  // A manual mock's component renders only in a test (#2455): production
  // code's `<Chart />` never means `__mocks__/…`'s `Chart`.
  const candidates = ctx.getNodesByName(name).filter((n) => JSX_CHILD_KINDS.has(n.kind) && !isManualMockHiddenFrom(n.filePath, file));
  const local = candidates.find((n) => n.filePath === file);
  if (local) return local;
  if (importedFromPackage(ctx, name, file)) return undefined;
  const imported = projectImport(ctx, name, file);
  if (imported) {
    const exported = exportOf(imported.module, imported.exported);
    if (exported) return exported;
    const inModule = candidates.find((n) => n.filePath === imported.module);
    if (inModule) return inModule;
    if (candidates.length > 0) return undefined;
  }
  if (candidates.length === 0) {
    // A name nothing declares is the file's DEFAULT import of a module's one
    // component under another name: segmented-control renders
    // `<RNCSegmentedControlNativeComponent>`, the default export of a module
    // that is `requireNativeComponent('RNCSegmentedControl')`; element-plus's
    // tests render `<Autocomplete>` from `autocomplete.vue`. A named import
    // names an export of its own, which a barrel's one component is not.
    const isDefault = ctx
      .getImportMappings(file, languageForJsxFile(file))
      .some((m) => m.localName === name && m.isDefault);
    const from = isDefault ? importsOf().get(name) : undefined;
    const components = from ? ctx.getNodesInFile(from).filter((n) => n.kind === 'component') : [];
    return components.length === 1 ? components[0] : undefined;
  }
  if (candidates.length === 1) return candidates[0];
  const from = importsOf().get(name);
  if (from) {
    const imported = candidates.find((n) => n.filePath === from);
    if (imported) return imported;
  }
  return candidates.find((n) => JSX_CHILD_LANGUAGES.includes(n.language)) ?? candidates[0];
}

/**
 * The component a wrapper component wraps, by the name its declaration hands
 * the wrapper (`wrappedComponentName`), bound the way a tag of that name in the
 * file is (`jsxChild`), but only where the file binds the name itself: a value
 * or a component it declares, or an import of a project module the index
 * holds. Anything else names no component of the project, and a namesake
 * elsewhere is no guess worth an edge: bigbluebutton's `styled(Icon)`, imported through a
 * Meteor `/imports/…` path no resolver follows, would render whichever of its
 * dozens of `Icon`s came first, and SigNoz's `styled(Text)` of `const { Text }
 * = Typography` a `Text` from another page's styles.
 */
function wrappedChild(
  ctx: ResolutionContext,
  name: string,
  file: string,
  importsOf: () => Map<string, string>,
  ownValueOf: (name: string) => ReturnType<typeof declaredComponent>,
  exportOf: (module: string, exported: string) => Node | null
): Node | undefined {
  const declared = ownValueOf(name) !== undefined ||
    (ctx.getNodesInFileNamed?.(file, name) ?? nodesNamed(ctx, file, name).filter((n) => n.name === name))
      .some((n) => JSX_CHILD_KINDS.has(n.kind));
  if (!declared && !projectImport(ctx, name, file)) return undefined;
  return jsxChild(ctx, name, file, importsOf, ownValueOf, exportOf);
}

/**
 * Whether the `<Name` at `at` opens a JSX tag. A type argument list follows
 * its type's name directly — `useState<User>()`, `Array<Item>`, the
 * `<Document>` of `<PaginatedList<Document>` — and a tag never does, short of
 * a `return` written up against it. A generic arrow function's type
 * parameters read like a tag but constrain theirs: `<Entry extends
 * BaseEntity>({ data }) =>`.
 */
function opensTag(src: string, at: number, name: string): boolean {
  const end = at + 1 + name.length;
  if (/^\s+extends\s/.test(src.slice(end, end + 40))) return false;
  return !/[\w$]/.test(src[at - 1] ?? '') || /\breturn$/.test(src.slice(Math.max(0, at - 7), at));
}

/**
 * Whether `src` writes `name` other than in a tag (`<Name`, `</Name`): a
 * parent binds a name only where it writes it bare (`const Content =`,
 * `(Widget) =>`), so the check for that runs only on these.
 */
function writtenBare(src: string, name: string): boolean {
  for (let at = src.indexOf(name); at !== -1; at = src.indexOf(name, at + name.length)) {
    if (/[\w$]/.test(src[at - 1] ?? '') || /[\w$]/.test(src[at + name.length] ?? '')) continue;
    if (src[at - 1] === '<' || (src[at - 1] === '/' && src[at - 2] === '<')) continue;
    return true;
  }
  return false;
}

/**
 * Whether the lines a file or top-level value owns (#2587) declare `name`
 * (`const Card = vi.fn()` in a test callback). Only those lines are read, so
 * a parameter or local of a function elsewhere in the file binds nothing here.
 */
function ownLinesBind(name: string, src: string): boolean {
  const n = escapeRegExp(name);
  return new RegExp(`\\b(?:const|let|var)\\s+${n}\\b(?!\\s*[,\\]}])`).test(src);
}

/**
 * What a tag renders when its parent binds the name itself: a component the
 * parent declares in its own lines (`const Row = ({ row }) => <tr />` in a
 * table's body), else nothing. Any other local is no node, and a same-named
 * component elsewhere is only a guess at what it holds.
 */
function declaredInside(ctx: ResolutionContext, name: string, parent: Node, child: Node): Node | undefined {
  const inside = (n: Node) => n.id !== parent.id && n.filePath === parent.filePath &&
    n.startLine >= parent.startLine && n.startLine <= parent.endLine;
  if (inside(child)) return child;
  return ctx.getNodesByName(name).find((n) => JSX_CHILD_KINDS.has(n.kind) && inside(n));
}

/**
 * What a function's span holds: each tag's name and the line of its first tag
 * (0 while only type argument or parameter lists name it, `opensTag`), the
 * names it also writes outside a tag (`writtenBare`), its code, and whether
 * that code destructures a name by a line (`destructuredBy`).
 */
type SpanTags = { tags: Map<string, number>; bare: Set<string>; src: string; destructured: Map<string, boolean> };

/** The tags `src`, a function's lines from `startLine`, holds. */
function spanTags(src: string, startLine: number): SpanTags {
  const names: SpanTags = { tags: new Map<string, number>(), bare: new Set<string>(), src, destructured: new Map<string, boolean>() };
  if (src.includes('</') || src.includes('/>')) {
    let line = startLine;
    let counted = 0;
    JSX_TAG_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = JSX_TAG_RE.exec(src))) {
      for (let nl = src.indexOf('\n', counted); nl !== -1 && nl < m.index; nl = src.indexOf('\n', nl + 1)) line++;
      counted = m.index;
      if (!names.tags.get(m[1]!)) names.tags.set(m[1]!, opensTag(src, m.index, m[1]!) ? line : 0);
    }
    // Every word the code writes outside a tag, read once when the tags are
    // many: searched for name by name, a file of eight thousand components
    // read itself that many times.
    const bare = names.tags.size > 16 ? wordsWrittenBare(src) : null;
    for (const [name, first] of names.tags) {
      if (first && (bare && /^[\w$]+$/.test(name) ? bare.has(name) : writtenBare(src, name))) names.bare.add(name);
    }
  }
  return names;
}

/** Every word (a run of `[\w$]`) `src` writes other than in a tag: what writtenBare answers for each of them. */
function wordsWrittenBare(src: string): Set<string> {
  const words = new Set<string>();
  const word = /[\w$]+/g;
  for (let m = word.exec(src); m; m = word.exec(src)) {
    const at = m.index;
    if (src[at - 1] === '<' || (src[at - 1] === '/' && src[at - 2] === '<')) continue;
    words.add(m[0]);
  }
  return words;
}

/**
 * Whether `fn`'s code (`names`, its span) binds `name` by `line`: a `const`,
 * a parameter (`jsCodeBindsName`) or a destructured name (`destructures`).
 * Only a name it also writes outside a tag can be bound there.
 */
function scopeBinds(names: SpanTags, fn: Node, name: string, line: number, file: string, ctx: ResolutionContext): boolean {
  return names.bare.has(name) &&
    (jsCodeBindsName(name, fn, file, line, ctx) || destructuredBy(names, name, line - fn.startLine));
}

/** The functions among `parents` whose lines hold `fn`'s, innermost first. */
function functionsAround(parents: Node[], fn: Node): Node[] {
  const around: Node[] = [];
  for (const n of parents) {
    if (n.startLine <= fn.startLine && n.endLine >= fn.endLine &&
        (n.startLine !== fn.startLine || n.endLine !== fn.endLine)) around.push(n);
  }
  return around.sort((a, b) => b.startLine - a.startLine || a.endLine - b.endLine);
}

/** Whether a span's code destructures `name` through its `index`th line (`destructures`), once per span, line and name. */
function destructuredBy(names: SpanTags, name: string, index: number): boolean {
  const key = `${index}\0${name}`;
  let binds = names.destructured.get(key);
  if (binds === undefined) names.destructured.set(key, (binds = destructures(names.src, name, lineEnd(names.src, index))));
  return binds;
}

/** Where the `index`th line of `src`, counted from 0, ends. */
function lineEnd(src: string, index: number): number {
  let at = -1;
  for (let i = 0; i <= index; i++) {
    at = src.indexOf('\n', at + 1);
    if (at === -1) return src.length;
  }
  return at;
}

const ID_CHAR = /[\w$]/;
const SPACE = /\s/;
/** How far a bracket walk reads: no pattern or parameter list runs longer. */
const PATTERN_REACH = 10_000;
const CONTROL_HEADS = new Set(['if', 'while', 'for', 'switch', 'with']);
/** After a parameter list: a return type on its line, then `=>` or a body. */
const PARAMETERS_END = /\s*(?::[^=;{}()\n]*)?(?:=>|\{)/y;
/** After a declaration's pattern: its type, then a `require(…)` or `import(…)` value. */
const IMPORTED_VALUE = /\s*(?::[^=;]*)?=\s*(?:await\s+)?(?:require|import)\s*\(/y;

/**
 * Whether `src`, before `end`, binds `name` in a destructuring pattern: a
 * declaration's (excalidraw's example app: `const { Sidebar, Footer,
 * WelcomeScreen } = excalidrawLib`; `const [Panel] = useState(…)`) or a
 * parameter's (refine's `({ children, Header, Footer, Sider }) =>`, `({ icon:
 * Icon }) =>`), nested patterns included. A key a pattern renames binds
 * nothing (`{ footer: Footer }` binds `Footer`), nor does a default value
 * (`{ Icon = DefaultIcon }`) or a type literal after the pattern (`}: {
 * footer: Footer }`), and a declaration of `require(…)` or `import(…)` binds
 * the module's own export, which links as an import does. `src` is code
 * (`jsxCode`), so a bracket in a string is blank.
 */
function destructures(src: string, name: string, end: number): boolean {
  for (let at = src.indexOf(name); at !== -1 && at < end; at = src.indexOf(name, at + name.length)) {
    if (bindingElementAt(src, at, name.length)) return true;
  }
  return false;
}

/** Where a destructuring declaration's pattern opens: `const {`, `let [`. */
const DESTRUCTURING_DECLARATION = /\b(?:const|let|var)\s*[{[]/g;

/**
 * The patterns `code` destructures at its top, as [opener, closer] pairs: a
 * declaration's outside every brace, so in no function, class or block, and
 * never a top-level callback's parameter. Braces alone are counted: JSX text
 * may hold a stray `(` or `[`, never a `{` that opens no expression, and
 * `code` (`jsxCode`) balances them.
 */
function topLevelPatterns(code: string): Array<[number, number]> {
  const patterns: Array<[number, number]> = [];
  let depth = 0;
  let at = 0;
  DESTRUCTURING_DECLARATION.lastIndex = 0;
  for (let m = DESTRUCTURING_DECLARATION.exec(code); m; m = DESTRUCTURING_DECLARATION.exec(code)) {
    for (; at < m.index; at++) {
      if (code[at] === '{') depth++;
      else if (code[at] === '}') depth--;
    }
    if (depth !== 0) continue;
    const open = m.index + m[0].length - 1;
    const close = matchingCloser(code, open);
    if (close > open) patterns.push([open, close]);
  }
  return patterns;
}

/**
 * Whether one of `patterns` in `code` binds `name` (`bindingElementAt`), so
 * not in a declaration of `require(…)` or `import(…)`.
 */
function patternsBind(code: string, patterns: Array<[number, number]>, name: string): boolean {
  for (const [open, close] of patterns) {
    for (let at = code.indexOf(name, open); at !== -1 && at < close; at = code.indexOf(name, at + name.length)) {
      if (bindingElementAt(code, at, name.length)) return true;
    }
  }
  return false;
}

/**
 * Whether the name at `at` is an element of a pattern that binds it — `{
 * Name }`, `{ ...Name }`, `{ key: Name }`, `[Name]` — followed by the next
 * element, the pattern's end or a default.
 */
function bindingElementAt(code: string, at: number, length: number): boolean {
  if (ID_CHAR.test(code[at - 1] ?? '') || ID_CHAR.test(code[at + length] ?? '')) return false;
  const next = skipSpace(code, at + length, 1);
  const after = code[next];
  if (after !== ',' && after !== '}' && after !== ']' &&
      (after !== '=' || code[next + 1] === '=' || code[next + 1] === '>')) return false;
  let prev = skipSpace(code, at - 1, -1);
  // A rest element; any other `.` reads a member.
  if (code[prev] === '.') {
    if (code[prev - 1] !== '.' || code[prev - 2] !== '.') return false;
    prev = skipSpace(code, prev - 3, -1);
  }
  let opener = prev;
  if (code[prev] === ',') {
    opener = enclosingOpener(code, prev - 1);
  } else if (code[prev] === ':') {
    // A rename's target: its key opens an element of an object pattern.
    if (!keyOpensElement(code, prev)) return false;
    opener = enclosingOpener(code, prev - 1);
    if (code[opener] !== '{') return false;
  }
  return (code[opener] === '{' || code[opener] === '[') && bindsPattern(code, opener, 0);
}

/**
 * Whether the `{` or `[` at `opener` opens a pattern that binds its names: a
 * declaration's, unless it declares an import, or a parameter's — itself or
 * through the patterns it nests in.
 */
function bindsPattern(code: string, opener: number, depth: number): boolean {
  if (depth > 8) return false;
  const p = skipSpace(code, opener - 1, -1);
  const c = code[p];
  if (c === '(') return opensParameters(code, p);
  if (c === '[') return bindsPattern(code, p, depth + 1);
  if (c === ',') {
    const q = enclosingOpener(code, p - 1);
    if (code[q] === '(') return opensParameters(code, q);
    return code[q] === '[' && bindsPattern(code, q, depth + 1);
  }
  if (c === ':') {
    // `{ key: { … } }` nests a pattern; `props: {` and `}: {` annotate a type.
    if (!keyOpensElement(code, p)) return false;
    const q = enclosingOpener(code, p - 1);
    return code[q] === '{' && bindsPattern(code, q, depth + 1);
  }
  if (!ID_CHAR.test(c ?? '')) return false;
  const word = wordEndingAt(code, p);
  if (word !== 'const' && word !== 'let' && word !== 'var') return false;
  const close = matchingCloser(code, opener);
  if (close < 0) return false;
  IMPORTED_VALUE.lastIndex = close + 1;
  return !IMPORTED_VALUE.test(code);
}

/**
 * Whether the `(` at `paren` opens a parameter list: an arrow or a body
 * follows it, and no control-flow keyword precedes it (`if ([a, B].includes(x)) {`).
 */
function opensParameters(code: string, paren: number): boolean {
  const p = skipSpace(code, paren - 1, -1);
  if (ID_CHAR.test(code[p] ?? '') && CONTROL_HEADS.has(wordEndingAt(code, p))) return false;
  const close = matchingCloser(code, paren);
  if (close < 0) return false;
  PARAMETERS_END.lastIndex = close + 1;
  return PARAMETERS_END.test(code);
}

/** Whether a property key ends at the `:` at `colon` and opens its element: `{ key:`, `, 'key':`, `, [key]:`. */
function keyOpensElement(code: string, colon: number): boolean {
  let k = skipSpace(code, colon - 1, -1);
  const c = code[k];
  if (c === ']') k = enclosingOpener(code, k - 1) - 1;
  else if (c === '"' || c === "'") k = code.lastIndexOf(c, k - 1) - 1;
  else if (ID_CHAR.test(c ?? '')) while (k >= 0 && ID_CHAR.test(code[k]!)) k--;
  else return false;
  const b = code[skipSpace(code, k, -1)];
  return b === '{' || b === ',';
}

/** The `(`, `[` or `{` around `from`, past balanced brackets; -1 when none is near. */
function enclosingOpener(code: string, from: number): number {
  let depth = 0;
  for (let i = from, stop = Math.max(0, from - PATTERN_REACH); i >= stop; i--) {
    const c = code[i];
    if (c === ')' || c === ']' || c === '}') depth++;
    else if (c === '(' || c === '[' || c === '{') {
      if (depth === 0) return i;
      depth--;
    }
  }
  return -1;
}

/** The bracket that closes the one at `open`; -1 when none is near. */
function matchingCloser(code: string, open: number): number {
  let depth = 0;
  for (let i = open, stop = Math.min(code.length, open + PATTERN_REACH); i < stop; i++) {
    const c = code[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if ((c === ')' || c === ']' || c === '}') && --depth === 0) return i;
  }
  return -1;
}

/** The identifier that ends at `end`. */
function wordEndingAt(code: string, end: number): string {
  let start = end;
  while (start > 0 && ID_CHAR.test(code[start - 1]!)) start--;
  return code.slice(start, end + 1);
}

function skipSpace(code: string, at: number, step: 1 | -1): number {
  while (at >= 0 && at < code.length && SPACE.test(code[at]!)) at += step;
  return at;
}

/**
 * Phase 5: React JSX child rendering. A component that returns `<Child .../>`
 * mounts Child — React calls it — but JSX instantiation isn't a static call edge,
 * so a render tree (App.render → StaticCanvas → renderStaticScene) breaks at the
 * JSX hop. Link parent → each capitalized JSX child it renders. A parent is a
 * method, function or component — or, for a tag outside all of those, the
 * top-level value or the file that holds it (#2587), as for a plain call
 * there. File-oriented
 * (read each JSX file once). Precision gates: the parent must write the name as
 * a tag in its code, not in a comment, a string or a template (react-router's
 * "You cannot render a <Router> inside another <Router>"; `jsxCode`), and
 * not only in a type argument or parameter list (`useState<User>()`,
 * `<Entry extends BaseEntity>(…) =>`; outline's `<PaginatedList<Document>`
 * read its `Document` model class as a child), and the name must resolve to a
 * component/function/class node, or to a value the file declares itself (see
 * `jsxChild`). A name the parent, or a function around it, binds by the
 * parent's first tag — a parameter, or a `const` like outline's `const Content
 * = variant === "dropdown" ? DropdownMenu.SubContent : ContextMenu.SubContent`
 * — is that local, and renders only a component declared inside that function
 * (`declaredInside`). So is a name it destructures (`destructures`): refine's
 * `Layout({ children, Header, Footer, Sider })` rendered another example's
 * `Footer`, and excalidraw's example app rendered the `Sidebar` of its own
 * `ExampleSidebar.tsx` for the library's, out of `const { Sidebar, Footer } =
 * excalidrawLib`. A name the file destructures at its top, like refine's
 * `const { Title, Text } = Typography`, is a local of every function in it
 * (`topLevelPatterns`). A destructured name keeps linking for a bare call —
 * `const { t } = useI18n()` is that function more often than not — but a
 * tag's is a component the props or a library hand in, which is no node here.
 */
export async function reactJsxChildEdges(
  context: ResolutionContext, onYield: MaybeYield, scope?: JsxSynthesisScope,
): Promise<Edge[]> {
  const { context: ctx, reads } = createJsxSynthesisReads(context, scope !== undefined);
  let scannedFiles = 0;
  const edges: Edge[] = [];
  const seen = new Set<string>();
  const PARENT_KINDS = new Set(['method', 'function', 'component']);
  const VALUE_PARENT_KINDS = new Set(['constant', 'variable']);
  // Once per module and export for the whole pass: what a tag imported from
  // the project renders. The lookup reads and comment-strips the module.
  const exports = new Map<string, Node | null>();
  const exportOf = (module: string, exported: string): Node | null =>
    reads.memo(exports, `${module}\0${exported}`, () => {
      const id = exportedComponent(module, exported, ctx);
      return id ? ctx.getNodeById?.(id) ?? null : null;
    });
  let scanned = 0;
  for (const file of scope?.files ?? context.getAllFiles()) {
    if ((++scannedFiles & 15) === 0) await onYield();
    if ((++scanned & 255) === 0) await onYield(); // #1091: yield mid-scan on huge graphs
    const content = context.readFile(file);
    const hasTags = content?.includes('</') || content?.includes('/>');
    const wraps = !!content && WRAPPER_CALL_RE.test(content);
    if (!content || (!hasTags && !wraps)) {
      if (scope?.files && content === null && !scope.oversize?.has(file)) throw new Error(`Cannot read indexed JSX source ${file}`);
      if (scope && (scope.files || content === null)) {
        const boundary = JSX_SYNTHESIS_BOUNDARY;
        const pass = JSX_SYNTHESIS_PASS;
        const missing: DerivedRead[] = content === null ? [
          { boundary, pass, partition: file, lookupKind: JSX_SYNTHESIS_CANDIDATE, lookupKey: '', empty: false },
          { boundary, pass, partition: file, lookupKind: 'source', lookupKey: file, empty: true },
        ] : [];
        scope.capture({ boundary, pass, partition: file, reads: missing, proposals: [] });
      }
      continue;
    }
    if (!scope) {
      for (const edge of evaluateFile(file, content, !!hasTags, wraps)) edges.push(edge);
      continue;
    }
    const attempts = reads.inPartition(file, () => {
      reads.read(JSX_SYNTHESIS_CANDIDATE, '');
      reads.read('source', file);
      if (scope.active === false) return [];
      return evaluateFile(file, content, !!hasTags, wraps).map((edge, ordinal) => {
        reads.read(JSX_SYNTHESIS_PAIR, JSON.stringify([edge.source, edge.target]));
        return { pass: JSX_SYNTHESIS_PASS, ordinal, edge, order: { partition: file, file, offset: 0, ordinal } };
      });
    });
    scope.capture({ boundary: JSX_SYNTHESIS_BOUNDARY, pass: JSX_SYNTHESIS_PASS, partition: file,
      reads: reads.reads(file), proposals: attempts });
    for (const { edge } of attempts) edges.push(edge);
  }
  if (scope && !scope.files) scope.capture({
    boundary: JSX_SYNTHESIS_BOUNDARY, pass: JSX_SYNTHESIS_PASS, partition: JSX_SYNTHESIS_RECEIPT.partition,
    reads: [JSX_SYNTHESIS_RECEIPT], proposals: [],
  });
  return edges;

  function evaluateFile(file: string, content: string, hasTags: boolean, wraps: boolean): Edge[] {
    const edges: Edge[] = [];
    // File-level language gate, not merely a project-level one: mixed C/JS
    // monorepos must not interpret `"<Foo/>"` inside C as JSX (#1560). A
    // TypeScript `.ts` file holds no JSX either: a `<Name>` there is a type
    // assertion or text, like outline's OpenSearch XML template.
    const inFile = ctx.getNodesInFile(file);
    // Once per file and name: the value the file declares under it, if any.
    const ownValues = new Map<string, ReturnType<typeof declaredComponent>>();
    const ownValueOf = (name: string) => {
      if (!ownValues.has(name)) ownValues.set(name, declaredComponent(name, file, ctx));
      return ownValues.get(name);
    };
    // A wrapper component renders the component it wraps, with no tag to read:
    // outline's `const NudeButton = styled(ActionButton)…`, a `memo(Button)`.
    // Without the link a render flow through it ends at the wrapper. The name
    // binds as a tag of that name in this file would, where the file binds it
    // (`wrappedChild`), so a package's `styled(Link)` renders nothing here. Any
    // JS-family file: a styles `.ts` file declares wrappers too.
    if (wraps) {
      let wrapperImports: Map<string, string> | null = null;
      for (const wrapper of inFile) {
        if (wrapper.kind !== 'component' || !JS_FAMILY.includes(wrapper.language)) continue;
        const name = wrappedComponentName(wrapper, ctx);
        if (!name) continue;
        const importsOf = () => (wrapperImports ??= importedFrom(ctx, file, wrapper.language));
        const child = wrappedChild(ctx, name, file, importsOf, ownValueOf, exportOf);
        if (!child || child.id === wrapper.id || crossesCodeBoundary(wrapper.language, child.language)) continue;
        const key = `${wrapper.id}>${child.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        edges.push({
          source: wrapper.id, target: child.id, kind: 'calls', line: wrapper.startLine,
          provenance: 'heuristic',
          metadata: { synthesizedBy: 'jsx-render', via: name, wrapped: true },
        });
      }
    }
    if (!hasTags) return edges;
    const fns = inFile.filter((n) => PARENT_KINDS.has(n.kind) && JSX_FAMILY.includes(n.language));
    // JSX outside every function renders from where a plain call there is
    // attributed (#2587): a top-level `const ICONS = { a: <Icon /> }` from the
    // const, `createRoot(el).render(<App />)` or a test's
    // `it('…', () => render(<Card />))` from the file. Ownership is by line:
    // a value owns the lines of its span no function or class holds and no
    // other value shares; the file, the lines no node but itself, an import,
    // an export or a framework's route holds. So no tag counts twice.
    // The file's lines read as code, split once: a tag in a comment or a
    // string is text (`jsxCode`).
    let code: string | null | undefined;
    const codeOf = () => (code === undefined ? (code = jsxCode(content)) : code);
    let lines: string[] | null = null;
    const holds = (n: Node) => PARENT_KINDS.has(n.kind) || n.kind === 'class';
    let fileNode = inFile.find((n) => n.kind === 'file' && JSX_FAMILY.includes(n.language));
    const owns = new Map<string, (line: number) => boolean>();
    let values: Node[] = [];
    if (fileNode) {
      // Per line: 1 when a function or class holds it, 2 when any other node does.
      const held = new Uint8Array((fileNode.endLine || 0) + 2);
      const valuesOn = new Uint8Array(held.length);
      for (const n of inFile) {
        if (n.kind === 'file' || n.kind === 'import' || n.kind === 'export' || n.kind === 'route' ||
            !n.startLine || !n.endLine) continue;
        const mark = holds(n) ? 1 : 2;
        for (let l = n.startLine; l <= n.endLine && l < held.length; l++) if (held[l] !== 1) held[l] = mark;
      }
      // A top-level value: its first line is in no function or class.
      values = inFile.filter((n) => VALUE_PARENT_KINDS.has(n.kind) && JSX_FAMILY.includes(n.language) &&
        held[n.startLine] !== 1);
      // A line a value shares with another statement (`const root =
      // createRoot(el); root.render(<App />)`) is no one's — not the value's,
      // and not the file's, which owns only lines no node holds: ownership is
      // by line, so its tags get no edge rather than a wrong one. Read as
      // code, so a comment there is no statement.
      const raw = (lines ??= (codeOf() ?? content).split('\n'));
      for (const v of values) {
        for (let l = v.startLine; l <= v.endLine && l < valuesOn.length; l++) if (valuesOn[l]! < 2) valuesOn[l]!++;
        const before = (raw[v.startLine - 1] ?? '').slice(0, v.startColumn ?? 0);
        const after = (raw[v.endLine - 1] ?? '').slice(v.endColumn ?? Infinity);
        if (!/^\s*(?:(?:export|declare|default|const|let|var)\s+)*$/.test(before)) valuesOn[v.startLine] = 2;
        if (!/^[\s;]*$/.test(after)) valuesOn[v.endLine] = 2;
      }
      for (const v of values) owns.set(v.id, (line) => held[line] !== 1 && valuesOn[line] === 1);
      if (held.subarray(1, fileNode.endLine + 1).includes(0)) owns.set(fileNode.id, (line) => !held[line]);
      else fileNode = undefined;
    }
    const parents = [...fns, ...values, ...(fileNode ? [fileNode] : [])];
    if (parents.length === 0) return edges;
    // Read once per file, and only when a name actually turns out ambiguous.
    let imports: Map<string, string> | null = null;
    const importsOf = () =>
      (imports ??= importedFrom(ctx, file, parents[0]!.language));
    // A function renders the tags its own lines hold, so functions that span
    // the same lines share them: every function of a minified bundle spans
    // its one line, and reading that line again per function took 9 to 25 s
    // over go-ethereum's graphiql.min.js (2,234 functions on 980 KB). The
    // file is split once, not once per function, and read as code once: a
    // tag in a comment or a string is text (`jsxCode`).
    // Each name a span holds (`spanTags`), read when a function among the
    // parents is, or a function around one. A parent that owns its lines
    // (#2587) reads only those, the rest left blank, under its own key.
    const tagsBySpan = new Map<string, SpanTags>();
    const spanOf = (fn: Node): SpanTags => {
      const own = owns.get(fn.id);
      const span = own ? fn.id : `${fn.startLine}:${fn.endLine}`;
      let names = tagsBySpan.get(span);
      if (!names) {
        lines ??= (codeOf() ?? content).split('\n');
        const spanLines = lines.slice(fn.startLine - 1, fn.endLine);
        names = spanTags((own ? spanLines.map((text, i) => (own(fn.startLine + i) ? text : '')) : spanLines).join('\n'), fn.startLine);
        tagsBySpan.set(span, names);
      }
      return names;
    };
    // Whether the file destructures a name at its top (`topLevelPatterns`),
    // once per name. Read only off code: a file `jsxCode` can't read binds
    // nothing here.
    let topPatterns: Array<[number, number]> | null = null;
    const topBinds = new Map<string, boolean>();
    const destructuredAtTop = (name: string): boolean => {
      let binds = topBinds.get(name);
      if (binds === undefined) {
        const src = codeOf();
        topPatterns ??= src === null ? [] : topLevelPatterns(src);
        binds = src !== null && topPatterns.length > 0 && patternsBind(src, topPatterns, name);
        topBinds.set(name, binds);
      }
      return binds;
    };
    for (const parent of parents) {
      if (!parent.startLine || !parent.endLine) continue;
      const names = spanOf(parent);
      // The functions around the parent, innermost first, once a tag needs them.
      let around: Node[] | null = null;
      let added = 0;
      for (const [name, line] of names.tags) {
        if (added >= MAX_JSX_CHILDREN) break;
        if (!line) continue;
        let child = jsxChild(ctx, name, file, importsOf, ownValueOf, exportOf);
        if (child) {
          const own = owns.get(parent.id);
          if (own) {
            // A tag the file or a top-level value holds (#2587): a name its own
            // lines declare (`const Card = vi.fn()` in a test's callback), or one
            // the file destructures at its top, is that local.
            if ((names.bare.has(name) && ownLinesBind(name, names.src)) || destructuredAtTop(name)) {
              child = declaredInside(ctx, name, parent, child);
            }
          } else {
            // A name the parent, or a function around it, binds by the parent's
            // first tag is that local: excalidraw's example app destructures
            // `Sidebar` and `Footer` once and renders them in nested `render…`
            // functions too. It renders a component that function declares, if
            // any (`declaredInside`).
            let binder = scopeBinds(names, parent, name, line, file, ctx) ? parent : undefined;
            if (!binder) {
              around ??= functionsAround(fns, parent);
              for (const fn of around) {
                if (scopeBinds(spanOf(fn), fn, name, line, file, ctx)) {
                  binder = fn;
                  break;
                }
              }
            }
            if (binder) child = declaredInside(ctx, name, binder, child);
            // A name the file destructures at its top is every function's local:
            // refine's pages take `const { Title, Text } = Typography` from antd
            // and rendered two other examples' `Title` and `Text`. A function
            // that declares the name inside itself still renders its own.
            else if (destructuredAtTop(name)) child = declaredInside(ctx, name, around?.[around.length - 1] ?? parent, child);
          }
        }
        if (!child || child.id === parent.id || crossesCodeBoundary(parent.language, child.language)) continue;
        const key = `${parent.id}>${child.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        edges.push({
          source: parent.id, target: child.id, kind: 'calls', line: parent.startLine,
          provenance: 'heuristic',
          metadata: { synthesizedBy: 'jsx-render', via: name },
        });
        added++;
      }
    }
    return edges;
  }
}

/**
 * Phase 6: Vue SFC templates. The `.vue` extractor only parses `<script>`, so
 * template usage is invisible — child components and event handlers used ONLY in
 * the template have no edge to them. PascalCase children (`<VPNav/>`) are already
 * caught by reactJsxChildEdges (which scans the SFC component node), so this adds
 * the two Vue-specific shapes:
 *   - kebab-case children: `<el-button>` → `ElButton` component (renders).
 *   - event bindings: `@click="onClick"` / `v-on:submit="save"` → handler method.
 * Scoped to the `<template>` block of `.vue` files; resolution gate (kebab→
 * component, handler→function/method) keeps precision; inline arrows / `$emit`
 * skipped.
 */
async function vueTemplateEdges(ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  let scannedFiles = 0;
  const edges: Edge[] = [];
  const nuxtComponents = await vueNuxtComponents(ctx, onYield);
  for (const file of vueTemplateDomain(ctx)) {
    if ((++scannedFiles & 15) === 0) await onYield();
    for (const edge of vueTemplateFileEdges(file, nuxtComponents, ctx)) edges.push(edge);
  }
  return edges;
}

/**
 * The `.vue` files vueEdges reads, in the pass's order: its domain. The
 * partitioner (INFRA-6812 R9, D6, PR c4) keeps one partition per file.
 */
export function vueTemplateDomain(ctx: ResolutionContext): string[] {
  return ctx.getAllFiles().filter((file) => file.endsWith('.vue'));
}

/**
 * Nuxt auto-imports nested components by a DIRECTORY-PREFIXED name —
 * `components/media/Card.vue` is used as `<MediaCard/>`, not `<Card/>` — but
 * the component node is named by basename (`Card`), so a direct tag match
 * misses it (flat components match by basename and don't need this). Map each
 * nested component's Nuxt name → node (the first in index order) so those
 * template usages resolve. It is vueEdges' domain table: built from every
 * component node, once per run; a file reads it by the tags it names.
 */
export async function vueNuxtComponents(ctx: ResolutionContext, onYield: MaybeYield): Promise<Map<string, Node>> {
  let scanned255 = 0;
  const nuxtComponents = new Map<string, Node>();
  for (const c of (ctx.iterateNodesByKind?.('component') ?? ctx.getNodesByKind('component'))) {
    if ((++scanned255 & 63) === 0) await onYield();
    const nn = nuxtComponentName(c.filePath);
    if (nn && !nuxtComponents.has(nn)) nuxtComponents.set(nn, c);
  }
  return nuxtComponents;
}

/**
 * The names a component answering the Nuxt name `tag` is likely to carry: its
 * file's basename, for each tail of `tag` that starts a word, as written in
 * PascalCase, kebab-case or camelCase (`MediaCard` → `MediaCard`, `media-card`,
 * `mediaCard`, `Card`, `card`).
 */
function nuxtComponentBasenames(tag: string): Set<string> {
  const names = new Set<string>();
  for (let i = 0; i < tag.length; i++) {
    if (tag[i]! < 'A' || tag[i]! > 'Z') continue;
    const tail = tag.slice(i);
    names.add(tail);
    names.add(tail.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase());
    names.add(tail.charAt(0).toLowerCase() + tail.slice(1));
  }
  return names;
}

/**
 * vueEdges for one `.vue` file: the file's template tags → the components they
 * render, and its event bindings → their handlers. Every edge starts at this
 * file's component node, so no other file can emit the same pair. A Nuxt
 * dir-prefixed name is looked up in `nuxtComponents` (vueNuxtComponents); the
 * file records that lookup by key: each basename a component answering the
 * tag can carry, and the chosen component's own name in its file.
 */
export function vueTemplateFileEdges(file: string, nuxtComponents: ReadonlyMap<string, Node>, ctx: ResolutionContext): Edge[] {
  const edges: Edge[] = [];
  const seen = new Set<string>();
  const COMPONENT_KINDS = new Set(['component', 'function', 'class']);
  const HANDLER_KINDS = new Set(['method', 'function']);
  // A composable's returned member may be a fn (`function close(){}`) or an
  // arrow assigned to a const (`const close = () => {}`).
  const RETURN_KINDS = new Set(['method', 'function', 'variable', 'constant']);
  const content = ctx.readFile(file);
  const tpl = content && content.match(/<template[^>]*>([\s\S]*)<\/template>/i)?.[1];
  if (!tpl) return edges;
  const comp = ctx.getNodesInFile(file).find((n) => n.kind === 'component');
  if (!comp) return edges;
  const nuxtComponent = (tag: string): Node | undefined => {
    for (const name of nuxtComponentBasenames(tag)) ctx.observeDependency?.('name', name);
    const c = nuxtComponents.get(tag);
    if (c) ctx.observeDependency?.('file-name', JSON.stringify([c.filePath, c.name]), false);
    return c;
  };

  // Composable-destructure map: alias → { composable, key }. Lets us resolve a
  // template handler that isn't a local function but a destructured composable
  // return (`@click="closeSidebar"` ← `const { close: closeSidebar } = useSidebarControl()`).
  const script = content.match(/<script[^>]*>([\s\S]*?)<\/script>/i)?.[1] ?? '';
  const destructured = new Map<string, { composable: string; key: string }>();
  VUE_DESTRUCTURE_RE.lastIndex = 0;
  let dm: RegExpExecArray | null;
  while ((dm = VUE_DESTRUCTURE_RE.exec(script))) {
    if (!/^use[A-Z]/.test(dm[2]!)) continue; // composables / hooks only
    for (const part of dm[1]!.split(',')) {
      const pm = part.trim().match(/^(\w+)\s*(?::\s*(\w+))?$/); // key | key: alias
      if (pm) destructured.set(pm[2] || pm[1]!, { composable: dm[2]!, key: pm[1]! });
    }
  }

  let added = 0;
  const addEdge = (target: Node | undefined, meta: Record<string, unknown>) => {
    if (added >= MAX_JSX_CHILDREN || !target || target.id === comp.id ||
        crossesCodeBoundary(comp.language, target.language)) return;
    const k = `${comp.id}>${target.id}>${meta.synthesizedBy}`;
    if (seen.has(k)) return;
    seen.add(k);
    edges.push({ source: comp.id, target: target.id, kind: 'calls', line: comp.startLine, provenance: 'heuristic', metadata: meta });
    added++;
  };
  // Prefer a target in THIS SFC (handlers live in the same file's script) —
  // avoids cross-file mis-match when a name repeats across a monorepo. A name
  // the SFC imports from a package (`import { NButton } from 'naive-ui'`) is
  // the package's: no other project symbol, nor a Nuxt auto-imported
  // component (`fallback`), is what it renders or calls.
  const resolve = (name: string, kinds: Set<string>, fallback?: Node): Node | undefined => {
    const matches = ctx.getNodesByName(name).filter((n) => kinds.has(n.kind) && !isManualMockHiddenFrom(n.filePath, file));
    const local = matches.find((n) => n.filePath === file);
    if (local || importedFromPackage(ctx, name, file)) return local;
    return matches[0] ?? fallback;
  };

  let m: RegExpExecArray | null;
  VUE_KEBAB_RE.lastIndex = 0;
  while ((m = VUE_KEBAB_RE.exec(tpl))) {
    const tag = kebabToPascal(m[1]!);
    addEdge(resolve(tag, COMPONENT_KINDS, nuxtComponent(tag)), { synthesizedBy: 'jsx-render', via: m[1] });
  }
  // PascalCase component tags. Try a direct name match first (flat components
  // and explicit registrations), then the Nuxt dir-prefixed auto-import name
  // (`<MediaCard>` → components/media/Card.vue). Built-ins match neither → no edge.
  VUE_PASCAL_RE.lastIndex = 0;
  while ((m = VUE_PASCAL_RE.exec(tpl))) {
    const tag = m[1]!;
    addEdge(resolve(tag, COMPONENT_KINDS, nuxtComponent(tag)), { synthesizedBy: 'jsx-render', via: tag });
  }
  VUE_HANDLER_RE.lastIndex = 0;
  while ((m = VUE_HANDLER_RE.exec(tpl))) {
    const event = m[1]!;
    const expr = m[2]!.trim();
    if (expr.includes('=>') || expr.startsWith('$')) continue; // inline arrow / $emit
    // `@click="save"` names a method Vue calls with the event. A handler that
    // is an expression — `save(item)`, `emit('close')`, `open = true` — is
    // the template's own code: the Vue extractor records its calls, on their
    // line (#2340), so resolving its leading name here too doubled those
    // edges and bound `emit(…)` / `open = …` to any function of that name.
    const name = expr.match(/^([A-Za-z_$][\w$]*)\s*(?:\(|$)/)?.[1];
    if (!name) continue;
    const direct = name === expr ? resolve(name, HANDLER_KINDS) : undefined;
    if (direct) { addEdge(direct, { synthesizedBy: 'vue-handler', event }); continue; }
    // Composable-destructure handler → resolve to the composable's returned fn.
    const d = destructured.get(name);
    if (!d) continue;
    const composable = resolve(d.composable, HANDLER_KINDS);
    // Resolve to the SPECIFIC returned member (e.g. `close`) defined in the
    // composable's file. No fallback to the composable itself — the component
    // already has a static `useX()` call edge, so that would just be redundant
    // and less precise.
    const keyFn = composable
      ? ctx.getNodesByName(d.key).find((n) => RETURN_KINDS.has(n.kind) && n.filePath === composable.filePath)
      : undefined;
    if (keyFn) addEdge(keyFn, { synthesizedBy: 'vue-handler', event, via: d.composable });
  }
  return edges;
}

/**
 * React Native cross-language event channel (Phase 3 of the mixed-iOS/RN
 * bridging effort). Same shape as `eventEmitterEdges` but cross-language:
 *
 *   Native (ObjC, on RCTEventEmitter subclass):
 *     [self sendEventWithName:@"locationUpdate" body:@{...}];
 *
 *   Native (Java/Kotlin, via the JS module dispatcher):
 *     emitter.emit("locationUpdate", body);
 *     reactContext.getJSModule(RCTDeviceEventEmitter.class).emit("locationUpdate", body);
 *
 *   JS (subscriber):
 *     new NativeEventEmitter(NativeModules.Geo).addListener("locationUpdate", handler);
 *     DeviceEventEmitter.addListener("locationUpdate", handler);
 *
 * Synthesize: native dispatch site → JS handler, keyed by the literal
 * event name. A NAMED handler (`addListener('x', handleX)`) is the target
 * when it is a node; an unnamed one — a parameter passed through, or an
 * inline `(data) => {…}` written in a `useEffect` — is attributed to the
 * enclosing function, where the event demonstrably lands. (The in-language
 * synthesizer stays named-only; this channel pairs across a language
 * boundary on a literal, which is the evidence that makes the wider
 * attribution safe.)
 *
 * Provenance `'heuristic'`, synthesizedBy `'rn-event-channel'`.
 */
// ObjC's `[self sendEventWithName:@"X" body:...]` shape (bracket syntax,
// `@` string literals).
const RN_OBJC_SEND_RE = /\bsendEventWithName\s*:\s*@"([^"]+)"/g;
// Swift's `sendEvent(withName: "X", body: ...)` shape — same RCTEventEmitter
// method, different call syntax. Both Objective-C and Swift subclass
// RCTEventEmitter so this catches the Swift-side equivalent emission sites
// (e.g. RNFusedLocation.swift's `sendEvent(withName: "geolocationDidChange",
// body: locationData)`).
const RN_SWIFT_SEND_RE = /\bsendEvent\s*\(\s*withName\s*:\s*"([^"]+)"/g;
// JVM-side emitter calls: `emitter.emit("X", body)`. Matches both Java
// and Kotlin syntax because the call form is identical. Restricted to
// JVM source files in the consumer so we don't re-process JS emits
// (which `eventEmitterEdges` already handles).
const RN_JVM_EMIT_RE = /\.emit\s*\(\s*"([^"]+)"\s*,/g;
// Custom `sendEvent(reactContext, "X", body)` wrapper — extremely common
// (react-native-device-info and many libs wrap `DeviceEventManagerModule…emit`
// behind a helper whose `.emit(eventName, …)` uses a VARIABLE, so RN_JVM_EMIT_RE
// misses it; the literal lives in the wrapper CALL instead). Captures the first
// string literal inside a `sendEvent(...)` call. `[^;{}]*?` keeps it on one
// statement and stops at a block boundary, so the wrapper DEFINITION (whose `(`
// is followed by `… ) {`) never matches. Multi-line tolerant. (java/kotlin/swift)
const RN_NATIVE_SENDEVENT_RE = /\bsendEvent\s*\([^;{}]*?"([^"]+)"/g;

// The same calls with the event named by a CONSTANT — NetInfo listens with
// `addListener(PrivateTypes.DEVICE_CONNECTIVITY_EVENT, …)`, many libraries emit
// with `.emit(EVENT_NAME, …)` or `sendEventWithName:kLocationEvent`.
const RN_OBJC_SEND_CONST_RE = /\bsendEventWithName\s*:\s*([A-Za-z_]\w*)\b/g;
const RN_SWIFT_SEND_CONST_RE = /\bsendEvent\s*\(\s*withName\s*:\s*([A-Za-z_][\w.]*)/g;
const RN_JVM_EMIT_CONST_RE = /\.emit\s*\(\s*([A-Za-z_][\w.]*)\s*,/g;
const RN_NATIVE_SENDEVENT_CONST_RE = /\bsendEvent\s*\(\s*[A-Za-z_][\w.]*\s*,\s*([A-Za-z_][\w.]*)\s*,/g;
const RN_JS_LISTEN_CONST_RE = /\.(?:on|once|addListener)\(\s*((?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*)\s*,\s*([A-Za-z_$][\w$.]*|(?:async\s*)?(?:\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>|function\s*\())/g;

const CONSTANT_KINDS = new Set<NodeKind>(['constant', 'variable', 'field', 'property', 'enum_member']);

/** The literal a declaration of `name` at `n`'s first line gives it, or null. */
function declaredLiteral(n: Node, name: string, ctx: ResolutionContext): string | null {
  const line = (ctx.getFileLines?.(n.filePath) ?? ctx.readFile(n.filePath)?.split(/\r?\n/))?.[n.startLine - 1] ?? '';
  const at = line.indexOf(name);
  if (at < 0) return null;
  const rest = line.slice(at + name.length);
  const m = /^\s*(?::[^=;]*)?[=:]\s*@?(["'`])([^"'`]+)\1/.exec(rest) ?? /^\s+@?(")([^"]+)"/.exec(rest);
  return m ? m[2]! : null;
}

/**
 * The string an event-name constant holds, read off its declaration line:
 * `export const DEVICE_CONNECTIVITY_EVENT = 'netInfo.networkStatusDidChange'`,
 * `static final String EVENT = "x"`, `const val EVENT = "x"`,
 * `NSString *const kEvent = @"x"`, `#define kEvent @"x"`, `static let event = "x"`,
 * an enum case `Changed = 'changed'`.
 *
 * Scoped as the language scopes the name, never by the name alone — a
 * parameter `eventName` is not some test's `eventName = "pong"`:
 * - a bare `NAME` is a declaration in the same file, or (JS) the one an
 *   import of that name points at;
 * - `Owner.NAME` is a declaration inside `Owner`, or (JS) `NAME` in the file
 *   a namespace import `Owner` points at.
 * Null unless those declarations agree on one literal.
 */
function constantEventName(expr: string, file: string, ctx: ResolutionContext, memo: Map<string, string | null>): string | null {
  const key = `${file}\0${expr}`;
  if (memo.has(key)) return memo.get(key)!;
  const parts = expr.replace(/\.rawValue$/, '').split('.');
  const name = parts[parts.length - 1]!;
  const owner = parts.length > 1 ? parts[parts.length - 2]! : null;
  let value: string | null = null;
  if (/^[A-Za-z_$][\w$]*$/.test(name) && name !== 'this' && (parts.length <= 2 || parts[0] !== 'this')) {
    const declaredIn = (f: string) => nodesNamed(ctx, f, name).filter((n) => n.name === name && CONSTANT_KINDS.has(n.kind));
    const js = /\.(?:[cm]?[jt]sx?)$/.test(file);
    const language: Language = /\.tsx$/.test(file) ? 'tsx' : /\.[cm]?ts$/.test(file) ? 'typescript' : file.endsWith('.jsx') ? 'jsx' : 'javascript';
    const importedFile = (local: string): string | null => {
      if (!js) return null;
      const binding = ctx.getImportMappings(file, language).find((m) => m.localName === local);
      return binding ? resolveImportPath(binding.source, file, language, ctx) : null;
    };
    let decls: Node[] = [];
    if (owner === null) {
      decls = declaredIn(file);
      if (decls.length === 0) {
        const from = importedFile(name);
        if (from) decls = declaredIn(from);
      }
    } else {
      const from = importedFile(owner);
      decls = from
        ? declaredIn(from)
        : ctx.getNodesByName(name).filter((n) => CONSTANT_KINDS.has(n.kind) && new RegExp(`(?:^|[.:])${escapeRegExp(owner)}(?:[.:]|$)`).test(n.qualifiedName.slice(0, n.qualifiedName.lastIndexOf(name))));
    }
    const values = new Set(decls.map((n) => declaredLiteral(n, name, ctx)).filter((v): v is string => v !== null));
    value = values.size === 1 ? [...values][0]! : null;
  }
  memo.set(key, value);
  return value;
}

const RN_LISTENER_EXTENSIONS: Readonly<Record<string, true>> = {
  '.js': true, '.jsx': true, '.ts': true, '.tsx': true, '.mjs': true, '.cjs': true,
};

/**
 * A synthesis pass evaluated as partitions (INFRA-6812 R9 c3, D6): `evaluateAll`
 * runs the partition code over every partition of the pass's domain, and the
 * partitioner runs the same code over a scoped sync's selection.
 */
type PartitionedSynthPass = Required<Pick<SynthPassEvaluator, 'evaluateAll' | 'partitioner'>>;

/**
 * A partitioned pass's edges in one run with no reads recorded (the
 * `SYNTH_PASSES` entry's `run`), in emit order. A pass that reads only its
 * context, or only its QueryBuilder, is handed no other.
 */
async function partitionedEdges(
  pass: PartitionedSynthPass, name: string, onYield: MaybeYield, ctx?: ResolutionContext, queries?: QueryBuilder,
): Promise<Edge[]> {
  const edges: Edge[] = [];
  const view = { reads: new SynthesisReads(SYNTH_PASS_BOUNDARY, name, false), ctx, queries } as CapturedView;
  await pass.evaluateAll(view, (proposal) => { edges.push(proposal.edge); }, onYield);
  return edges;
}

/** Emit a partition's edges unordered, with run-order ordinals. */
function unorderedEmits(emit: SynthesisEmit): (partition: string, edge: Edge) => void {
  let ordinal = 0;
  return (partition, edge) => emit({ partition, source: edge.source, target: edge.target, edge, ordered: false, ordinal: ordinal++ });
}

/**
 * rnEventEdgesList's partitions: one per event name (`event:<name>`), holding the
 * reads of every site that sends or listens to it, and one per file whose
 * constant event names resolve to no single literal (`pending:<file>`), holding
 * those resolutions' reads so a later declaration re-runs them. Each partition's
 * site files are in its stored `source` reads; a scoped run adds the changed files.
 */
const RN_EVENT_PASS = 'rnEventEdgesList';
const RN_EVENT_PREFIX = 'event:';
const RN_PENDING_PREFIX = 'pending:';
/**
 * The marker of a constant-named site, key `JSON[file, offset]`, in the partition
 * its name resolved to. No edit touches it: a scoped run reads it to tell a site
 * of an unchanged file that stayed in an unselected partition from one whose
 * constant now names another event.
 */
const RN_EVENT_SITE = 'rn-event-site';

/** One send or listen site of a file, in the order the pass visits a file's sites. */
interface RnEventSite {
  readonly role: 'dispatch' | 'named' | 'inline' | 'constant-listener';
  /** The match offset in the file's text. */
  readonly index: number;
  /** The event: a literal, or a constant's value; null for a constant with no single literal. */
  readonly event: string | null;
  /** The expression of a constant-named site. */
  readonly constant?: string;
  /** The handler argument of a named or constant-named listener. */
  readonly arg?: string;
}

interface RnEventFile {
  readonly file: string;
  readonly sites: readonly RnEventSite[];
}

// `.addListener('x', fn)` (a handler symbol, or a wrapper's parameter) and the inline form
// `.addListener('x', (data) => {…})` / `function () {…}`.
const RN_ADDLISTENER_ANY = /\.(?:on|once|addListener)\(\s*['"]([^'"]+)['"]\s*,\s*([A-Za-z_][\w.]*)/g;
const RN_ADDLISTENER_INLINE =
  /\.(?:on|once|addListener)\(\s*['"]([^'"]+)['"]\s*,\s*(?:async\s*)?(?:\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>|function\s*\()/g;

/** The file's side of the channel, by extension; undefined for a file the pass never reads. */
function rnEventFileKind(file: string): 'objc' | 'swift' | 'jvm' | 'listener' | undefined {
  const extension = file.slice(file.lastIndexOf('.'));
  if (extension === '.m' || extension === '.mm') return 'objc';
  if (extension === '.swift') return 'swift';
  if (extension === '.java' || extension === '.kt') return 'jvm';
  return Object.hasOwn(RN_LISTENER_EXTENSIONS, extension) ? 'listener' : undefined;
}

/**
 * A file's sites in the pass's order: native sends (ObjC `sendEventWithName:`
 * only in `.m`/`.mm`; Swift `sendEvent(withName:)` and the `sendEvent(…, "X")`
 * wrapper; JVM `.emit("X", …)` and the wrapper), then JS subscriptions, only in
 * JS-family files (a native `addListener:` is another thing): named handlers,
 * inline listeners, constant-named listeners. `resolve` names a constant's event.
 */
function rnEventSites(file: string, content: string, resolve: (expr: string) => string | null): RnEventSite[] {
  const sites: RnEventSite[] = [];
  const literal = (role: RnEventSite['role'], re: RegExp) => {
    for (const m of content.matchAll(re)) if (m[1]) sites.push({ role, index: m.index!, event: m[1], arg: m[2] });
  };
  const constant = (role: RnEventSite['role'], re: RegExp) => {
    for (const m of content.matchAll(re)) sites.push({ role, index: m.index!, event: resolve(m[1]!), constant: m[1]!, arg: m[2] });
  };
  switch (rnEventFileKind(file)) {
    case 'objc':
      literal('dispatch', RN_OBJC_SEND_RE);
      constant('dispatch', RN_OBJC_SEND_CONST_RE);
      break;
    case 'swift':
      literal('dispatch', RN_SWIFT_SEND_RE);
      literal('dispatch', RN_NATIVE_SENDEVENT_RE);
      constant('dispatch', RN_SWIFT_SEND_CONST_RE);
      break;
    case 'jvm':
      literal('dispatch', RN_JVM_EMIT_RE);
      literal('dispatch', RN_NATIVE_SENDEVENT_RE);
      constant('dispatch', RN_JVM_EMIT_CONST_RE);
      constant('dispatch', RN_NATIVE_SENDEVENT_CONST_RE);
      break;
    case 'listener':
      literal('named', RN_ADDLISTENER_ANY);
      literal('inline', RN_ADDLISTENER_INLINE);
      constant('constant-listener', RN_JS_LISTEN_CONST_RE);
      break;
  }
  return sites;
}

/**
 * One evaluation's file texts and constant resolutions, each read once: the read
 * is saved with the memo entry and recorded in every partition that uses it.
 */
function rnEventSession(view: CapturedView) {
  const texts = new Map<string, string | null>();
  const constants = new Map<string, string | null>();
  const session = {
    text: (file: string) => view.reads.memo(texts, file, () => view.ctx.readFile(file)),
    resolve: (file: string, expr: string) =>
      view.reads.memo(constants, JSON.stringify([file, expr]), () => constantEventName(expr, file, view.ctx, new Map())),
    sites(file: string): RnEventSite[] {
      const content = session.text(file);
      return content ? rnEventSites(file, content, (expr) => session.resolve(file, expr)) : [];
    },
  };
  return session;
}

/** Group `file`'s kept sites by partition (its event, or the file when it names none), files in the order given. */
function rnEventGroup(groups: Map<string, RnEventFile[]>, file: string, sites: readonly RnEventSite[], keep: (site: RnEventSite, partition: string) => boolean): void {
  const byPartition = new Map<string, RnEventSite[]>();
  for (const site of sites) {
    const partition = site.event === null ? RN_PENDING_PREFIX + file : RN_EVENT_PREFIX + site.event;
    if (!keep(site, partition)) continue;
    const kept = byPartition.get(partition);
    if (kept) kept.push(site);
    else byPartition.set(partition, [site]);
  }
  for (const [partition, kept] of byPartition) {
    const files = groups.get(partition);
    if (files) files.push({ file, sites: kept });
    else groups.set(partition, [{ file, sites: kept }]);
  }
}

/**
 * Evaluate rnEventEdgesList's partitions, in name order, each over its files in
 * path order. A partition records only its sites' reads: each file's text and
 * nodes, a constant's resolution and marker, the handler lookups.
 */
function rnEventPartitions(view: CapturedView, session: ReturnType<typeof rnEventSession>, groups: ReadonlyMap<string, readonly RnEventFile[]>, emit: SynthesisEmit): void {
  const { reads, ctx } = view;
  const out = unorderedEmits(emit);
  for (const partition of [...groups.keys()].sort()) {
    const event = partition.startsWith(RN_EVENT_PREFIX) ? partition.slice(RN_EVENT_PREFIX.length) : null;
    // Native dispatchers (the native method whose body sends the event) and JS
    // handlers (the function or method registered as the listener, with where).
    const dispatchers = new Set<string>();
    const handlers = new Map<string, string>();
    reads.inPartition(partition, () => {
      for (const { file, sites } of groups.get(partition)!) {
        const content = session.text(file) ?? '';
        const nodesInFile = ctx.getNodesInFile(file);
        const lineOf = makeLineAt(content, 1);
        for (const site of sites) {
          if (site.constant !== undefined) {
            session.resolve(file, site.constant);
            reads.read(RN_EVENT_SITE, JSON.stringify([file, site.index]));
          }
          if (event === null) continue;
          const line = lineOf(site.index);
          if (site.role === 'dispatch') {
            const disp = enclosingFn(nodesInFile, line);
            if (disp) dispatchers.add(disp.id);
          } else if (site.role === 'named') {
            // A named handler symbol first (the in-language semantic); else the
            // enclosing function, since a subscribe wrapper's parameter fires
            // through it on its way to user code; else, for the JS object-literal
            // API shape (`const Foo = { watchX(…) { … addListener(…) … } }`,
            // whose method shorthand is no method node), the smallest enclosing
            // `constant`/`variable`, the surface a caller imports.
            const arg = site.arg!;
            const bareName = arg.includes('.') ? arg.slice(arg.lastIndexOf('.') + 1) : arg;
            let targetId = ctx.getNodesByName(bareName).find((n) => n.kind === 'function' || n.kind === 'method')?.id ?? null;
            if (!targetId) targetId = enclosingFn(nodesInFile, line)?.id ?? null;
            if (!targetId) {
              let smallest: Node | null = null;
              for (const n of nodesInFile) {
                if (n.kind !== 'constant' && n.kind !== 'variable') continue;
                const end = n.endLine ?? n.startLine;
                if (n.startLine <= line && end >= line && (!smallest || n.startLine >= smallest.startLine)) smallest = n;
              }
              targetId = smallest?.id ?? null;
            }
            if (targetId) handlers.set(targetId, `${file}:${line}`);
          } else if (site.role === 'inline') {
            // An inline listener (a component's `useEffect`) lands in its enclosing function.
            const enclosing = enclosingFn(nodesInFile, line);
            if (enclosing && !handlers.has(enclosing.id)) handlers.set(enclosing.id, `${file}:${line}`);
          } else {
            // A constant event name: the handler this file names, never a same-named
            // function elsewhere, else the enclosing function.
            const arg = site.arg!;
            const bare = /^[A-Za-z_$][\w$.]*$/.test(arg) ? arg.slice(arg.lastIndexOf('.') + 1) : null;
            const named = bare ? nodesNamed(ctx, file, bare).find((n) => (n.kind === 'function' || n.kind === 'method') && n.name === bare) : undefined;
            const target = named ?? enclosingFn(nodesInFile, line);
            if (target && !handlers.has(target.id)) handlers.set(target.id, `${file}:${line}`);
          }
        }
      }
    });
    // Same fan-out guard as the in-language channel: generic event names
    // ('change', 'error', 'data') with many handlers or dispatchers cannot be
    // matched precisely without receiver-type info.
    if (event === null || dispatchers.size > EVENT_FANOUT_CAP || handlers.size > EVENT_FANOUT_CAP) continue;
    for (const d of dispatchers) {
      for (const [h, registeredAt] of handlers) {
        if (d === h) continue;
        out(partition, {
          source: d,
          target: h,
          kind: 'calls',
          provenance: 'heuristic',
          metadata: { synthesizedBy: 'rn-event-channel', event, registeredAt },
        });
      }
    }
  }
}

const rnEventPartitioned: PartitionedSynthPass = {
  async evaluateAll(view, emit, onYield) {
    const files = view.reads.inPartition(DOMAIN_PARTITION, () => view.ctx.getAllFiles());
    const session = rnEventSession(view);
    const groups = new Map<string, RnEventFile[]>();
    let scannedFiles = 0;
    for (const file of files.filter((f) => rnEventFileKind(f) !== undefined).sort(compareSynthesisPaths)) {
      if ((++scannedFiles & 15) === 0) await onYield();
      rnEventGroup(groups, file, session.sites(file), () => true);
    }
    rnEventPartitions(view, session, groups, emit);
  },
  partitioner: {
    candidates(change, view) {
      const session = rnEventSession(view);
      const groups = new Map<string, RnEventFile[]>();
      for (const file of change.changedFiles) {
        if (rnEventFileKind(file) === undefined || view.ctx.isIndexedFile?.(file) === false) continue;
        rnEventGroup(groups, file, session.sites(file), () => true);
      }
      const partitions = new Set(groups.keys());
      // A changed constant may name the event of a site in an unchanged file (a
      // declaration added after its listener, a value edited): that event joins.
      for (const node of change.changedNodes) {
        const value = CONSTANT_KINDS.has(node.kind) ? declaredLiteral(node, node.name, view.ctx) : null;
        if (value !== null) partitions.add(RN_EVENT_PREFIX + value);
      }
      return partitions;
    },
    async evaluate(selection, view, emit, onYield) {
      const session = rnEventSession(view);
      const changed = new Set(selection.change.changedFiles);
      const files = new Set<string>();
      for (const file of changed) if (rnEventFileKind(file) !== undefined) files.add(file);
      for (const partition of selection.partitions) {
        if (partition.startsWith(RN_PENDING_PREFIX)) files.add(partition.slice(RN_PENDING_PREFIX.length));
        for (const { kind, key } of selection.priorReads(partition)) if (kind === 'source' && rnEventFileKind(key) !== undefined) files.add(key);
      }
      const markers = new Map<string, ReadonlySet<string>>();
      const markedIn = (partition: string, marker: string) => {
        let marked = markers.get(partition);
        if (!marked) {
          marked = new Set(selection.priorReads(partition).filter(({ kind }) => kind === RN_EVENT_SITE).map(({ key }) => key));
          markers.set(partition, marked);
        }
        return marked.has(marker);
      };
      const groups = new Map<string, RnEventFile[]>();
      let scannedFiles = 0;
      for (const file of [...files].sort(compareSynthesisPaths)) {
        if ((++scannedFiles & 15) === 0) await onYield();
        if (view.ctx.isIndexedFile?.(file) === false) continue;
        rnEventGroup(groups, file, session.sites(file), (site, partition) => {
          if (selection.partitions.has(partition)) return true;
          // A site of a partition this run does not re-run. A literal of an unchanged
          // file is where it was; a constant's marker says whether it was there. A
          // constant that now names an event this run does not re-run falls back.
          const stayed = !changed.has(file) && (site.constant === undefined || markedIn(partition, JSON.stringify([file, site.index])));
          requirePatch(stayed, `unselected-synthesis-partition: ${RN_EVENT_PASS}`);
          return false;
        });
      }
      rnEventPartitions(view, session, groups, emit);
    },
  },
};

async function rnEventEdges(ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  return partitionedEdges(rnEventPartitioned, RN_EVENT_PASS, onYield, ctx);
}

/**
 * Phase 6 — React Native Fabric/Codegen view component bridge.
 *
 * The Fabric framework extractor (`frameworks/fabric.ts`) emits
 * `component` nodes named after the JS-visible component (e.g.
 * `RNSScreenStack`) from each `codegenNativeComponent<Props>('Name')`
 * spec declaration. The native implementation lives in an ObjC++/.mm or
 * Kotlin/Java class whose name follows one of RN's conventions:
 *
 *   - Exact: `RNSScreenStack`
 *   - With suffix: `RNSScreenStackView`, `RNSScreenStackViewManager`,
 *     `RNSScreenStackComponentView`, `RNSScreenStackManager`
 *
 * This synthesizer walks every Fabric component node and looks for a
 * native class matching one of those names; when found, emits a
 * `calls` edge `component → native class` (provenance `'heuristic'`,
 * `synthesizedBy:'fabric-native-impl'`) so trace from JSX usage of the
 * component continues into native.
 *
 * The convention-based suffix lookup is precise: there's no name
 * collision in RN view-manager codebases by design (Codegen output would
 * conflict otherwise).
 */
const FABRIC_NATIVE_SUFFIXES = ['', 'View', 'ViewManager', 'ComponentView', 'Manager'];

/**
 * Expo Modules cross-platform pairing. An Expo Module exposes the SAME
 * JS-visible method (`AsyncFunction("getBatteryLevelAsync")`) from BOTH an iOS
 * (Swift) and an Android (Kotlin) implementation. A JS callsite name-resolves to
 * only ONE of them, so the other platform's impl looked like nothing called it
 * (and editing it showed no blast radius). Link the iOS and Android impls of the
 * same `<module>.<method>` to each other (both directions), so a JS call that
 * reaches one platform reaches the other, and editing either surfaces the JS
 * caller. The Expo method nodes are id-prefixed `expo-module:` and qualified
 * `<file>::<module>.<method>` by the framework extractor.
 */
async function expoCrossPlatformEdges(queries: QueryBuilder, onYield: MaybeYield): Promise<Edge[]> {
  const edges: Edge[] = [];
  let scanned255 = 0;
  for (const key of expoCrossPlatformDomain(queries)) {
    if ((++scanned255 & 63) === 0) await onYield();
    for (const edge of expoCrossPlatformMethodEdges(key, queries)) edges.push(edge);
  }
  return edges;
}

/** The `<module>.<method>` an Expo method node stands for (its qualified name is `<file>::<module>.<method>`). */
export function expoModuleMethodKey(m: Node): string | undefined {
  return m.qualifiedName.split('::').pop() || undefined;
}

/**
 * The `<module>.<method>` keys of the Expo method nodes, in the pass's order (each
 * where its first node comes): expoXPlatEdges's domain. The partitioner (INFRA-6812
 * R9, D6, PR c4) keeps one partition per key.
 */
export function expoCrossPlatformDomain(queries: QueryBuilder): string[] {
  const keys = new Set<string>();
  // The framework extractor makes these nodes from `.swift` and `.kt` files only
  // (frameworks/expo-modules.ts), as swift or kotlin.
  for (const m of queries.iterateNodesByKindIn('method', ['swift', 'kotlin'])) {
    if (!m.id.startsWith('expo-module:')) continue;
    const key = expoModuleMethodKey(m);
    if (key) keys.add(key);
  }
  return [...keys];
}

/**
 * expoXPlatEdges for one `<module>.<method>`: each platform's impl ↔ each other
 * platform's impl. The group's members are the Expo method nodes named `<method>`
 * (the extractor names each node for its method), in the domain's node order.
 */
export function expoCrossPlatformMethodEdges(key: string, queries: QueryBuilder): Edge[] {
  const edges: Edge[] = [];
  const method = key.slice(key.lastIndexOf('.') + 1);
  const group = queries.getNodesByName(method)
    .filter((m) => m.kind === 'method' && m.id.startsWith('expo-module:') && expoModuleMethodKey(m) === key);
  if (group.length < 2) return edges;
  const seen = new Set<string>();
  for (const a of group) {
    for (const b of group) {
      if (a.id === b.id || a.language === b.language) continue; // cross-platform only
      const pair = `${a.id}>${b.id}`;
      if (seen.has(pair)) continue;
      seen.add(pair);
      edges.push({
        source: a.id,
        target: b.id,
        kind: 'calls',
        line: a.startLine,
        provenance: 'heuristic',
        metadata: { synthesizedBy: 'expo-cross-platform', via: a.name },
      });
    }
  }
  return edges;
}

/**
 * Classic React Native NativeModules cross-platform pairing. A native module
 * method (`@ReactMethod` on Android, `RCT_EXPORT_METHOD` on iOS) is implemented
 * on BOTH platforms, but a JS callsite name-resolves to only ONE — so the other
 * platform's impl looked like nothing called it. A native method that HAS a JS
 * caller is a confirmed bridge method; link it to the same-named native method
 * in another language (the other platform's impl) so a JS call reaching one
 * platform reaches the other, and editing either surfaces the JS caller.
 *
 * Names are normalized to the first selector keyword (`getFreeDiskStorage:` →
 * `getFreeDiskStorage`) — that's the JS-visible name, and how the iOS selector
 * lines up with the bare Android method name.
 */
const RN_XPLAT_PASS = 'rnXPlatEdges';
const RN_XPLAT_NATIVE: ReadonlySet<string> = new Set(['java', 'kotlin', 'objc', 'cpp']);
const RN_XPLAT_JS: ReadonlySet<string> = new Set(['typescript', 'tsx', 'javascript', 'jsx']);
// RN module INFRASTRUCTURE methods exist on every native module (called by the
// RN runtime, not user JS), so pairing them by name would cross-link unrelated
// modules in a multi-module repo. Skip them — they aren't user-facing methods.
const RN_XPLAT_INFRA: ReadonlySet<string> = new Set([
  'addListener', 'removeListeners', 'getConstants', 'constantsToExport', 'getName',
  'invalidate', 'initialize', 'getDefaultEventTypes', 'supportedEvents',
  'requiresMainQueueSetup', 'methodQueue',
]);

/** A method's JS-visible name: its first selector keyword. */
function rnXPlatName(name: string): string {
  const i = name.indexOf(':');
  return i >= 0 ? name.slice(0, i) : name;
}

/** Whether a node is a native method that can pair, by its row alone. */
function rnXPlatMember(node: Node): boolean {
  const name = rnXPlatName(node.name);
  return node.kind === 'method' && RN_XPLAT_NATIVE.has(node.language) && name !== '' && !RN_XPLAT_INFRA.has(name);
}

/**
 * Evaluate rnXPlatEdges's partitions, one per JS-visible name (INFRA-6812 R9 c3,
 * D6), each from the ids that can be its members: a partition records its
 * members' node reads, and the JS `calls` edges and callers that make a member a
 * bridge method. Only names with impls in ≥2 native languages can pair, so the
 * per-method JS-caller check only runs for genuine cross-platform candidates.
 */
async function rnXPlatPartitions(
  view: CapturedView, groups: ReadonlyMap<string, Iterable<string>>, known: ReadonlyMap<string, Node>, emit: SynthesisEmit, onYield: MaybeYield,
): Promise<void> {
  const { reads, queries } = view;
  const out = unorderedEmits(emit);
  let scanned255 = 0;
  for (const [name, ids] of groups) {
    if ((++scanned255 & 63) === 0) await onYield();
    const group: Node[] = [];
    for (const id of [...new Set(ids)].sort()) {
      const node = known.get(id) ?? queries.getNodeById(id);
      if (node && rnXPlatMember(node) && rnXPlatName(node.name) === name) group.push(node);
    }
    if (group.length === 0) continue;
    reads.inPartition(name, () => {
      for (const m of group) reads.read('node', m.id);
      if (new Set(group.map((m) => m.language)).size < 2) return; // single-platform — nothing to pair
      const seen = new Set<string>();
      for (const m of group) {
        // Is m a bridge method? (a JS-language `calls` edge points at it)
        const incoming = queries.getIncomingEdges(m.id, ['calls']);
        if (incoming.length === 0) continue;
        const sources = queries.getNodesByIds(incoming.map((e) => e.source));
        if (!incoming.some((e) => RN_XPLAT_JS.has(sources.get(e.source)?.language ?? ''))) continue;
        // Link to the other-platform impls (both directions).
        for (const sib of group) {
          if (sib.id === m.id || sib.language === m.language) continue;
          for (const [a, b] of [[m, sib], [sib, m]] as const) {
            const key = `${a.id}>${b.id}`;
            if (seen.has(key)) continue;
            seen.add(key);
            out(name, {
              source: a.id,
              target: b.id,
              kind: 'calls',
              line: a.startLine,
              provenance: 'heuristic',
              metadata: { synthesizedBy: 'rn-cross-platform', via: name },
            });
          }
        }
      }
    });
  }
}

const rnXPlatPartitioned: PartitionedSynthPass = {
  async evaluateAll(view, emit, onYield) {
    const groups = new Map<string, string[]>();
    const known = new Map<string, Node>();
    let scanned255 = 0;
    for (const m of view.reads.inPartition(DOMAIN_PARTITION, () => view.queries.iterateNodesByKindIn('method', [...RN_XPLAT_NATIVE]))) {
      if ((++scanned255 & 63) === 0) await onYield();
      if (!rnXPlatMember(m)) continue;
      known.set(m.id, m);
      const name = rnXPlatName(m.name);
      const ids = groups.get(name);
      if (ids) ids.push(m.id);
      else groups.set(name, [m.id]);
    }
    await rnXPlatPartitions(view, groups, known, emit, onYield);
  },
  partitioner: {
    candidates: (change) => new Set(change.changedNodes.filter(rnXPlatMember).map((node) => rnXPlatName(node.name))),
    async evaluate(selection, view, emit, onYield) {
      // A member now is a member before (its node read is in the partition) or a changed node.
      const groups = new Map<string, string[]>();
      for (const name of [...selection.partitions].sort()) {
        groups.set(name, selection.priorReads(name).filter(({ kind }) => kind === 'node').map(({ key }) => key));
      }
      for (const node of selection.change.changedNodes) {
        if (rnXPlatMember(node)) groups.get(rnXPlatName(node.name))?.push(node.id);
      }
      await rnXPlatPartitions(view, groups, new Map(), emit, onYield);
    },
  },
};

async function rnCrossPlatformEdges(queries: QueryBuilder, onYield: MaybeYield): Promise<Edge[]> {
  return partitionedEdges(rnXPlatPartitioned, RN_XPLAT_PASS, onYield, undefined, queries);
}

/** A pass whose partitions are nodes of its domain, one per node id (INFRA-6812 R9 c3, D6). */
interface NodePartitionSpec {
  /** The domain enumeration, read in `DOMAIN_PARTITION`. */
  domain(view: CapturedView): Iterable<Node>;
  /** Whether a node opens a partition, by its row alone. */
  member(node: Node): boolean;
  /** A member's edges: every read they make lands in the member's partition, with its node read. */
  edges(node: Node, view: CapturedView): Edge[];
}

/**
 * A node-partitioned pass: the base build runs every member of the domain, a
 * scoped sync the selected ids. A member's partition records its node read, so a
 * changed or deleted member meets it; a new member is a changed node, so
 * `candidates` names it.
 */
function nodePartitioned(spec: NodePartitionSpec): PartitionedSynthPass {
  const run = async (view: CapturedView, members: Iterable<readonly [string, Node | undefined]>, emit: SynthesisEmit, onYield: MaybeYield) => {
    const out = unorderedEmits(emit);
    let scanned255 = 0;
    for (const [id, known] of members) {
      if ((++scanned255 & 63) === 0) await onYield();
      const node = known ?? view.queries.getNodeById(id);
      if (!node || !spec.member(node)) continue;
      view.reads.inPartition(id, () => {
        view.reads.read('node', id);
        for (const edge of spec.edges(node, view)) out(id, edge);
      });
    }
  };
  return {
    async evaluateAll(view, emit, onYield) {
      const members: [string, Node][] = [];
      let scanned255 = 0;
      for (const node of view.reads.inPartition(DOMAIN_PARTITION, () => spec.domain(view))) {
        if ((++scanned255 & 63) === 0) await onYield();
        if (spec.member(node)) members.push([node.id, node]);
      }
      await run(view, members, emit, onYield);
    },
    partitioner: {
      candidates: (change) => new Set(change.changedNodes.filter((node) => spec.member(node)).map((node) => node.id)),
      evaluate: (selection, view, emit, onYield) =>
        run(view, [...selection.partitions].sort().map((id) => [id, undefined] as const), emit, onYield),
    },
  };
}

const FABRIC_NATIVE_LANGUAGES: ReadonlySet<string> = new Set(['objc', 'kotlin', 'java', 'cpp']);

/**
 * fabricNativeEdges, one partition per Fabric component: the Fabric extractor
 * IDs are prefixed `fabric-component:` so the domain filters to just those
 * while streaming — never materializing the whole `component` kind (#1212). A
 * component reads each native class by the names its suffixes give, so a native
 * class that appears or goes meets its name read.
 */
const fabricNativePartitioned: PartitionedSynthPass = nodePartitioned({
  domain: ({ ctx }) => ctx.iterateNodesByKind?.('component') ?? ctx.getNodesByKind('component'),
  member: (node) => node.kind === 'component' && node.id.startsWith('fabric-component:'),
  edges(component, { ctx }) {
    const edges: Edge[] = [];
    const seen = new Set<string>();
    for (const suffix of FABRIC_NATIVE_SUFFIXES) {
      const candidate = component.name + suffix;
      // Link the component node to every matching native class (iOS + Android each have one).
      for (const native of ctx.getNodesByName(candidate)) {
        if (native.kind !== 'class' || native.name !== candidate || !FABRIC_NATIVE_LANGUAGES.has(native.language)) continue;
        const key = `${component.id}>${native.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        edges.push({
          source: component.id,
          target: native.id,
          kind: 'calls',
          provenance: 'heuristic',
          metadata: {
            synthesizedBy: 'fabric-native-impl',
            viaSuffix: suffix || '(exact)',
            componentName: component.name,
          },
        });
      }
    }
    return edges;
  },
});

async function fabricNativeImplEdges(ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  return partitionedEdges(fabricNativePartitioned, 'fabricNativeEdges', onYield, ctx);
}

/**
 * MyBatis: link a Java mapper interface method to the XML statement that holds
 * its SQL. The XML extractor (`src/extraction/mybatis-extractor.ts`) qualifies
 * each `<select|insert|update|delete|sql id="X">` as `<namespace>::<id>` where
 * `<namespace>` is the Java FQN of the mapper interface. A Java method's
 * qualifiedName ends with `<ClassName>::<methodName>`, so we suffix-match the
 * last two segments of the XML qualified name to find a unique Java method by
 * `<ClassName>::<methodName>` (`ClassName` = last dotted segment of the XML
 * namespace). Cross-mapper `<include refid="other.X">` references go through
 * the normal qualified-name resolver — only the Java↔XML bridge is synthetic.
 *
 * Precision over recall: ambiguous mappers (multiple Java classes with the
 * same simple name) are dropped. We need-not bridge by package because Java
 * mapper interfaces are typically uniquely named within a project.
 */
async function mybatisJavaXmlEdges(queries: QueryBuilder, onYield: MaybeYield): Promise<Edge[]> {
  const edges: Edge[] = [];
  let scanned255 = 0;
  for (const key of mybatisJavaXmlDomain(queries)) {
    if ((++scanned255 & 63) === 0) await onYield();
    for (const edge of mybatisJavaXmlStatementEdges(key, queries)) edges.push(edge);
  }
  return edges;
}

/**
 * The `<ClassName>::<id>` an XML statement is for: its qualified name is
 * `<namespace>::<id>`, and `ClassName` is the namespace's last dotted segment.
 */
export function mybatisStatementKey(xml: Node): string | undefined {
  const colonIdx = xml.qualifiedName.lastIndexOf('::');
  if (colonIdx < 0) return undefined;
  const namespace = xml.qualifiedName.slice(0, colonIdx);
  const id = xml.qualifiedName.slice(colonIdx + 2);
  if (!namespace || !id) return undefined;
  const dotIdx = namespace.lastIndexOf('.');
  const className = dotIdx >= 0 ? namespace.slice(dotIdx + 1) : namespace;
  return `${className}::${id}`;
}

/** The `<ClassName>::<methodName>` of a Java or Kotlin method: the last two segments of its qualified name. */
function mybatisMethodKey(m: Node): string | undefined {
  const parts = m.qualifiedName.split('::');
  const last = parts[parts.length - 1];
  const cls = parts[parts.length - 2];
  return last && cls ? `${cls}::${last}` : undefined;
}

/**
 * The `<ClassName>::<id>` keys of the MyBatis XML statements (extracted as
 * xml-language method nodes), in the pass's order (each where its first
 * statement comes): mybatisEdges's domain. The Java and Kotlin methods are not
 * part of it; each key looks its methods up by name. The partitioner (INFRA-6812
 * R9, D6, PR c4) keeps one partition per key.
 */
export function mybatisJavaXmlDomain(queries: QueryBuilder): string[] {
  const keys = new Set<string>();
  for (const xml of queries.iterateNodesByKindIn('method', ['xml'])) {
    const key = mybatisStatementKey(xml);
    if (key) keys.add(key);
  }
  return [...keys];
}

/**
 * mybatisEdges for one `<ClassName>::<id>`: the one Java or Kotlin method
 * `<ClassName>::<id>` → each XML statement of the key. Precision over recall:
 * ambiguous mappers (multiple Java classes with the same simple name) are
 * dropped. One name lookup of `<id>` finds both sides: the extractors name a
 * statement and a method for the last segment of its qualified name.
 */
export function mybatisJavaXmlStatementEdges(key: string, queries: QueryBuilder): Edge[] {
  const edges: Edge[] = [];
  const sep = key.lastIndexOf('::');
  const className = key.slice(0, sep);
  const id = key.slice(sep + 2);
  const named = queries.getNodesByName(id).filter((m) => m.kind === 'method');
  const candidates = named.filter((m) => (m.language === 'java' || m.language === 'kotlin') && mybatisMethodKey(m) === key);
  // Drop ambiguous matches (multiple same-name classes); the user can
  // disambiguate by adding the package-suffix match in a future enhancement.
  if (candidates.length !== 1) return edges;
  const java = candidates[0]!;
  const seen = new Set<string>();
  for (const xml of named) {
    if (xml.language !== 'xml' || mybatisStatementKey(xml) !== key) continue;
    const pair = `${java.id}>${xml.id}`;
    if (seen.has(pair)) continue;
    seen.add(pair);
    edges.push({
      source: java.id,
      target: xml.id,
      kind: 'calls',
      line: java.startLine,
      provenance: 'heuristic',
      metadata: {
        synthesizedBy: 'mybatis-java-xml',
        via: `${className}.${id}`,
        registeredAt: `${xml.filePath}:${xml.startLine}`,
      },
    });
  }
  return edges;
}

/**
 * Gin middleware chain. Gin runs its entire handler chain through one dynamic
 * line in `(*Context).Next`:
 *     for c.index < len(c.handlers) { c.handlers[c.index](c); c.index++ }
 * `c.handlers` is a `HandlersChain` (`[]HandlerFunc`) assembled at registration
 * time by `combineHandlers` from the funcs passed to `r.Use(...)` /
 * `r.GET("/path", h...)` / `r.Handle(...)`. Because the call is a computed index
 * into a runtime-built slice, tree-sitter resolves `c.handlers[c.index](c)` to
 * NOTHING — so `callees(Next)` is just the `len()` helper and the flow
 * `ServeHTTP → handleHTTPRequest → Next` dead-ends at the exact symbol the
 * "how do requests flow through the middleware chain" question is about. The
 * agent then re-queries Next and falls back to Read/grep (validated: the gin
 * WITH-arm rabbit-holed on precisely this dead-end).
 *
 * Bridge it: find the chain DISPATCHER (a Go method whose body invokes a
 * `handlers` slice by index) and link it → every HandlerFunc registered via a
 * gin registration call, so `callees(Next)` and `trace(ServeHTTP, <handler>)`
 * connect end-to-end. Named handlers only (`gin.Logger()` → `Logger`,
 * `authMiddleware`); inline closures are anonymous and skipped. Like
 * react-render / interface-impl this is a deliberate over-approximation —
 * reachability-correct (any registered handler CAN run for some route), capped,
 * and gated on the dispatcher existing so it never runs on non-gin Go repos.
 * Provenance `heuristic`, `synthesizedBy:'gin-middleware-chain'`; `registeredAt`
 * is the `.Use`/`.GET` site an agent would otherwise grep for.
 */
const GIN_REG_RE = /\.(?:Use|GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD|Any|Handle)\s*\(/g;

/** Balanced `(...)` body starting at the '(' index; null if unbalanced. */
function goBalancedArgs(s: string, openIdx: number): string | null {
  let depth = 0;
  for (let i = openIdx; i < s.length; i++) {
    const c = s[i];
    if (c === '(') depth++;
    else if (c === ')') { depth--; if (depth === 0) return s.slice(openIdx + 1, i); }
  }
  return null;
}
/** Split a top-level comma list, respecting nested () [] {}. */
function goSplitArgs(args: string): string[] {
  const out: string[] = [];
  let depth = 0, cur = '';
  for (const c of args) {
    if (c === '(' || c === '[' || c === '{') { depth++; cur += c; }
    else if (c === ')' || c === ']' || c === '}') { depth--; cur += c; }
    else if (c === ',' && depth === 0) { out.push(cur); cur = ''; }
    else cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out;
}
/** Tail ident of a handler arg: `gin.Logger()`→`Logger`, `mw`→`mw`; null for string paths / closures. */
function goHandlerIdent(expr: string): string | null {
  const cleaned = expr.trim().replace(/\(\s*\)$/, '');                  // drop a trailing call ()
  if (!cleaned || cleaned.startsWith('"') || cleaned.startsWith('`') || cleaned.startsWith('func')) return null;
  const m = cleaned.match(/(?:\.|^)([A-Za-z_]\w*)$/);
  return m ? m[1]! : null;
}

export const GIN_PASS = 'ginEdges';
/** The pass's one partition: every dispatcher is linked to every registered handler, so the chain is one channel. */
const GIN_CHAIN = 'chain';
const GIN_ROUTE_CALL_RE = /\.(?:GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD|Any|Handle)\(/;

/** A chain dispatcher: a Go method that invokes a `handlers` slice by index. */
function isGinDispatcher(ctx: ResolutionContext, n: Node): boolean {
  if (n.kind !== 'method' || n.language !== 'go') return false;
  const content = ctx.readFile(n.filePath);
  const src = content && sliceLines(content, n.startLine, n.endLine);
  return !!src && GIN_DISPATCH_RE.test(src);
}

/** A Go file that may register handlers: it holds a `.Use(` or route-method call. */
function isGinRegistrationFile(file: string, content: string | null): content is string {
  return file.endsWith('.go') && !!content && (content.includes('.Use(') || GIN_ROUTE_CALL_RE.test(content));
}

/** The chain dispatchers among the Go methods of `files`. */
function ginDispatchersIn(ctx: ResolutionContext, files: Iterable<string>): Node[] {
  const found: Node[] = [];
  for (const file of files) if (file.endsWith('.go')) for (const n of ctx.getNodesInFile(file)) if (isGinDispatcher(ctx, n)) found.push(n);
  return found;
}

/**
 * The chain's edges (its partition): each dispatcher of `dispatcherIds` onto
 * each handler registered in `files` (gin registration calls `.Use` / `.GET` /
 * … / `.Handle`), in path order. Re-reads each dispatcher's node and text, each
 * file's text and each registered name, so the partition records what its edges
 * depend on.
 */
function ginChainEdges(view: CapturedView, dispatcherIds: readonly string[], files: readonly string[]): Edge[] {
  const ctx = view.ctx;
  const dispatchers: Node[] = [];
  for (const id of dispatcherIds) {
    const n = view.queries.getNodeById(id);
    if (n && isGinDispatcher(ctx, n)) dispatchers.push(n);
  }
  if (dispatchers.length === 0) return [];                              // not a gin repo — bail

  // Collect handler identifiers registered via gin registration calls
  // (.Use / .GET / … / .Handle). String args (paths/methods) and inline
  // closures are dropped by goHandlerIdent; the rest are HandlerFuncs.
  const registered = new Map<string, string>();                         // name → registeredAt (file:line)
  for (const file of files) {
    const content = ctx.readFile(file);
    if (!isGinRegistrationFile(file, content)) continue;
    const safe = stripCommentsForRegex(content, 'go');
    GIN_REG_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = GIN_REG_RE.exec(safe))) {
      const parenIdx = m.index + m[0].length - 1;
      const argStr = goBalancedArgs(safe, parenIdx);
      if (!argStr) continue;
      const line = lineOf(safe, m.index);
      for (const arg of goSplitArgs(argStr)) {
        const name = goHandlerIdent(arg);
        if (name && !registered.has(name)) registered.set(name, `${file}:${line}`);
      }
    }
  }
  if (registered.size === 0) return [];

  // Link each dispatcher → each registered handler node (dedup, capped).
  const edges: Edge[] = [];
  const seen = new Set<string>();
  for (const disp of dispatchers) {
    let added = 0;
    for (const [name, registeredAt] of registered) {
      if (added >= MAX_CALLBACKS_PER_CHANNEL) break;
      const handler = ctx.getNodesByName(name).find(
        (n) => (n.kind === 'function' || n.kind === 'method') && n.language === 'go'
      );
      if (!handler || handler.id === disp.id) continue;
      const key = `${disp.id}>${handler.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({
        source: disp.id, target: handler.id, kind: 'calls', line: disp.startLine,
        provenance: 'heuristic',
        metadata: { synthesizedBy: 'gin-middleware-chain', via: name, registeredAt },
      });
      added++;
    }
  }
  return edges;
}

/**
 * Gin middleware chain, as one partition (INFRA-6812 R9, D6): every dispatcher
 * links to every registered handler, a cross product no keyed lookup indexes, so
 * the chain is one channel named `GIN_CHAIN`. The domain is the Go methods, read
 * in `DOMAIN_PARTITION` as one `language-kind` key; which methods dispatch and
 * which files register is found with no partition active, and the chain reads
 * them only when a dispatcher exists, so a Go repo without gin stores nothing for
 * it. A scoped run takes the chain's stored dispatchers and files plus the
 * changed files' (all Go files when the chain had no dispatcher); `candidates`
 * names the chain when a changed Go file holds a dispatcher or a registration call.
 */
export function ginEvaluator(): SynthPassEvaluator {
  const byNode = (a: Node, b: Node) => compareSynthesisPaths(a.filePath, b.filePath) || a.startLine - b.startLine ||
    compareSynthesisPaths(a.id, b.id);
  const registrationFiles = (ctx: ResolutionContext, files: Iterable<string>) =>
    [...new Set(files)].filter((file) => isGinRegistrationFile(file, ctx.readFile(file))).sort(compareSynthesisPaths);
  function chain(view: CapturedView, dispatchers: readonly Node[], files: readonly string[], emit: SynthesisEmit): void {
    if (dispatchers.length === 0) return;
    const out = keyedEmitter(emit);
    const ids = [...new Map(dispatchers.map((n): [string, Node] => [n.id, n])).values()].sort(byNode).map((n) => n.id);
    for (const edge of view.reads.inPartition(GIN_CHAIN, () => ginChainEdges(view, ids, files))) out(GIN_CHAIN, edge);
    out.flush();
  }
  return {
    pass: GIN_PASS, boundary: SYNTH_PASS_BOUNDARY, version: PARTITIONED_PASS_VERSION,
    async evaluateAll(view, emit, onYield) {
      const dispatchers: Node[] = [];
      const pause = yieldEvery(onYield);
      for (const n of view.reads.inPartition(DOMAIN_PARTITION, () => view.queries.iterateNodesByKindIn('method', ['go']))) {
        const paused = pause();
        if (paused) await paused;
        if (isGinDispatcher(view.ctx, n)) dispatchers.push(n);
      }
      if (dispatchers.length === 0) return;
      chain(view, dispatchers, registrationFiles(view.ctx, view.ctx.getAllFiles()), emit);
    },
    partitioner: {
      candidates(change, view) {
        const goFiles = change.changedFiles.filter((file) => file.endsWith('.go'));
        const joins = ginDispatchersIn(view.ctx, goFiles).length > 0 ||
          goFiles.some((file) => isGinRegistrationFile(file, view.ctx.readFile(file)));
        return joins ? [GIN_CHAIN] : [];
      },
      async evaluate(selection, view, emit) {
        const stored = selection.priorReads(GIN_CHAIN);
        const dispatchers = [
          ...storedKeys(stored, 'node').map((id) => view.queries.getNodeById(id))
            .filter((n): n is Node => !!n && isGinDispatcher(view.ctx, n)),
          ...ginDispatchersIn(view.ctx, selection.change.changedFiles),
        ];
        // With stored reads the chain had a dispatcher, so its stored texts hold
        // every registration file then; without, every Go file is searched once.
        const files = stored.length
          ? [...storedKeys(stored, 'source'), ...selection.change.changedFiles]
          : view.ctx.getAllFiles();
        chain(view, dispatchers, dispatchers.length ? registrationFiles(view.ctx, files) : [], emit);
      },
    },
  };
}

async function ginMiddlewareChainEdges(queries: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  return uncapturedEdges(ginEvaluator(), queries, ctx, onYield);
}

const PASCAL_FORM_RE = /\.(dfm|fmx)$/i;
export const PASCAL_PASS = 'pascalEdges';

/** One form's edge (the pass's partition is the form path): its unit's file node onto its own. Reads both files' nodes. */
function pascalFormEdge(ctx: ResolutionContext, form: string): Edge | null {
  const pasFile = form.replace(PASCAL_FORM_RE, '.pas');
  const formNode = ctx.getNodesInFile(form).find((n) => n.kind === 'file');
  const unitNode = ctx.getNodesInFile(pasFile).find((n) => n.kind === 'file');
  if (!formNode || !unitNode) return null;
  return {
    source: unitNode.id,
    target: formNode.id,
    kind: 'references',
    line: unitNode.startLine,
    provenance: 'heuristic',
    metadata: { synthesizedBy: 'pascal-form', registeredAt: pasFile },
  };
}

/**
 * Delphi form code-behind: a form unit `UFRMAbout.pas` owns its visual form
 * definition `UFRMAbout.dfm` (VCL) / `.fmx` (FireMonkey) — paired by basename in
 * the same directory, wired by the `{$R *.dfm}` directive rather than a `uses`
 * clause. Link the unit → its form so a `.dfm`/`.fmx` used only as a form
 * definition isn't orphaned, and editing the form surfaces its code-behind unit.
 *
 * Partitioned by form path (INFRA-6812 R9, D6): the domain is the Pascal file
 * nodes (`.dfm`/`.fmx` detect as Pascal), read in `DOMAIN_PARTITION` as one
 * `language-kind` key; a form's partition reads its own and its unit's file
 * nodes, so adding or removing the unit meets it. A changed form file is a
 * candidate.
 */
export function pascalEvaluator(): SynthPassEvaluator {
  async function formPartition(view: CapturedView, form: string, emit: (partition: string, edge: Edge) => void): Promise<void> {
    const edge = view.reads.inPartition(form, () => pascalFormEdge(view.ctx, form));
    if (edge) emit(form, edge);
  }
  return {
    pass: PASCAL_PASS, boundary: SYNTH_PASS_BOUNDARY, version: PARTITIONED_PASS_VERSION,
    async evaluateAll(view, emit, onYield) {
      const out = keyedEmitter(emit);
      const pause = yieldEvery(onYield, 255);
      const files = view.reads.inPartition(DOMAIN_PARTITION, () => view.queries.iterateNodesByKindIn('file', ['pascal']));
      const forms = new Set<string>();
      for (const file of files) {
        const paused = pause();
        if (paused) await paused;
        if (PASCAL_FORM_RE.test(file.filePath)) forms.add(file.filePath);
      }
      for (const form of [...forms].sort(compareSynthesisPaths)) await formPartition(view, form, out);
      out.flush();
    },
    partitioner: {
      candidates: (change) => change.changedFiles.filter((file) => PASCAL_FORM_RE.test(file)),
      async evaluate(selection, view, emit) {
        const out = keyedEmitter(emit);
        for (const form of [...selection.partitions].sort(compareSynthesisPaths)) await formPartition(view, form, out);
        out.flush();
      },
    },
  };
}

async function pascalFormEdges(queries: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  return uncapturedEdges(pascalEvaluator(), queries, ctx, onYield);
}

/**
 * SvelteKit file-convention data flow. A route directory's `+page.svelte` (a
 * `component` node) receives its `data` from the sibling `+page.server.{ts,js}`
 * / `+page.{ts,js}` `load` function and posts forms to its `actions` — wired by
 * the framework BY FILE PATH, with no static import between them. So editing a
 * `load` shows no impact on the page it feeds, and the page looks like it has no
 * server-side dependency. Link the page component to its sibling loader's
 * `load` / `actions` (same for `+layout`). The pairing is path-deterministic
 * (same directory, matching `+page`/`+layout` prefix), so it's precise — but
 * it's a framework-convention edge, so provenance stays `heuristic`.
 *
 * Direction: page → load, so `getImpactRadius(load)` surfaces the page (editing
 * a loader's data shows the page it feeds) and the page's dependencies include
 * its loader.
 */
async function svelteKitLoadEdges(ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  let scannedFiles = 0;
  const edges: Edge[] = [];
  for (const file of svelteKitLoadDomain(ctx)) {
    if ((++scannedFiles & 255) === 0) await onYield();
    for (const edge of svelteKitLoadPageEdges(file, ctx)) edges.push(edge);
  }
  return edges;
}

/** A route directory's `+page.svelte` / `+layout.svelte`: the directory and the prefix. */
export const SVELTEKIT_LOAD_PAGE_RE = /(.*\/)(\+(?:page|layout))\.svelte$/;

/**
 * The `+page.svelte` / `+layout.svelte` files svelteKitEdges links, in the
 * pass's order: its domain. The partitioner (INFRA-6812 R9, D6, PR c4) keeps
 * one partition per page file.
 */
export function svelteKitLoadDomain(ctx: ResolutionContext): string[] {
  return [...new Set(ctx.getAllFiles())].filter((file) => SVELTEKIT_LOAD_PAGE_RE.test(file));
}

/**
 * svelteKitEdges for one page file: its component → each hook of the sibling
 * loaders (`+page.server.{ts,js}`, `+page.{ts,js}`, same for `+layout`), read
 * by path. A loader is indexed when it exists, and a file the index does not
 * hold has no nodes, so a path check and the loader's nodes give the edges a
 * check against the whole file list gave.
 */
export function svelteKitLoadPageEdges(file: string, ctx: ResolutionContext): Edge[] {
  const edges: Edge[] = [];
  const HOOKS = new Set(['load', 'actions']);
  const HOOK_KINDS = new Set(['function', 'method', 'constant', 'variable']);
  const m = file.match(SVELTEKIT_LOAD_PAGE_RE);
  if (!m) return edges;
  const dir = m[1]!;
  const prefix = m[2]!;
  const page = ctx.getNodesInFile(file).find((n) => n.kind === 'component');
  if (!page) return edges;
  for (const ext of ['.server.ts', '.server.js', '.ts', '.js']) {
    const loaderFile = `${dir}${prefix}${ext}`;
    if (!ctx.fileExists(loaderFile)) continue;
    for (const hook of ctx.getNodesInFile(loaderFile)) {
      // `load` and `actions` by name, and every function the loader file
      // declares — a form action is an arrow inside `actions`, and it is a
      // node of its own (`default`, `logout`), where the redirect that ends
      // the submission is actually written.
      const named = HOOK_KINDS.has(hook.kind) && HOOKS.has(hook.name);
      if (!named && hook.kind !== 'function' && hook.kind !== 'method') continue;
      edges.push({
        source: page.id,
        target: hook.id,
        kind: 'calls',
        line: page.startLine,
        provenance: 'heuristic',
        metadata: {
          synthesizedBy: 'sveltekit-load',
          via: hook.name,
          registeredAt: `${loaderFile}:${hook.startLine ?? 0}`,
        },
      });
    }
  }
  return edges;
}

/**
 * Redux-thunk dispatch chain. `export const X = createAsyncThunk(prefix, async (a, api) => {...})`
 * (or a wrapper like trezor's `createThunk(...)`) passes the async body as an ARGUMENT, so
 * tree-sitter never extracts it as a function node: `X` is a `constant` whose body's calls are
 * ORPHANED. The `dispatch(nextThunk(...))` calls that drive a thunk chain forward therefore produce
 * no edges, so `callees(X)` is empty and a flow `dispatch(X(...)) → X → nextThunk` dead-ends at the
 * constant (validated on trezor-suite: the signXxxThunk constants had ZERO outgoing edges). Bridge
 * it: body-scan each thunk constant for `dispatch(Y(...))` and link `X → Y`, so the dispatch chain
 * connects. High-precision — the `dispatch(` keyword plus `Y` must resolve to a function/constant/
 * method node; capped; gated on thunk constants existing so it never runs on non-RTK repos.
 * Cross-file by design (a suite thunk dispatches a wallet-core thunk). Provenance `heuristic`,
 * `synthesizedBy:'redux-thunk'`; `registeredAt` is the dispatch site.
 */
const THUNK_DECL_RE = /create(?:Async)?Thunk/;
const THUNK_DISPATCH_RE = /\bdispatch\s*\(\s*([A-Za-z_]\w*)\s*[(),]/g;
const THUNK_FANOUT_CAP = 24;

/** reduxThunkEdges, one partition per thunk constant (INFRA-6812 R9 c3, D6). */
const thunkPartitioned: PartitionedSynthPass = nodePartitioned({
  domain: ({ queries }) => queries.iterateNodesByKind('constant'),
  // Cheap gate: the initializer (captured in `signature`) must be a create(Async)Thunk call —
  // avoids reading every constant's body on a large repo.
  member: (node) => node.kind === 'constant' && !!node.signature && THUNK_DECL_RE.test(node.signature),
  edges(node, { ctx }) {
    const edges: Edge[] = [];
    const content = ctx.readFile(node.filePath);
    const src = content && sliceLines(content, node.startLine, node.endLine);
    if (!src) return edges;
    const seen = new Set<string>();
    // Thunks are TS/JS-family (same // and /* */ comment syntax); map to a CommentLang.
    const safe = stripCommentsForRegex(src, node.language === 'javascript' || node.language === 'jsx' ? 'javascript' : 'typescript');
    THUNK_DISPATCH_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    let added = 0;
    while ((m = THUNK_DISPATCH_RE.exec(safe)) && added < THUNK_FANOUT_CAP) {
      const name = m[1]!;
      if (name === node.name) continue; // self-dispatch (recursive thunk) — skip
      // Resolve the dispatched name, PREFERRING the thunk/action-creator over a same-named
      // service function. `dispatch(X(...))` dispatches a thunk or an action-creator (both
      // `constant`s) — never an unrelated helper that merely shares the name. On octo-call,
      // `leaveCall` is BOTH a `createAsyncThunk` const AND a service function, and the bare
      // `.find()` picked the function (wrong). Order: thunk const > other const > same-file
      // callable > first match. A single candidate (no collision) is unaffected.
      const cands = ctx
        .getNodesByName(name)
        .filter((n) => n.kind === 'constant' || n.kind === 'function' || n.kind === 'method');
      const target =
        cands.find((n) => !!n.signature && THUNK_DECL_RE.test(n.signature)) ??
        cands.find((n) => n.kind === 'constant') ??
        cands.find((n) => n.filePath === node.filePath) ??
        cands[0];
      if (!target || target.id === node.id) continue;
      const key = `${node.id}>${target.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const line = node.startLine + lineOf(safe, m.index) - 1;
      edges.push({
        source: node.id,
        target: target.id,
        kind: 'calls',
        line,
        provenance: 'heuristic',
        metadata: { synthesizedBy: 'redux-thunk', via: name, registeredAt: `${node.filePath}:${line}` },
      });
      added++;
    }
    return edges;
  },
});

async function reduxThunkEdges(queries: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  return partitionedEdges(thunkPartitioned, 'thunkEdges', onYield, ctx, queries);
}

// ── RTK Query generated-hook → endpoint ──────────────────────────────────────
// RTK Query generates one `useGetXQuery`/`useUpdateYMutation` hook per endpoint
// (`createApi({ endpoints: b => ({ getX: b.query(...) }) })`). Components call the
// hook; the fetch logic lives in the endpoint's queryFn. The hook↔endpoint link is
// pure NAMING CONVENTION (no static edge): strip `use` + the optional `Lazy`
// variant + the `Query|Mutation` suffix, lowercase the head → the endpoint key.
// Both are extracted as function nodes (the hook from its `export const {…}=api`
// binding, carrying a sentinel signature; the endpoint from the createApi object),
// so bridging hook→endpoint connects `component → useGetXQuery → getX → queryFn`.
// Gated on the extraction sentinel so it only ever fires on genuinely-generated
// hooks (never a hand-written `useFooQuery`), and on a SAME-FILE endpoint (RTK
// colocates the hooks and their api in one module) — 0 on any non-RTK repo.
const RTK_HOOK_DERIVE_RE = /^use([A-Z][A-Za-z0-9]*?)(?:Query|Mutation)$/;
// MUST match the signature set in tree-sitter.ts `extractRtkHookBindings`.
const RTK_GENERATED_HOOK_SIGNATURE = '= RTK Query generated hook';

/** Derive the endpoint key from a generated-hook name (`useLazyGetRecordsQuery`
 *  → `getRecords`), or null if it doesn't fit the convention. */
function rtkEndpointNameFromHook(hook: string): string | null {
  const m = RTK_HOOK_DERIVE_RE.exec(hook);
  if (!m) return null;
  let mid = m[1]!;
  if (mid.startsWith('Lazy')) mid = mid.slice(4); // useLazyGetX → getX (same endpoint)
  if (!mid) return null;
  return mid.charAt(0).toLowerCase() + mid.slice(1);
}

/** rtkQueryEdges, one partition per generated hook (INFRA-6812 R9 c3, D6). */
const rtkPartitioned: PartitionedSynthPass = nodePartitioned({
  domain: ({ queries }) => queries.iterateNodesByKind('function'),
  // Only our extracted generated-hook bindings (sentinel) — not a real hook fn.
  member: (node) => node.kind === 'function' && node.signature === RTK_GENERATED_HOOK_SIGNATURE && rtkEndpointNameFromHook(node.name) !== null,
  edges(hook, { ctx }) {
    const endpointName = rtkEndpointNameFromHook(hook.name)!;
    // The endpoint is a same-file function by the derived name (RTK colocates the
    // api definition and its generated-hook exports in one module).
    const target = ctx
      .getNodesByName(endpointName)
      .find((n) => n.kind === 'function' && n.filePath === hook.filePath);
    if (!target || target.id === hook.id) return [];
    return [{
      source: hook.id,
      target: target.id,
      kind: 'calls',
      line: hook.startLine,
      provenance: 'heuristic',
      metadata: { synthesizedBy: 'rtk-query', via: endpointName, registeredAt: `${hook.filePath}:${hook.startLine}` },
    }];
  },
});

async function rtkQueryEdges(queries: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  return partitionedEdges(rtkPartitioned, 'rtkEdges', onYield, ctx, queries);
}

// ── Pinia useStore().action() dispatch bridge ────────────────────────────────
// A Pinia store factory `export const useXStore = defineStore(...)` exposes its
// actions as methods on the store instance; a consumer does `const s = useXStore()`
// then `s.action()`. The call is a method-on-instance with no static edge to the
// action (which lives in the store's module). Bridge it: map each factory → its
// file, bind `const <var> = useXStore()` per consumer file, and link the enclosing
// function → the `<var>.method()` action node IN THE STORE'S FILE. The same-store-
// file gate keeps it precise (a Pinia built-in like `$patch` or an unrelated
// same-named method resolves to nothing). Covers both the options and setup store
// forms uniformly (the action is a function node in the store file either way).
const PINIA_CONSUMER_EXT = /\.(?:ts|tsx|js|jsx|mjs|cjs|vue)$/;
// A factory constant's signature: `= ` and its initializer (extraction's initSignature).
const PINIA_FACTORY_SIGNATURE = /^= defineStore\s*\(/;
const PINIA_BIND_RE = /\bconst\s+(\w+)\s*=\s*(?:await\s+)?(\w+)\s*\(/g;
const PINIA_CALL_RE = /(\w+)\s*\.\s*(\w+)\s*\(/g;
const PINIA_FANOUT_CAP = 80;

/**
 * The store file of a Pinia factory name: the file of a `const <factory> =
 * defineStore(` constant (its signature is its initializer), the last in path
 * order as `getAllFiles` gives them. Read by name (INFRA-6812 R9 c3, D6), so a
 * consumer re-runs when a factory of a name it binds appears, moves or goes.
 */
function piniaStoreFile(ctx: ResolutionContext, factory: string): string | undefined {
  let found: string | undefined;
  for (const node of ctx.getNodesByName(factory)) {
    if (node.kind !== 'constant' || node.name !== factory || !PINIA_CONSUMER_EXT.test(node.filePath) ||
        !PINIA_FACTORY_SIGNATURE.test(node.signature ?? '')) continue;
    if (found === undefined || compareSynthesisPaths(node.filePath, found) > 0) found = node.filePath;
  }
  return found;
}

/**
 * One evaluation's consumer texts (each read once, the read saved with the memo
 * entry and recorded in every partition that uses it), their comment-free text,
 * and the store file of each factory name.
 */
function piniaSession(view: CapturedView) {
  const texts = new Map<string, string | null>();
  const stripped = new Map<string, string>();
  const stores = new Map<string, string | undefined>();
  const session = {
    text: (file: string) => view.reads.memo(texts, file, () => view.ctx.readFile(file)),
    /** The comment-free text of a consumer: a file that can bind a store (`Store` in its text, one `const <var> = <callee>(`). */
    consumer(file: string): string | undefined {
      if (!PINIA_CONSUMER_EXT.test(file)) return undefined;
      const content = session.text(file);
      if (!content || !content.includes('Store')) return undefined;
      let safe = stripped.get(file);
      if (safe === undefined) {
        safe = stripCommentsForRegex(content, /\.(?:jsx?|mjs|cjs)$/.test(file) ? 'javascript' : 'typescript');
        stripped.set(file, safe);
      }
      PINIA_BIND_RE.lastIndex = 0;
      return PINIA_BIND_RE.test(safe) ? safe : undefined;
    },
    storeFile: (factory: string) => view.reads.memo(stores, factory, () => piniaStoreFile(view.ctx, factory)),
  };
  return session;
}

/**
 * Evaluate piniaEdges's partitions, one per consumer file, in path order. A
 * partition records its file's text and nodes, the factory names it binds and
 * the action names it calls.
 */
async function piniaPartitions(view: CapturedView, files: Iterable<string>, emit: SynthesisEmit, onYield: MaybeYield): Promise<void> {
  const session = piniaSession(view);
  const out = unorderedEmits(emit);
  let scannedFiles = 0;
  for (const file of [...files].sort(compareSynthesisPaths)) {
    if ((++scannedFiles & 15) === 0) await onYield();
    if (session.consumer(file) === undefined) continue;
    view.reads.inPartition(file, () => {
      const safe = session.consumer(file)!;
      // 2. Bind store vars in this file: `const <var> = <known-factory>(...)`.
      const varStore = new Map<string, string>();
      for (const bm of safe.matchAll(PINIA_BIND_RE)) {
        const sf = session.storeFile(bm[2]!);
        if (sf) varStore.set(bm[1]!, sf);
      }
      if (!varStore.size) return;

      // 3. Link `<var>.<method>(` → the action function node in the store's file.
      const nodesInFile = view.ctx.getNodesInFile(file);
      const fallbackDispatcher = nodesInFile.find((n) => n.kind === 'component'); // .vue top-level setup
      const seen = new Set<string>();
      let added = 0;
      for (const cm of safe.matchAll(PINIA_CALL_RE)) {
        if (added >= PINIA_FANOUT_CAP) break;
        const storeFile = varStore.get(cm[1]!);
        if (!storeFile) continue;
        const method = cm[2]!;
        const line = lineOf(safe, cm.index!);
        const disp = enclosingFn(nodesInFile, line) ?? fallbackDispatcher;
        if (!disp) continue;
        const target = view.ctx
          .getNodesByName(method)
          .find((n) => n.kind === 'function' && n.filePath === storeFile);
        if (!target || target.id === disp.id) continue;
        const key = `${disp.id}>${target.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out(file, {
          source: disp.id,
          target: target.id,
          kind: 'calls',
          line,
          provenance: 'heuristic',
          metadata: { synthesizedBy: 'pinia-store', via: method, registeredAt: `${file}:${line}` },
        });
        added++;
      }
    });
  }
}

/**
 * piniaEdges, one partition per consumer file (INFRA-6812 R9 c3, D6). Whether a
 * file is a consumer is its own text, so a changed file is a candidate; a
 * consumer's partition meets a changed factory or action through its name reads.
 */
const piniaPartitioned: PartitionedSynthPass = {
  async evaluateAll(view, emit, onYield) {
    await piniaPartitions(view, view.reads.inPartition(DOMAIN_PARTITION, () => view.ctx.getAllFiles()), emit, onYield);
  },
  partitioner: {
    candidates(change, view) {
      const session = piniaSession(view);
      return new Set(change.changedFiles.filter((file) => view.ctx.isIndexedFile?.(file) !== false && session.consumer(file) !== undefined));
    },
    evaluate: (selection, view, emit, onYield) => piniaPartitions(view, selection.partitions, emit, onYield),
  },
};

async function piniaStoreEdges(ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  return partitionedEdges(piniaPartitioned, 'piniaEdges', onYield, ctx);
}

/** The receipt version of the React Native bridge and JS store passes' partitioned evaluators (the default evaluator's is 1). */
const RN_STORE_PARTITIONED_VERSION = 2;

/**
 * The partitioned evaluators of the React Native bridge and JS store passes
 * (INFRA-6812 R9 c3, D6), by pass name, for the registry's partitioned table.
 */
export function rnAndStorePartitionedEvaluators(): Record<string, SynthPassEvaluator> {
  const passes: Record<string, PartitionedSynthPass> = {
    [RN_EVENT_PASS]: rnEventPartitioned, fabricNativeEdges: fabricNativePartitioned, [RN_XPLAT_PASS]: rnXPlatPartitioned,
    thunkEdges: thunkPartitioned, rtkEdges: rtkPartitioned, piniaEdges: piniaPartitioned,
  };
  return Object.fromEntries(Object.entries(passes).map(([pass, { evaluateAll, partitioner }]) => [pass, {
    pass, boundary: SYNTH_PASS_BOUNDARY, version: RN_STORE_PARTITIONED_VERSION, evaluateAll, partitioner,
  }]));
}

// ── Celery task dispatch (Python) ─────────────────────────────────────────────
// Celery decouples a task's call site from its body through async dispatch:
//   # tasks.py
//   @shared_task                       # also @app.task / @celery_app.task / @<app>.task / @task
//   def process(account_ids): ...
//   # views.py — a DIFFERENT module
//   process.apply_async(kwargs={...})  # or process.delay(...) — dynamic, no static edge
// Bridge it: link the enclosing function/method at each `.delay(`/`.apply_async(` site → the
// task function body. Precision rests on the DECORATOR gate — the dispatched name must resolve
// to a Python function carrying a celery task decorator (read from the source lines above its
// `def`, since the def's own startLine excludes the decorator). A `.delay()` on a non-task
// object resolves to no task node → no edge, so a Celery-free repo yields 0. Same-file /
// unique-candidate disambiguation like vuex. (Canvas forms — `group(t).delay()`, `t.s()`/`.si()`
// — have no single identifier before `.delay`/`.apply_async`, so they're skipped, not mis-bridged.)
const CELERY_DISPATCH_RE = /\b([A-Za-z_]\w*)\s*\.\s*(?:delay|apply_async)\s*\(/g;
// A task decorator: bare `@shared_task`/`@task` or attribute `@app.task`/`@celery_app.task`,
// each optionally called with args. `\b`-bounded and `@`-anchored so `@mytask`, or a symbol
// merely named `task`, can't match. No `/g`, so `.test()` is stateless across reuse.
const CELERY_TASK_DECORATOR_RE = /@\s*(?:[A-Za-z_][\w.]*\.)?(?:shared_task|task)\b/;
const CELERY_PY_EXT = /\.py$/;
const CELERY_FANOUT_CAP = 80;
const CELERY_DECORATOR_LOOKBACK = 12; // max lines above a `def` to scan for its decorators

export const CELERY_PASS = 'celeryEdges';

/** A Python file that may dispatch a task: it holds a `.delay(` or `.apply_async(` site. */
function isCeleryDispatchFile(file: string, content: string | null): content is string {
  return CELERY_PY_EXT.test(file) && !!content && (content.includes('.delay(') || content.includes('.apply_async('));
}

/**
 * One dispatch file's edges (the pass's partition is the file): the enclosing
 * function/method at each `.delay(`/`.apply_async(` site → the task function body.
 * Reads the file's text and nodes, each dispatched name, and the text of each
 * same-named function's file (its decorator gate), so the partition records
 * exactly what its edges depend on; the decorator memo is the partition's own.
 */
function celeryFileEdges(ctx: ResolutionContext, file: string): Edge[] {
  const content = ctx.readFile(file);
  if (!isCeleryDispatchFile(file, content)) return [];
  // Memoize the decorator check per task-candidate node: it reads the file and scans a few
  // lines above the def. Only called on names that are actually `.delay`/`.apply_async`
  // receivers, so the candidate set stays small.
  const taskCache = new Map<string, boolean>();
  const isCeleryTask = (node: Node): boolean => {
    let v = taskCache.get(node.id);
    if (v !== undefined) return v;
    v = false;
    if (node.kind === 'function' && CELERY_PY_EXT.test(node.filePath)) {
      const text = ctx.readFile(node.filePath);
      if (text) {
        const lines = text.split('\n');
        // startLine is the `def` line (decorators sit ABOVE it). Walk upward, stopping at the
        // previous declaration so a non-task def can never inherit the prior def's decorator.
        const stop = Math.max(0, node.startLine - 1 - CELERY_DECORATOR_LOOKBACK);
        for (let i = node.startLine - 2; i >= stop; i--) {
          const t = (lines[i] ?? '').trim();
          if (/^(?:async\s+def|def|class)\b/.test(t)) break; // previous decl → stop
          if (CELERY_TASK_DECORATOR_RE.test(t)) { v = true; break; }
        }
      }
    }
    taskCache.set(node.id, v);
    return v;
  };

  const resolve = (name: string): Node | null => {
    const cands = ctx.getNodesByName(name).filter((n) => n.kind === 'function' && isCeleryTask(n));
    if (!cands.length) return null;
    if (cands.length === 1) return cands[0]!;
    // Cross-module name collision: prefer a task defined in the dispatching file, else bail
    // (ambiguous — precision over recall, like vuex's root-key resolution).
    return cands.find((c) => c.filePath === file) ?? null;
  };

  const edges: Edge[] = [];
  const seen = new Set<string>();
  const safe = stripCommentsForRegex(content, 'python');
  const nodesInFile = ctx.getNodesInFile(file);
  CELERY_DISPATCH_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  let added = 0;
  while ((m = CELERY_DISPATCH_RE.exec(safe)) && added < CELERY_FANOUT_CAP) {
    const name = m[1]!;
    const line = lineOf(safe, m.index);
    const disp = enclosingFn(nodesInFile, line);
    if (!disp) continue; // module-level dispatch — no source symbol to attribute
    const target = resolve(name);
    if (!target || target.id === disp.id) continue;
    const key = `${disp.id}>${target.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({
      source: disp.id,
      target: target.id,
      kind: 'calls',
      line,
      provenance: 'heuristic',
      metadata: { synthesizedBy: 'celery-dispatch', via: name, registeredAt: `${file}:${line}` },
    });
    added++;
  }
  return edges;
}

/**
 * Celery task dispatch, partitioned by dispatch file (INFRA-6812 R9, D6). The
 * domain is the Python file nodes, read in `DOMAIN_PARTITION` as one
 * `language-kind` key; which of them dispatch is read with no partition active,
 * and a file's partition reads what `celeryFileEdges` reads. Each edge's source
 * is a node of its dispatch file, so no two partitions propose one pair. A
 * changed Python file that now dispatches is a candidate; one that stopped is met
 * by its stored text read and proposes nothing.
 */
export function celeryEvaluator(): SynthPassEvaluator {
  async function filePartitions(view: CapturedView, files: Iterable<string>, emit: SynthesisEmit, onYield: MaybeYield): Promise<void> {
    const out = keyedEmitter(emit);
    const pause = yieldEvery(onYield, 15);
    for (const file of files) {
      const paused = pause();
      if (paused) await paused;
      if (!isCeleryDispatchFile(file, view.ctx.readFile(file))) continue;
      for (const edge of view.reads.inPartition(file, () => celeryFileEdges(view.ctx, file))) out(file, edge);
    }
    out.flush();
  }
  return {
    pass: CELERY_PASS, boundary: SYNTH_PASS_BOUNDARY, version: PARTITIONED_PASS_VERSION,
    async evaluateAll(view, emit, onYield) {
      const files = new Set<string>();
      for (const node of view.reads.inPartition(DOMAIN_PARTITION, () => view.queries.iterateNodesByKindIn('file', ['python']))) {
        if (CELERY_PY_EXT.test(node.filePath)) files.add(node.filePath);
      }
      await filePartitions(view, [...files].sort(compareSynthesisPaths), emit, onYield);
    },
    partitioner: {
      candidates: (change, view) => change.changedFiles.filter((file) => isCeleryDispatchFile(file, view.ctx.readFile(file))),
      evaluate: (selection, view, emit, onYield) =>
        filePartitions(view, [...selection.partitions].sort(compareSynthesisPaths), emit, onYield),
    },
  };
}

async function celeryDispatchEdges(queries: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  return uncapturedEdges(celeryEvaluator(), queries, ctx, onYield);
}

// ── Spring application events (Java) ──────────────────────────────────────────
// Spring decouples an event PUBLISHER from its LISTENER(s) through the application
// event bus, linked by the EVENT TYPE (not a name):
//   // SomeService.java
//   eventPublisher.publishEvent(new PasswordChangedEvent(this, username));   // publish
//   // RememberMeTokenRevoker.java — a DIFFERENT file
//   @EventListener(PasswordChangedEvent.class)                              // listen
//   public void onPasswordChanged(PasswordChangedEvent event) { ... }
// Bridge it: link the enclosing method at each `publishEvent(new XEvent(...))` site →
// every listener method of XEvent. Listeners are `@EventListener` / `@TransactionalEventListener`
// methods (event type = the first param type, or the `@EventListener(X.class)` value form) and
// the older `class … implements ApplicationListener<X> { void onApplicationEvent(X e) }`. Keyed
// by exact type name, usually cross-file. A repo with no `@EventListener`/`publishEvent` yields 0.
// (Java method nodes INCLUDE their leading annotations in the range — startLine is the first
// `@…` line — so the annotation block is scanned DOWNWARD from startLine, bounded to consecutive
// `@`-lines so it can't bleed into an adjacent method.)
const SPRING_PUBLISH_RE = /\.publishEvent\s*\(\s*new\s+([A-Z][A-Za-z0-9_]*)/g;
const SPRING_LISTENER_ANNO_RE = /@(?:EventListener|TransactionalEventListener)\b/;
const SPRING_ANNO_TYPE_RE = /@(?:EventListener|TransactionalEventListener)\s*\(\s*([A-Z][A-Za-z0-9_]*)\.class/;
const SPRING_APP_LISTENER_RE = /\bApplicationListener\s*</;
export const SPRING_JAVA_EXT = /\.java$/;
export const SPRING_FANOUT_CAP = 80;

/** The first parameter's type from a Java method `signature` (`"void (XEvent e)"` → `XEvent`).
 *  Skips a leading `final`/`@Anno`, strips generics, and requires a PascalCase class name (event
 *  types are classes) — so a no-arg or primitive-param method yields null. */
function springFirstParamType(sig: string | undefined): string | null {
  if (!sig) return null;
  const open = sig.indexOf('(');
  if (open < 0) return null;
  const close = sig.indexOf(')', open);
  const inner = sig.slice(open + 1, close < 0 ? sig.length : close).trim();
  if (!inner) return null;
  const first = inner.split(',')[0]!.trim();
  const toks = first.split(/\s+/).filter((t) => t && t !== 'final' && !t.startsWith('@'));
  if (toks.length < 2) return null; // need `Type name`
  const type = toks[toks.length - 2]!.replace(/<.*$/, ''); // drop generic args
  return /^[A-Z][A-Za-z0-9_]*$/.test(type) ? type : null;
}

async function springEventEdges(ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  return channelPassEdges(
    springEventDomain(ctx),
    (file) => springEventSites(file, ctx),
    (type, files, sitesOf) => springEventTypeEdges(type, files, ctx, sitesOf),
    onYield,
  );
}

/** A site of springEdges, keyed by the event type: a listener method of the type, or a `publishEvent(new X(…))`. */
export type SpringEventSite = ChannelSite & (
  | { kind: 'listener'; node: Node }
  | { kind: 'publish'; line: number }
);

/** The `.java` files springEdges reads, in path order: its domain. */
export function springEventDomain(ctx: ResolutionContext): string[] {
  return ctx.getAllFiles().filter((file) => SPRING_JAVA_EXT.test(file));
}

/** springEdges's sites in one `.java` file: its listener methods and its publish sites, each with its event type. */
export function springEventSites(file: string, ctx: ResolutionContext): SpringEventSite[] {
  const sites: SpringEventSite[] = [];
  const content = ctx.readFile(file);
  if (!content) return sites;
  const hasAnno = content.includes('@EventListener') || content.includes('@TransactionalEventListener');
  const hasAppListener = SPRING_APP_LISTENER_RE.test(content);
  if (hasAnno || hasAppListener) {
    const lines = content.split('\n');
    for (const node of ctx.getNodesInFile(file)) {
      if (node.kind !== 'method') continue;
      // Collect this method's own leading annotation block (consecutive `@`-lines from startLine).
      const annoLines: string[] = [];
      for (let i = node.startLine - 1; i < lines.length && i < node.startLine + 7; i++) {
        const t = (lines[i] ?? '').trim();
        if (!t.startsWith('@')) break; // reached the declaration → stop (no bleed into next method)
        annoLines.push(t);
      }
      const head = annoLines.join('\n');
      const annotated = hasAnno && SPRING_LISTENER_ANNO_RE.test(head);
      const isAppListener = hasAppListener && node.name === 'onApplicationEvent';
      if (!annotated && !isAppListener) continue;
      let type = springFirstParamType(node.signature);
      if (!type && annotated) {
        const m = SPRING_ANNO_TYPE_RE.exec(head);
        if (m) type = m[1]!;
      }
      if (!type) continue;
      sites.push({ key: type, file, offset: 0, kind: 'listener', node }); // a listener orders no edge
    }
  }
  if (content.includes('.publishEvent(')) {
    const safe = stripCommentsForRegex(content, 'java');
    SPRING_PUBLISH_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = SPRING_PUBLISH_RE.exec(safe))) {
      sites.push({ key: m[1]!, file, offset: m.index, kind: 'publish', line: lineOf(safe, m.index) });
    }
  }
  return sites;
}

/**
 * springEdges for one event type, from its sites in `files` (in path order):
 * the method at each `publishEvent(new X(…))` site → every listener of X. At
 * most SPRING_FANOUT_CAP edges per publishing file for this type.
 */
export function springEventTypeEdges(
  type: string,
  files: readonly string[],
  ctx: ResolutionContext,
  sitesOf: ChannelSitesOf<SpringEventSite> = channelSitesOf((file) => springEventSites(file, ctx)),
): ChannelEdge[] {
  const listeners: Node[] = [];
  const publishes: Array<SpringEventSite & { kind: 'publish' }> = [];
  for (const file of new Set(files)) {
    for (const site of sitesOf(file, type)) {
      if (site.kind === 'listener') listeners.push(site.node);
      else publishes.push(site);
    }
  }
  const edges: ChannelEdge[] = [];
  if (listeners.length === 0) return edges;
  const seen = new Set<string>();
  let file = '';
  let added = 0;
  for (const site of publishes) {
    if (site.file !== file) {
      file = site.file;
      added = 0;
    }
    if (added >= SPRING_FANOUT_CAP) continue;
    const disp = enclosingFn(ctx.getNodesInFile(site.file), site.line);
    if (!disp) continue;
    for (const target of listeners) {
      if (target.id === disp.id) continue;
      const pair = `${disp.id}>${target.id}`;
      if (seen.has(pair)) continue;
      seen.add(pair);
      edges.push({
        edge: {
          source: disp.id,
          target: target.id,
          kind: 'calls',
          line: site.line,
          provenance: 'heuristic',
          metadata: { synthesizedBy: 'spring-event', via: type, registeredAt: `${site.file}:${site.line}` },
        },
        file: site.file,
        offset: site.offset,
      });
      added++;
    }
  }
  return edges;
}

// ── MediatR request/notification dispatch (C#/.NET) ───────────────────────────
// MediatR decouples a Send/Publish call site from its Handle method through a mediator,
// linked by the request/notification TYPE (the IRequestHandler<T,…> generic):
//   // CancelOrderCommandHandler.cs — the handler
//   public class CancelOrderCommandHandler : IRequestHandler<CancelOrderCommand, bool> {
//       public async Task<bool> Handle(CancelOrderCommand request, CancellationToken ct) { … }
//   // some controller — the dispatch (usually a DIFFERENT file)
//   var command = new CancelOrderCommand(orderId);   await _mediator.Send(command);
// Bridge it: link the enclosing method at each mediator `.Send(x)`/`.Publish(x)` site → the
// `Handle` method of the handler for x's type. The sent type is resolved from the argument —
// inline `new X(…)`, a local `var v = new X(…)`, or a parameter/local declared `X v` — bounded
// to the enclosing method. Precision rests on TWO gates: the receiver must be mediator-ish
// (`mediator`/`sender`/`publisher`, so MAUI `MessagingCenter.Send` is ignored) AND the resolved
// type must be a known handler request type (so a same-named non-request DTO is never bridged).
// C# has no `signature` on method nodes, so the handler's request type is read from the class
// base-list source (`: IRequestHandler<X,…>`), not a param signature.
//
// A project often derives its own interfaces from MediatR's (`ICommandHandler<T>`,
// `IQueryHandler<T, R>`), or takes them from a package the index doesn't hold (the `Mediator`
// source generator, Ardalis.SharedKernel), so no list of names can be complete, and the
// derivation isn't always in the repository to read. What every handler writes is the type
// twice: in its base list and as the first parameter of its `Handle`. `class H : IAnything<X, R>`
// with `Handle(X request, …)` handles X, whatever the interface is called, and the two dispatch
// gates above still decide whether anything links to it.
const MEDIATR_HANDLER_BASE_RE = /(?:IRequestHandler|INotificationHandler)\s*<\s*([A-Za-z_]\w*)/;
const MEDIATR_DISPATCH_RE = /([A-Za-z_][\w.]*)\s*\.\s*(Send|Publish)\s*\(\s*(new\s+[A-Z]\w*|[A-Za-z_]\w*)/g;
const MEDIATR_RECEIVER_RE = /(?:mediator|sender|publisher)/i;
export const MEDIATR_CS_EXT = /\.cs$/;
export const MEDIATR_FANOUT_CAP = 80;
const MEDIATR_HANDLER_DECL_LOOKAHEAD = 4; // lines from a class startLine to find a wrapped base list
const MEDIATR_CLASS_HEAD_LINES = 16; // a primary constructor can push the base list down
const MEDIATR_HANDLE_FIRST_PARAM_RE = /\bHandle\s*\(\s*(?:\[[^\]]*\]\s*)?(?:[A-Za-z_]\w*\.)*([A-Za-z_]\w*)/;

/** How many leading folders two files share. */
function sharedFolders(a: string, b: string): number {
  const left = a.split('/');
  const right = b.split('/');
  let n = 0;
  while (n < left.length - 1 && n < right.length - 1 && left[n] === right[n]) n++;
  return n;
}

/**
 * The handlers a dispatch in `file` can reach, of the several sharing a type's name: a template
 * repository keeps whole solutions side by side (`src/`, `sample/`), each with its own
 * `CreateContributorCommand`. `Send` has one handler, so the nearest wins. `Publish` fans out
 * across a solution's modules, so only a handler in another top-level folder goes.
 */
function reachableHandlers(targets: Node[], file: string, verb: string): Node[] {
  if (targets.length < 2) return targets;
  const shared = targets.map((t) => sharedFolders(file, t.filePath));
  const best = maxOf(shared);
  if (verb === 'Send') return targets.filter((_, i) => shared[i] === best);
  return best > 0 ? targets.filter((_, i) => shared[i]! > 0) : targets;
}

/** The types a class's base list names as generic arguments, its own type parameters and primary constructor aside. */
function mediatrBaseListTypes(lines: string[], classStart: number): Set<string> {
  const head = lines.slice(classStart - 1, classStart - 1 + MEDIATR_CLASS_HEAD_LINES).join('\n');
  const open = head.indexOf('{');
  const text = (open >= 0 ? head.slice(0, open) : head).replace(/\([^()]*(?:\([^()]*\)[^()]*)*\)/g, ' ');
  const colon = text.indexOf(':');
  const types = new Set<string>();
  if (colon < 0) return types;
  const own = /<([^<>]*)>/.exec(text.slice(0, colon))?.[1]?.split(',').map((t) => t.trim()) ?? [];
  for (const m of text.slice(colon + 1).matchAll(/[<,]\s*(?:[A-Za-z_]\w*\.)*([A-Za-z_]\w*)/g)) {
    if (!own.includes(m[1]!)) types.add(m[1]!);
  }
  return types;
}

/** The type a `Handle` method takes first, or null when its head can't be read. */
function mediatrHandledType(lines: string[], handle: Node): string | null {
  const head = lines.slice(handle.startLine - 1, handle.startLine + 2).join(' ');
  return MEDIATR_HANDLE_FIRST_PARAM_RE.exec(head)?.[1] ?? null;
}

/** The type sent at a MediatR `.Send(arg)`/`.Publish(arg)` site: an inline `new X(…)`, else
 *  `arg` as an identifier resolved within the enclosing method — a `… arg = new X(…)` assignment
 *  (wins), or a parameter/local declared `X arg`. Returns null when the type can't be seen. */
function resolveMediatrArgType(arg: string, lines: string[], methodStart: number, dispatchLine: number): string | null {
  const inl = /^new\s+([A-Z]\w*)/.exec(arg);
  if (inl) return inl[1]!;
  if (!/^[A-Za-z_]\w*$/.test(arg)) return null;
  const assignRe = new RegExp(`\\b${arg}\\b\\s*=\\s*new\\s+([A-Z]\\w*)`);
  // A mapper's result: `var command = mapper.Map<CreateBooking>(request)`, `.Adapt<X>()`.
  const mappedRe = new RegExp(`\\b${arg}\\b\\s*=[^;]*?\\.\\s*\\w+<(?:[^<>;]*,\\s*)?(?:\\w+\\.)*([A-Z]\\w*)>\\s*\\(`);
  const declRe = new RegExp(`\\b([A-Z]\\w*)\\b\\s+${arg}\\b`);
  let declType: string | null = null;
  for (let i = Math.max(0, methodStart - 1); i < dispatchLine && i < lines.length; i++) {
    const ln = lines[i] ?? '';
    const a = assignRe.exec(ln);
    if (a) return a[1]!; // an explicit `arg = new X` is the most specific — take it
    const mapped = mappedRe.exec(ln);
    if (mapped) return mapped[1]!;
    if (!declType) {
      const d = declRe.exec(ln);
      if (d) declType = d[1]!; // a `X arg` declaration — remember, but keep scanning for an assignment
    }
  }
  return declType;
}

async function mediatrDispatchEdges(ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  return channelPassEdges(
    mediatrDomain(ctx),
    (file) => mediatrSites(file, ctx),
    (type, files, sitesOf) => mediatrTypeEdges(type, files, ctx, sitesOf),
    onYield,
  );
}

/**
 * A site of mediatrEdges, keyed by the request/notification type: a mediator
 * `.Send(x)`/`.Publish(x)` with the method it is in, or a handler's `Handle`
 * registered for the type.
 */
export type MediatrSite = ChannelSite & (
  | { kind: 'dispatch'; line: number; verb: string; from: Node }
  | { kind: 'handler'; node: Node }
);

/** The `.cs` files mediatrEdges reads, in path order: its domain. */
export function mediatrDomain(ctx: ResolutionContext): string[] {
  return ctx.getAllFiles().filter((file) => MEDIATR_CS_EXT.test(file));
}

/**
 * mediatrEdges's sites in one `.cs` file: its mediator dispatches, each with the
 * type it sends, and one site per handler registration, with the type handled.
 */
export function mediatrSites(file: string, ctx: ResolutionContext): MediatrSite[] {
  const sites: MediatrSite[] = [];
  const content = ctx.readFile(file);
  if (!content) return sites;
  if (content.includes('.Send(') || content.includes('.Publish(')) {
    const safe = stripCommentsForRegex(content, 'csharp');
    const safeLines = safe.split('\n');
    const nodesInFile = ctx.getNodesInFile(file);
    MEDIATR_DISPATCH_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = MEDIATR_DISPATCH_RE.exec(safe))) {
      if (!MEDIATR_RECEIVER_RE.test(m[1]!)) continue; // not a mediator (MessagingCenter, HttpClient, …)
      const line = lineOf(safe, m.index);
      const from = enclosingFn(nodesInFile, line);
      if (!from) continue;
      const type = resolveMediatrArgType(m[3]!, safeLines, from.startLine, line);
      if (type) sites.push({ key: type, file, offset: m.index, kind: 'dispatch', line, verb: m[2]!, from });
    }
  }
  if (content.includes('Handle(')) {
    const lines = content.split('\n');
    const nodesInFile = ctx.getNodesInFile(file);
    const handleMethods = nodesInFile.filter((n) => n.kind === 'method' && n.name === 'Handle');
    // A handler orders no edge; its type's channel keeps each Handle once, at its first registration.
    const addHandler = (type: string, handle: Node): void => {
      sites.push({ key: type, file, offset: 0, kind: 'handler', node: handle });
    };
    for (const cls of nodesInFile) {
      if (cls.kind !== 'class') continue;
      const end = cls.endLine ?? cls.startLine;
      const handles = handleMethods.filter((n) => n.startLine >= cls.startLine && n.startLine <= end);
      if (handles.length === 0) continue;
      const lookahead = lines.slice(cls.startLine - 1, cls.startLine - 1 + MEDIATR_HANDLER_DECL_LOOKAHEAD).join('\n');
      // Up to the body: the next lines can be the next class's.
      const decl = lookahead.split('{', 1)[0]!;
      const m = MEDIATR_HANDLER_BASE_RE.exec(decl);
      if (m) addHandler(m[1]!, handles[0]!);
      const baseTypes = mediatrBaseListTypes(lines, cls.startLine);
      for (const handle of handles) {
        const type = mediatrHandledType(lines, handle);
        if (type && baseTypes.has(type)) addHandler(type, handle);
      }
    }
  }
  return sites;
}

/**
 * mediatrEdges for one request/notification type, from its sites in `files` (in
 * path order): the method at each dispatch of the type → the `Handle` of each
 * handler of the type the dispatch can reach. At most MEDIATR_FANOUT_CAP edges per
 * dispatching file for this type.
 */
export function mediatrTypeEdges(
  type: string,
  files: readonly string[],
  ctx: ResolutionContext,
  sitesOf: ChannelSitesOf<MediatrSite> = channelSitesOf((file) => mediatrSites(file, ctx)),
): ChannelEdge[] {
  const handlers: Node[] = [];
  const handlerIds = new Set<string>();
  const dispatches: Array<MediatrSite & { kind: 'dispatch' }> = [];
  for (const file of new Set(files)) {
    for (const site of sitesOf(file, type)) {
      if (site.kind === 'dispatch') dispatches.push(site);
      else if (!handlerIds.has(site.node.id)) {
        handlerIds.add(site.node.id);
        handlers.push(site.node);
      }
    }
  }
  const edges: ChannelEdge[] = [];
  if (handlers.length === 0) return edges;
  const seen = new Set<string>();
  let file = '';
  let added = 0;
  for (const site of dispatches) {
    if (site.file !== file) {
      file = site.file;
      added = 0;
    }
    if (added >= MEDIATR_FANOUT_CAP) continue;
    for (const target of reachableHandlers(handlers, site.file, site.verb)) {
      if (target.id === site.from.id) continue;
      const pair = `${site.from.id}>${target.id}`;
      if (seen.has(pair)) continue;
      seen.add(pair);
      edges.push({
        edge: {
          source: site.from.id,
          target: target.id,
          kind: 'calls',
          line: site.line,
          provenance: 'heuristic',
          metadata: { synthesizedBy: 'mediatr-dispatch', via: type, registeredAt: `${site.file}:${site.line}` },
        },
        file: site.file,
        offset: site.offset,
      });
      added++;
    }
  }
  return edges;
}

// ── Sidekiq job dispatch (Ruby) ───────────────────────────────────────────────
// Sidekiq decouples a job's enqueue site from the worker's `perform`, linked by the WORKER
// CLASS NAME:
//   # app/workers/destroy_user_worker.rb
//   class DestroyUserWorker
//     include Sidekiq::Worker          # or Sidekiq::Job (the modern alias)
//     def perform(user_id) … end
//   # app/services/… — a DIFFERENT file
//   DestroyUserWorker.perform_async(user.id)   # also .perform_in(t, …) / .perform_at(t, …)
// Bridge it: link the enclosing method at each `Worker.perform_async/_in/_at(…)` site → that
// worker's instance `perform`. Name-keyed (like Celery): the receiver class must be a Sidekiq
// worker — gated by reading `include Sidekiq::Job|Worker` from the class body, since that mixin
// is an external gem module that forms no resolvable edge. ActiveJob's `perform_later`/`_now` is
// a different shape and deliberately not matched, so an ActiveJob-only app yields 0.
const SIDEKIQ_DISPATCH_RE = /([A-Z][A-Za-z0-9_]*(?:::[A-Z][A-Za-z0-9_]*)*)\s*\.\s*perform_(?:async|in|at)\b/g;
const SIDEKIQ_WORKER_RE = /\binclude\s+Sidekiq::(?:Job|Worker)\b/;
const SIDEKIQ_FANOUT_CAP = 80;

async function sidekiqDispatchEdges(ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  const edges: Edge[] = [];
  let scannedFiles = 0;
  for (const file of sidekiqDispatchDomain(ctx)) {
    if ((++scannedFiles & 15) === 0) await onYield();
    for (const edge of sidekiqDispatchFileEdges(file, ctx)) edges.push(edge);
  }
  return edges;
}

/**
 * The Ruby files sidekiqEdges reads for dispatch sites, in the pass's order: its
 * domain. The partitioner (INFRA-6812 R9, D6, PR c4) keeps one partition per file.
 */
export function sidekiqDispatchDomain(ctx: ResolutionContext): string[] {
  return ctx.getAllFiles().filter((file) => SIDEKIQ_RB_EXT.test(file));
}

/**
 * sidekiqEdges for one dispatching file: each `Worker.perform_async/_in/_at(…)`
 * site's enclosing method → that worker's `perform`. A dispatcher is a node of
 * this file, so no other file can emit the same pair.
 */
export function sidekiqDispatchFileEdges(file: string, ctx: ResolutionContext): Edge[] {
  const edges: Edge[] = [];
  const content = ctx.readFile(file);
  if (!content || !SIDEKIQ_DISPATCH_GATE.test(content)) return edges;
  // class node id → its instance `perform` method (null if the class isn't a Sidekiq worker),
  // memoized. Reads the class body for the mixin; only consulted for actual dispatch receivers.
  const performCache = new Map<string, Node | null>();
  const performOf = (cls: Node): Node | null => {
    let v = performCache.get(cls.id);
    if (v !== undefined) return v;
    v = null;
    const classSource = ctx.readFile(cls.filePath);
    if (classSource) {
      const end = cls.endLine ?? cls.startLine;
      const body = classSource.split('\n').slice(cls.startLine - 1, end).join('\n');
      if (SIDEKIQ_WORKER_RE.test(body)) {
        v = ctx.getNodesInFile(cls.filePath).find(
          (n) => n.kind === 'method' && n.name === 'perform' && n.startLine >= cls.startLine && n.startLine <= end
        ) ?? null;
      }
    }
    performCache.set(cls.id, v);
    return v;
  };

  // Resolve a (possibly namespaced) worker reference to its `perform`. A namespaced ref is
  // matched by EXACT qualified name first, so same-named workers in different namespaces
  // (forem has four `SendEmailNotificationWorker`s) resolve to the right one; an unqualified
  // ref falls back to the simple name and links only when a single worker bears it — an
  // ambiguous collision bails (precision over recall).
  const resolve = (ref: string): Node | null => {
    if (ref.includes('::')) {
      const q = ctx.getNodesByQualifiedName(ref).find((n) => n.kind === 'class' && performOf(n));
      if (q) return performOf(q);
    }
    const workers = ctx.getNodesByName(ref.split('::').pop()!).filter((n) => n.kind === 'class' && performOf(n));
    return workers.length === 1 ? performOf(workers[0]!) : null;
  };

  const seen = new Set<string>();
  const safe = stripCommentsForRegex(content, 'ruby');
  const nodesInFile = ctx.getNodesInFile(file);
  SIDEKIQ_DISPATCH_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  let added = 0;
  while ((m = SIDEKIQ_DISPATCH_RE.exec(safe)) && added < SIDEKIQ_FANOUT_CAP) {
    const line = lineOf(safe, m.index);
    const disp = enclosingFn(nodesInFile, line);
    if (!disp) continue;
    const target = resolve(m[1]!);
    if (!target || target.id === disp.id) continue;
    const key = `${disp.id}>${target.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({
      source: disp.id,
      target: target.id,
      kind: 'calls',
      line,
      provenance: 'heuristic',
      metadata: { synthesizedBy: 'sidekiq-dispatch', via: m[1]!, registeredAt: `${file}:${line}` },
    });
    added++;
  }
  return edges;
}

// ── Erlang behaviour-callback dispatch ────────────────────────────────────────
// An Erlang behaviour is a compile-checked callback contract: the behaviour
// module declares `-callback init(...) -> ...`, implementers declare
// `-behaviour(B)` and export the callbacks, and the framework side dispatches
// through a VARIABLE module — cowboy's `Handler:init(Req, Opts)` and
// `Middleware:execute(Req, Env)` folds, ejabberd's `Mod:start/2`. Extraction
// deliberately leaves var-module calls silent (no static target), so the flow
// breaks at exactly the hop agents ask about (request → handler init). Bridge:
//
//   dispatch site `Var:fn(args…)` → every in-repo implementer of the behaviour
//   declaring `fn` with the SITE's arity — provided exactly ONE in-repo
//   behaviour declares (fn, arity); a name+arity collision across behaviours
//   bails (silent beats wrong) — and the implementer defines and exports `fn`.
//
// Behaviours are discovered by scanning every Erlang file for `-callback`
// declarations (not just `implements` targets), so a behaviour with zero
// implementers still participates in the ambiguity gate. Fan-out control: a
// mega-behaviour (ejabberd's gen_mod, ~200 mod_* implementers) would mint
// hundreds of edges per site that READ as complete coverage while being
// arbitrary — above the cap the site is skipped entirely and the boundary
// stays visibly dynamic (explore's boundary announcer covers it) instead of
// silently truncated.
export const ERLANG_EXT = /\.(?:erl|hrl)$/;
// `Var:fn(` — variable (capitalized) module, lowercase function, immediate
// open-paren. The leading char class rejects `?MODULE:fn(` (macro), `a:b(`
// (static remote call, already linked), and mid-word matches.
const ERLANG_DISPATCH_RE = /(^|[^?\w@'])([A-Z][A-Za-z0-9_@]*):([a-z][A-Za-z0-9_@]*)\(/g;
const ERLANG_CALLBACK_DECL_RE = /(^|\n)\s*-callback\s+('[^'\n]+'|[a-z][A-Za-z0-9_@]*)\s*\(/g;
const ERLANG_BEHAVIOUR_FANOUT_CAP = 24;

/**
 * Argument count of the call/declaration whose `(` sits at `openIdx` —
 * top-level commas + 1, `()` → 0, unbalanced/oversized → -1. Skips nested
 * (), [], {}, <<>> content, `"strings"`, `'atoms'`, and `$c` char literals,
 * so `-callback init(fun((a, b) -> ok), #{k => v}) -> ok.` counts 2.
 */
function erlangArityAt(src: string, openIdx: number): number {
  let depth = 1;
  // `<<1,2,3>>` binary literals: commas inside are element separators, not
  // argument separators. Tracked separately from bracket depth because the
  // single-char `<`/`>` comparison operators must stay inert (#1358).
  let binDepth = 0;
  let commas = 0;
  let sawArg = false;
  const limit = Math.min(src.length, openIdx + 4000);
  for (let i = openIdx + 1; i < limit; i++) {
    const ch = src[i]!;
    if (ch === '"' || ch === "'") {
      i++;
      while (i < limit && src[i] !== ch) {
        if (src[i] === '\\') i++;
        i++;
      }
      sawArg = true;
      continue;
    }
    if (ch === '$') {
      i++;
      if (src[i] === '\\') i++;
      sawArg = true;
      continue;
    }
    if (ch === '<' && src[i + 1] === '<') { binDepth++; i++; sawArg = true; continue; }
    if (ch === '>' && src[i + 1] === '>' && binDepth > 0) { binDepth--; i++; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth++; sawArg = true; continue; }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth--;
      if (depth === 0) return sawArg ? commas + 1 : 0;
      continue;
    }
    if (ch === ',' && depth === 1 && binDepth === 0) { commas++; continue; }
    if (!/\s/.test(ch)) sawArg = true;
  }
  return -1;
}

/**
 * Nix module-system option wiring. A NixOS/home-manager/nix-darwin option is
 * DECLARED in one module (`options.launchd.user.agents = mkOption { ... }`)
 * and SET in others (`launchd.user.agents.yabai = { ... }` inside a module's
 * config) — the connection happens by option-path unification inside the
 * module-system evaluator, so there is no static call/import edge to follow
 * and flow questions ("how does services.yabai.enable become a launchd
 * service?") go dark at the module boundary.
 *
 * This pass links each config-write binding to the option declaration whose
 * path is the longest static-segment prefix of the write path. Precision gates:
 *  - only STATIC segments participate: plain identifiers, plus quoted segments
 *    (`"git/config"`, `"com.apple.dock"`) as opaque verbatim tokens that match
 *    only quote-exactly; an interpolated (`${name}`) segment ends the prefix,
 *    so dynamic paths never match beyond their static head;
 *  - matched prefixes must be ≥2 segments: 1-segment paths would wrongly link
 *    every package's `meta = { ... }` attrset to nixos's `options.meta`;
 *  - a prefix declared in more than one file is ambiguous → no edge (a wrong
 *    edge is worse than none);
 *  - writes physically inside an options block are declaration internals
 *    (types, defaults, examples), never config writes → excluded.
 * Both declaration spellings register: flat (`options.a.b = ...`) by name, and
 * nested (`options = { a.b = ...; }`) by line-span containment.
 */
function nixLeadingPlainSegments(name: string): string[] {
  const segs: string[] = [];
  let i = 0;
  const n = name.length;
  while (i < n) {
    if (name[i] === '"') {
      // Quoted segment — an opaque verbatim token (quotes kept, so it can
      // never collide with a plain identifier). `NSGlobalDomain."com.apple.
      // mouse.tapBehavior"` must match ITS OWN quoted declaration, not
      // whichever sibling registered the shared plain prefix first.
      let j = i + 1;
      while (j < n && name[j] !== '"') {
        if (name[j] === '\\') j++;
        j++;
      }
      if (j >= n) return segs; // unterminated — stop at the static head
      const tok = name.slice(i, j + 1);
      if (tok.includes('${')) return segs; // interpolated → dynamic → stop
      segs.push(tok);
      i = j + 1;
      if (i >= n) break;
      if (name[i] !== '.') return segs;
      i++;
      continue;
    }
    let j = i;
    while (j < n && name[j] !== '.') {
      if (name[j] === '"' || (name[j] === '$' && name[j + 1] === '{')) return segs;
      j++;
    }
    const seg = name.slice(i, j);
    if (!/^[A-Za-z_][A-Za-z0-9_'-]*$/.test(seg)) return segs;
    segs.push(seg);
    i = j + 1;
  }
  return segs;
}

async function nixOptionPathEdges(queries: QueryBuilder, onYield: MaybeYield): Promise<Edge[]> {
  const channels = new Map<string, NixOptionSite[]>();
  let scanned = 0;
  for (const file of nixOptionPathDomain(queries)) {
    if ((++scanned & 15) === 0) await onYield();
    for (const site of nixOptionPathFileSites(file, queries)) {
      const sites = channels.get(site.channel);
      if (sites) sites.push(site);
      else channels.set(site.channel, [site]);
    }
  }
  const edges: Edge[] = [];
  for (const [channel, sites] of channels) {
    for (const edge of nixOptionPathChannelEdges(channel, sites)) edges.push(edge);
  }
  return edges;
}

/** A nix binding nixOptionEdges reads: its node and the static segments of its name. */
export interface NixOptionBinding {
  id: string;
  filePath: string;
  startLine: number;
  endLine: number;
  segs: string[];
}

/**
 * One site of nixOptionEdges in one file: a declaration of the option path
 * `declares` (two segments or more), or a config write (`declares` absent).
 * `channel` is the first two segments of the path (of a write's, after a leading
 * `config`): every prefix a write can match starts with them, so a channel's sites
 * decide its writes' edges alone.
 */
export interface NixOptionSite {
  readonly channel: string;
  readonly declares?: string;
  readonly binding: NixOptionBinding;
}

/**
 * The files of the nix bindings (variables, then the odd function-valued option),
 * in the pass's order (each file where its first binding comes): nixOptionEdges's
 * domain. One streaming pass over the bindings; memory stays O(files), not O(all
 * nodes) (#610). The partitioner (INFRA-6812 R9, D6, PR c4) keeps one partition per
 * channel and finds a channel's files among the files its sites came from.
 */
export function nixOptionPathDomain(queries: QueryBuilder): string[] {
  const files = new Set<string>();
  for (const kind of ['variable', 'function'] as NodeKind[]) {
    for (const node of queries.iterateNodesByKindIn(kind, ['nix'])) files.add(node.filePath);
  }
  return [...files];
}

/**
 * The declarations and config writes of one nix file, each with its channel: the
 * per-file site scan of nixOptionEdges. It reads that file's nodes only.
 */
export function nixOptionPathFileSites(file: string, queries: QueryBuilder): NixOptionSite[] {
  // The file's bindings in the order the pass streams them: its variables by line
  // (then id), then its functions.
  const nodes = queries.getNodesByFile(file).filter((node) => node.language === 'nix');
  const recs: NixOptionBinding[] = [];
  for (const kind of ['variable', 'function'] as NodeKind[]) {
    for (const node of nodes) {
      if (node.kind !== kind) continue;
      const segs = nixLeadingPlainSegments(node.name);
      if (segs.length === 0) continue;
      recs.push({ id: node.id, filePath: node.filePath, startLine: node.startLine, endLine: node.endLine, segs });
    }
  }

  // Walk bindings outermost-first with a stack of active option spans,
  // composing nested declaration paths (`options = { services.foo = {
  // enable = mkOption ...; }; }` registers services.foo AND services.foo.enable).
  // An `options` binding nested inside another option span is a SUBMODULE's
  // own namespace (`attrsOf (submodule { options = ...; })`) — its internals
  // are not globally addressable, so the sentinel blocks registration below it
  // while still excluding the region from write candidates.
  const SUBMODULE = '\u0000submodule';
  const sites: NixOptionSite[] = [];
  const register = (path: string[], rec: NixOptionBinding) => {
    if (path.length < 2 || path.includes(SUBMODULE)) return;
    sites.push({ channel: path.slice(0, 2).join('.'), declares: path.join('.'), binding: rec });
  };
  recs.sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine);
  const stack: Array<{ start: number; end: number; prefix: string[] }> = [];
  for (const rec of recs) {
    while (stack.length > 0 && stack[stack.length - 1]!.end < rec.startLine) stack.pop();
    // Strict containment at line granularity: a one-line nested binding is
    // indistinguishable from its container, so it stays unclassified (rare
    // in module code, where option blocks are multi-line).
    const enclosing =
      stack.length > 0 &&
      rec.startLine >= stack[stack.length - 1]!.start &&
      rec.endLine <= stack[stack.length - 1]!.end &&
      !(rec.startLine === stack[stack.length - 1]!.start && rec.endLine === stack[stack.length - 1]!.end)
        ? stack[stack.length - 1]!
        : null;

    if (rec.segs[0] === 'options') {
      const ownPath = rec.segs.slice(1); // [] for the bare `options = { ... }` spelling
      const prefix = enclosing ? [SUBMODULE] : ownPath;
      register(prefix, rec);
      stack.push({ start: rec.startLine, end: rec.endLine, prefix });
      continue;
    }
    if (enclosing) {
      const composed = [...enclosing.prefix, ...rec.segs];
      register(composed, rec);
      stack.push({ start: rec.startLine, end: rec.endLine, prefix: composed });
      continue;
    }
    // `config.services.x = ...` spells the same write with an explicit prefix.
    const segs = rec.segs[0] === 'config' ? rec.segs.slice(1) : rec.segs;
    if (rec.segs.length >= 2 && segs.length >= 2) {
      sites.push({ channel: segs.slice(0, 2).join('.'), binding: rec });
    }
  }
  return sites;
}

/**
 * nixOptionEdges for one channel: each config write → the option declaration whose
 * path is its longest declared prefix, from the channel's sites in file order.
 */
export function nixOptionPathChannelEdges(channel: string, sites: readonly NixOptionSite[]): Edge[] {
  const decls = new Map<string, NixOptionBinding[]>();
  const writes: NixOptionBinding[] = [];
  for (const site of sites) {
    if (site.channel !== channel) continue;
    if (site.declares === undefined) {
      writes.push(site.binding);
      continue;
    }
    const arr = decls.get(site.declares);
    if (arr) arr.push(site.binding);
    else decls.set(site.declares, [site.binding]);
  }
  const edges: Edge[] = [];
  if (decls.size === 0 || writes.length === 0) return edges;
  for (const w of writes) {
    const segs = w.segs[0] === 'config' ? w.segs.slice(1) : w.segs;
    if (segs.length < 2) continue;
    // Longest prefix wins; an ambiguous longest match does NOT fall back to a
    // shorter one (that would link `services.nginx.virtualHosts.x` to
    // `options.services.nginx` when virtualHosts is the contested path).
    for (let len = Math.min(segs.length, 6); len >= 2; len--) {
      const candidates = decls.get(segs.slice(0, len).join('.'));
      if (!candidates || candidates.length === 0) continue;
      const files = new Set(candidates.map((c) => c.filePath));
      if (files.size === 1) {
        const target = candidates[0]!;
        if (target.id !== w.id) {
          edges.push({
            source: w.id,
            target: target.id,
            kind: 'references',
            line: w.startLine,
            provenance: 'heuristic',
            metadata: {
              synthesizedBy: 'nix-option-path',
              optionPath: segs.slice(0, len).join('.'),
              registeredAt: `${target.filePath}:${target.startLine}`,
            },
          });
        }
      }
      break; // longest hit decides, matched or ambiguous
    }
  }
  return edges;
}

async function erlangBehaviourDispatchEdges(queries: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  return channelPassEdges(
    erlangBehaviourDomain(queries, ctx),
    (file) => erlangBehaviourSites(file, ctx),
    (key, files, sitesOf) => erlangBehaviourCallbackEdges(key, files, queries, ctx, sitesOf),
    onYield,
  );
}

/**
 * A site of erlangBehaviourEdges, keyed by the callback's `name/arity`: a
 * `-callback` declaration in a behaviour module, or a `Var:fn(…)` dispatch.
 * The key is the callback, not the behaviour, because which behaviour a
 * dispatch reaches depends on every declaration of that `name/arity`.
 */
export type ErlangBehaviourSite = ChannelSite & { fn: string; arity: number } & (
  | { kind: 'callback'; behaviour: Node }
  | { kind: 'dispatch'; line: number }
);

/**
 * The Erlang files erlangBehaviourEdges reads, in path order: its domain. None
 * when the index holds no Erlang module (no behaviour, so no edge).
 */
export function erlangBehaviourDomain(queries: QueryBuilder, ctx: ResolutionContext): string[] {
  for (const _ of queries.iterateNodesByKindIn('namespace', ['erlang'])) {
    return ctx.getAllFiles().filter((file) => ERLANG_EXT.test(file));
  }
  return [];
}

/** erlangBehaviourEdges's sites in one Erlang file: its module's `-callback` declarations and its `Var:fn(…)` calls. */
export function erlangBehaviourSites(file: string, ctx: ResolutionContext): ErlangBehaviourSite[] {
  const sites: ErlangBehaviourSite[] = [];
  const content = ctx.readFile(file);
  if (!content) return sites;
  const hasCallbacks = content.includes('-callback');
  const hasDispatches = /[A-Z][A-Za-z0-9_@]*:[a-z]/.test(content);
  if (!hasCallbacks && !hasDispatches) return sites;
  const safe = stripCommentsForRegex(content, 'erlang');
  // A .hrl or module-less file can't be a behaviour.
  const behaviour = hasCallbacks
    ? ctx.getNodesInFile(file).find((n) => n.kind === 'namespace' && n.language === 'erlang')
    : undefined;
  if (behaviour) {
    ERLANG_CALLBACK_DECL_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = ERLANG_CALLBACK_DECL_RE.exec(safe))) {
      const fn = m[2]!.replace(/^'|'$/g, '');
      const arity = erlangArityAt(safe, m.index + m[0].length - 1);
      if (arity < 0) continue;
      sites.push({ key: `${fn}/${arity}`, file, offset: m.index, fn, arity, kind: 'callback', behaviour });
    }
  }
  if (hasDispatches) {
    ERLANG_DISPATCH_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = ERLANG_DISPATCH_RE.exec(safe))) {
      const fn = m[3]!;
      const arity = erlangArityAt(safe, m.index + m[0].length - 1);
      if (arity < 0) continue;
      sites.push({ key: `${fn}/${arity}`, file, offset: m.index, fn, arity, kind: 'dispatch', line: lineOf(safe, m.index) });
    }
  }
  return sites;
}

/**
 * erlangBehaviourEdges for one callback `name/arity`, from its sites in `files`
 * (in path order): when exactly one behaviour declares it, each dispatch
 * site's function → that callback in every implementer of the behaviour that
 * defines and exports it with that arity. Implementers are keyed lookups (the
 * behaviour's `implements` edges and the implementer's own nodes).
 */
export function erlangBehaviourCallbackEdges(
  key: string,
  files: readonly string[],
  queries: QueryBuilder,
  ctx: ResolutionContext,
  sitesOf: ChannelSitesOf<ErlangBehaviourSite> = channelSitesOf((file) => erlangBehaviourSites(file, ctx)),
): ChannelEdge[] {
  const behaviours: Node[] = [];
  const dispatches: Array<ErlangBehaviourSite & { kind: 'dispatch' }> = [];
  for (const file of new Set(files)) {
    for (const site of sitesOf(file, key)) {
      if (site.kind === 'dispatch') dispatches.push(site);
      else if (!behaviours.some((b) => b.id === site.behaviour.id)) behaviours.push(site.behaviour);
    }
  }
  const edges: ChannelEdge[] = [];
  // Unknown or ambiguous: a name+arity two behaviours declare bails.
  if (behaviours.length !== 1 || dispatches.length === 0) return edges;
  const behaviour = behaviours[0]!;
  const { fn, arity } = dispatches[0]!;
  // The target is the implementer module's own exported `fn` node OF THE
  // SITE'S ARITY — function qualifiedNames carry arity (`mod::fn/2`, #1610),
  // so the arity the dispatch site used selects among same-named definitions.
  const qnArity = (qn: string): number => {
    const m = /\/(\d{1,3})$/.exec(qn);
    return m ? Number(m[1]) : -1;
  };
  const targets: Node[] = [];
  for (const e of queries.getIncomingEdges(behaviour.id, ['implements'])) {
    const impl = queries.getNodeById(e.source);
    if (!impl || impl.language !== 'erlang' || impl.kind !== 'namespace') continue;
    const fnNode = ctx
      .getNodesInFile(impl.filePath)
      .find(
        (n) =>
          n.kind === 'function' &&
          n.name === fn &&
          qnArity(n.qualifiedName) === arity &&
          n.isExported !== false,
      );
    if (fnNode) targets.push(fnNode);
  }
  if (targets.length === 0 || targets.length > ERLANG_BEHAVIOUR_FANOUT_CAP) return edges;
  const seen = new Set<string>();
  for (const site of dispatches) {
    const disp = enclosingFn(ctx.getNodesInFile(site.file), site.line);
    if (!disp) continue;
    for (const target of targets) {
      if (target.id === disp.id) continue;
      const pair = `${disp.id}>${target.id}`;
      if (seen.has(pair)) continue;
      seen.add(pair);
      edges.push({
        edge: {
          source: disp.id,
          target: target.id,
          kind: 'calls',
          line: site.line,
          provenance: 'heuristic',
          metadata: {
            synthesizedBy: 'erlang-behaviour',
            via: `${behaviour.name}:${fn}/${arity}`,
            registeredAt: `${site.file}:${site.line}`,
          },
        },
        file: site.file,
        offset: site.offset,
      });
    }
  }
  return edges;
}

// ── Laravel events (PHP) ──────────────────────────────────────────────────────
// Laravel decouples an event dispatch from its listener(s), linked by the EVENT CLASS:
//   // app/Events/PlaybackStarted.php  +  app/Listeners/UpdateLastfmNowPlaying.php
//   class UpdateLastfmNowPlaying { public function handle(PlaybackStarted $event) { … } }
//   // a controller / service — a DIFFERENT file
//   event(new PlaybackStarted($song, $user));
// Bridge it: link the enclosing method at each `event(new XEvent(...))` site → every listener's
// `handle` for XEvent. Listeners come from TWO registration mechanisms (both real, both needed):
//   (A) auto-discovery — a `handle(EventType $e)` typed first param (also splits a union A|B);
//   (B) the `protected $listen = [ XEvent::class => [Listener::class, …] ]` map in an
//       EventServiceProvider, which also covers a listener whose `handle()` is UNTYPED.
// Only `event(new X)` is matched — queued JOBS dispatch via `::dispatch()` and their `handle()`
// takes an injected service, never an event type, so jobs are excluded by construction.
const LARAVEL_DISPATCH_RE = /\bevent\s*\(\s*new\s+\\?([A-Za-z_][\w\\]*)/g;
export const LARAVEL_FANOUT_CAP = 200;
// A `$listen` entry: `Event::class => [Listener::class, …]`, key/values as `::class` or strings.
const LISTEN_ENTRY_RE = /(?:([A-Za-z_\\][\w\\]*)::class|'([^']+)'|"([^"]+)")\s*=>\s*\[([^\]]*)\]/g;
const LISTEN_CLASS_RE = /(?:([A-Za-z_\\][\w\\]*)::class|'([^']+)'|"([^"]+)")/g;

/** Short class name from a PHP reference: `\App\Events\Foo` / `App\Events::Foo` → `Foo`. */
function phpSimpleName(s: string): string {
  return s.replace(/^\\/, '').split('\\').pop()!.split('::').pop()!.trim();
}

/** The first-parameter class type(s) of a `handle(...)` declaration — union-split, short-named,
 *  primitives dropped. `handle(A|B $e)` → [A, B]; `handle(string $x)` / `handle()` → []. */
function laravelHandleEventTypes(decl: string): string[] {
  const m = /function\s+handle\s*\(\s*(?:\.\.\.\s*)?(\??[A-Za-z_\\][\w\\|]*)\s+&?\s*(?:\.\.\.\s*)?\$/.exec(decl);
  if (!m) return [];
  return m[1]!
    .replace(/^\?/, '')
    .split('|')
    .map((t) => phpSimpleName(t))
    .filter((t) => /^[A-Z]\w*$/.test(t));
}

/** From an opening `[`, the bracket-balanced body up to its matching `]`. */
function phpArrayBody(src: string, openIdx: number): string | null {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    if (src[i] === '[') depth++;
    else if (src[i] === ']' && --depth === 0) return src.slice(openIdx + 1, i);
  }
  return null;
}

async function laravelEventEdges(ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  return channelPassEdges(
    laravelEventDomain(ctx),
    (file) => laravelEventSites(file, ctx),
    (key, files, sitesOf) => laravelEventTypeEdges(key, files, ctx, sitesOf),
    onYield,
  );
}

/**
 * A site of laravelEdges, keyed by the event's short class name: a listener
 * `handle` typed with the event (one site per type of a union), a listener
 * class a `$listen` entry registers for the event, or an `event(new X(…))`
 * dispatch.
 */
export type LaravelEventSite = ChannelSite & (
  | { kind: 'handle'; handle: Node }
  | { kind: 'listen'; listener: string }
  | { kind: 'dispatch'; line: number }
);

/** The PHP files laravelEdges reads, in the index's file order: its domain. */
export function laravelEventDomain(ctx: ResolutionContext): string[] {
  return ctx.getAllFiles().filter((file) => LARAVEL_PHP_EXT.test(file));
}

/**
 * laravelEdges's sites in one PHP file, in the order the pass reads them: its
 * typed listener `handle` methods, its `$listen` map's listener classes, then
 * its `event(new X(…))` dispatches.
 */
export function laravelEventSites(file: string, ctx: ResolutionContext): LaravelEventSite[] {
  const sites: LaravelEventSite[] = [];
  const content = ctx.readFile(file);
  if (!content) return sites;

  // (A) typed listener handles — node-driven, so a commented-out method can't leak in.
  if (content.includes('function handle')) {
    const lines = content.split('\n');
    const lineStart = [0];
    for (const line of lines) lineStart.push(lineStart[lineStart.length - 1]! + line.length + 1);
    for (const node of ctx.getNodesInFile(file)) {
      if (node.kind !== 'method' || node.name !== 'handle') continue;
      const decl = lines.slice(node.startLine - 1, node.startLine + 2).join('\n');
      const offset = lineStart[node.startLine - 1] ?? content.length;
      for (const key of laravelHandleEventTypes(decl)) sites.push({ key, file, offset, kind: 'handle', handle: node });
    }
  }

  const hasListen = content.includes('$listen');
  const hasDispatch = content.includes(LARAVEL_EVENT_DISPATCH);
  if (!hasListen && !hasDispatch) return sites;
  const safe = stripCommentsForRegex(content, 'php');

  // (B) the EventServiceProvider `$listen` map — parsed from comment-stripped source so a
  // fully-commented map (firefly's, on auto-discovery) contributes nothing. Each listener
  // class of an entry is a site of the entry's event.
  if (hasListen) {
    const decl = safe.search(/\$listen\s*=\s*\[/);
    const open = decl >= 0 ? safe.indexOf('[', decl) : -1;
    const body = decl >= 0 ? phpArrayBody(safe, open) : null;
    if (body) {
      LISTEN_ENTRY_RE.lastIndex = 0;
      let em: RegExpExecArray | null;
      while ((em = LISTEN_ENTRY_RE.exec(body))) {
        const key = phpSimpleName(em[1] ?? em[2] ?? em[3] ?? '');
        const listOffset = open + 1 + em.index + em[0].length - 1 - em[4]!.length;
        LISTEN_CLASS_RE.lastIndex = 0;
        let lm: RegExpExecArray | null;
        while ((lm = LISTEN_CLASS_RE.exec(em[4]!))) {
          const listener = phpSimpleName(lm[1] ?? lm[2] ?? lm[3] ?? '');
          sites.push({ key, file, offset: listOffset + lm.index, kind: 'listen', listener });
        }
      }
    }
  }

  if (hasDispatch) {
    LARAVEL_DISPATCH_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = LARAVEL_DISPATCH_RE.exec(safe))) {
      sites.push({ key: phpSimpleName(m[1]!), file, offset: m.index, kind: 'dispatch', line: lineOf(safe, m.index) });
    }
  }
  return sites;
}

/** A listener class's `handle` method, from the class's own file's nodes. */
function laravelHandleOf(ctx: ResolutionContext, cls: Node): Node | null {
  return ctx
    .getNodesInFile(cls.filePath)
    .find(
      (n) => n.kind === 'method' && n.name === 'handle'
        && n.startLine >= cls.startLine && n.startLine <= (cls.endLine ?? cls.startLine)
    ) ?? null;
}

/**
 * laravelEdges for one event (its short class name), from its sites in `files`
 * (in domain order): each `event(new X(…))` site's enclosing function → every
 * listener `handle` of the event, listeners in site order and deduped by id. A
 * `$listen` entry's listener class is a keyed lookup by name. The fan-out cap
 * counts per (dispatching file, event).
 */
export function laravelEventTypeEdges(
  key: string,
  files: readonly string[],
  ctx: ResolutionContext,
  sitesOf: ChannelSitesOf<LaravelEventSite> = channelSitesOf((file) => laravelEventSites(file, ctx)),
): ChannelEdge[] {
  const listeners = new Map<string, Node>();
  const dispatches: Array<LaravelEventSite & { kind: 'dispatch' }> = [];
  for (const file of new Set(files)) {
    for (const site of sitesOf(file, key)) {
      if (site.kind === 'dispatch') dispatches.push(site);
      else if (site.kind === 'handle') listeners.set(site.handle.id, site.handle);
      else {
        const cls = ctx.getNodesByName(site.listener).find((n) => n.kind === 'class' && laravelHandleOf(ctx, n));
        if (cls) {
          const handle = laravelHandleOf(ctx, cls)!;
          listeners.set(handle.id, handle);
        }
      }
    }
  }
  const edges: ChannelEdge[] = [];
  if (listeners.size === 0) return edges;
  const seen = new Set<string>();
  const addedIn = new Map<string, number>();
  const nodesIn = new Map<string, readonly Node[]>();
  for (const site of dispatches) {
    let added = addedIn.get(site.file) ?? 0;
    if (added >= LARAVEL_FANOUT_CAP) continue;
    let nodesInFile = nodesIn.get(site.file);
    if (!nodesInFile) nodesIn.set(site.file, (nodesInFile = ctx.getNodesInFile(site.file)));
    const disp = enclosingFn(nodesInFile, site.line);
    if (!disp) continue;
    for (const target of listeners.values()) {
      if (target.id === disp.id) continue;
      const pair = `${disp.id}>${target.id}`;
      if (seen.has(pair)) continue;
      seen.add(pair);
      edges.push({
        edge: {
          source: disp.id,
          target: target.id,
          kind: 'calls',
          line: site.line,
          provenance: 'heuristic',
          metadata: { synthesizedBy: 'laravel-event', via: key, registeredAt: `${site.file}:${site.line}` },
        },
        file: site.file,
        offset: site.offset,
      });
      added++;
    }
    addedIn.set(site.file, added);
  }
  return edges;
}

/**
 * Synthesize dispatcher→callback edges (field observers + EventEmitters +
 * React re-render + JSX children + Vue templates + SvelteKit load + RN event
 * channel + Fabric native-impl + MyBatis Java↔XML + Gin middleware chain +
 * Redux-thunk dispatch chain + object-literal registry dispatch + RTK Query
 * generated-hook → endpoint + Pinia useStore().action() + Vuex string dispatch +
 * Celery task .delay()/.apply_async() → task body + Spring publishEvent → @EventListener +
 * MediatR Send/Publish → IRequestHandler/INotificationHandler +
 * Sidekiq Worker.perform_async → #perform + Laravel event(new X) → listener handle).
 * Returns the count added. Never throws into indexing — callers wrap in try/catch.
 */

/**
 * Number of progress steps synthesizeCallbackEdges reports: one per `__mark()`
 * call (every synthesis pass, plus the dedupe-merge and edge-insert steps).
 * Cosmetic only — drift just makes the progress bar end early or jump — and a
 * test pins it to the actual step count (registry passes + the fixed
 * pre/post marks) so adding a pass without bumping this fails loudly instead
 * of silently skewing the bar.
 */
/** `has(...)` shape passed to pass gates — true when the project contains any of the languages. */
type HasLang = (...ls: string[]) => boolean;

/**
 * One independent synthesis pass. Every pass scans the COMMITTED graph (plus
 * source via ctx) and returns an edge list; nothing it produces is persisted
 * until the ordered merge in synthesizeCallbackEdges — which is what makes
 * execution order free and the passes safe to fan out across the resolver
 * pool's read-only workers. `gate` short-circuits a pass whose language never
 * appears in the project (its result is provably empty — see #1212).
 */
export interface SynthPassDef {
  name: string;
  gate: (has: HasLang) => boolean;
  run: (
    queries: QueryBuilder,
    ctx: ResolutionContext,
    yieldToLoop: MaybeYield,
    subProgress?: (fraction: number) => void,
    goCapture?: GoFuncFieldCapture
  ) => Promise<Edge[]>;
}

const ALWAYS = (): boolean => true;

/** Conservative input gates for SYNTH_PASSES; keep these in sync when adding a pass. */
export function hasSynthesisPattern(filePath: string, source: string): boolean {
  // As the passes read it: a run no name is as long as holds no pattern.
  const content = withoutLongRuns(source);
  // These passes consume declarations/layouts as well as dispatch sites. A
  // header or markup edit can change a channel whose endpoints live elsewhere.
  if (/\.(?:vue|svelte|dfm|fmx|nix|xml)$/.test(filePath)) return true;
  // A Next proxy and the routes its matcher covers are joined by path and config, not by any line of code.
  if (NEXT_PROXY_FILE.test(filePath) || nextRouteForFile(filePath) !== null) return true;
  if (/\.(?:c|h|cc|cpp|cxx|hpp|hh|hxx|cppm|ipp|inl|tcc|def|inc|tbl)$/i.test(filePath) &&
    /\b(?:struct|union|typedef|virtual|override)\b|#\s*(?:include|define|if)|=|->|\[|</.test(content)) return true;
  if (/\b(?:class|interface|protocol|trait|impl|extends|implements|expect|actual)\b/.test(content)) return true;
  // Every Go file: besides the declarations the interface passes read, a call
  // through a func field, or a function put in one, can sit in any of them.
  if (/\.go$/.test(filePath)) return true;
  if (hasCrossTierPattern(content) || hasTestRequestPattern(filePath, content) || hasTauriPattern(filePath, content)) return true;
  if (/\b(?:render|build|setState|defineStore|createStore|createApi|Store|href|sendEvent|sendEventWithName)\b|<\/|\/>/.test(content)) return true;
  // A wrapper renders the component it wraps (jsxEdges), in a file with no markup of its own too.
  if (WRAPPER_CALL_RE.test(content)) return true;
  if (hasConstAliasShape(filePath, content)) return true;
  if (/\.(?:forEach|append|add|push|insert|fire|dispatchEvent|addListener|Use|GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD|Any|Handle)\s*\(/.test(content)) return true;
  if (/[\w$]\s*\[\s*[A-Za-z_$]/.test(content) || /\b(?:dispatch|commit)\s*\(/.test(content)) return true;
  const patterns = [THUNK_DECL_RE, CELERY_TASK_DECORATOR_RE, CELERY_DISPATCH_RE,
    SPRING_LISTENER_ANNO_RE, SPRING_APP_LISTENER_RE, SPRING_PUBLISH_RE,
    MEDIATR_HANDLER_BASE_RE, MEDIATR_DISPATCH_RE, SIDEKIQ_WORKER_RE, SIDEKIQ_DISPATCH_RE,
    ERLANG_CALLBACK_DECL_RE, ERLANG_DISPATCH_RE, LARAVEL_DISPATCH_RE, ARKUI_EMITTER_CALL_RE,
    ARKUI_ROUTER_RE];
  for (const re of patterns) {
    re.lastIndex = 0;
    const matches = re.test(content);
    re.lastIndex = 0;
    if (matches) return true;
  }
  // Field-backed observers use method-name gates rather than fixed call names.
  return (content.match(/[A-Za-z_$][\w$]*/g) ?? []).some(isFieldChannelName);
}

/** A source contributes itself and the modules its lazy values and tags read. */
export function createSynthesisInputEvaluator(context: ResolutionContext, capture: boolean) {
  const { context: view, reads } = createJsxSynthesisReads(context, capture, SYNTHESIS_MEMBERSHIP);
  const tagModules = new Map<string, Set<string>>();
  return (file: string, source: string): SynthesisInputFile => {
    if (!hasSynthesisPattern(file, source)) return { members: [], reads: [] };
    const members = reads.inPartition(file, () => {
      reads.read('source', file);
      const inputs = [file];
      if (/\bimport\s*\(/.test(source)) {
        for (const module of lazyValueModules(file, view)) inputs.push(module);
      }
      if (JSX_INPUT_FILE.test(file) && (source.includes('</') || source.includes('/>'))) {
        for (const module of importedTagModules(view, file, source, tagModules, reads)) inputs.push(module);
      }
      for (const input of inputs) reads.read(SYNTHESIS_MEMBER, input);
      return inputs;
    });
    return { members, reads: reads.reads(file) };
  };
}

/**
 * The independent passes, in MERGE ORDER — the first-seen dedup in
 * synthesizeCallbackEdges follows this array, so reordering entries changes
 * which duplicate edge wins. The two Go pre-passes (cross-file method
 * `contains`, implicit `implements`) are NOT here: they persist before these
 * run because interfaceOverrideEdges reads their edges from the DB.
 */
export const SYNTH_PASSES: SynthPassDef[] = [
  { name: FIELD_CHANNEL_PASS, gate: ALWAYS, run: (q, c, y) => fieldChannelEdges(q, c, y) },
  { name: 'closureCollEdges', gate: ALWAYS, run: (q, c, y) => closureCollectionEdges(q, c, y) },
  // Cross-tier channels — a client's `fetch('/api/x')` onto its own route,
  // a queue job onto its consumer, a bus / socket event onto its handler.
  // Before the in-process emitter pass: the same (source, target) pair
  // keeps the more specific edge — the one that says which tier it crosses.
  { name: TIER_PASS, gate: (has) => has(...JS_FAMILY), run: (_q, c, y) => crossTierEdges(c, y) },
  // A Tauri frontend's `invoke('x')` onto the Rust command, and events across that seam.
  { name: 'tauriEdges', gate: (has) => has('rust') && has('vue', 'svelte', ...JS_FAMILY), run: (q, c, y) => tauriEdges(q, c, y) },
  // A Spring / Laravel test's request (`mockMvc.perform(post("/x"))`,
  // `$this->postJson('api/x')`) onto the route it reaches, so the handler
  // counts as tested.
  { name: 'testRequestEdges', gate: (has) => has('java', 'kotlin', 'php'), run: (_q, c, y) => testRequestEdges(c, y) },
  { name: EMITTER_PASS, gate: ALWAYS, run: (q, c, y) => eventEmitterEdges(q, c, y) },
  { name: REACT_RENDER_PASS, gate: ALWAYS, run: (q, c, y) => reactRenderEdges(q, c, y, MAX_CALLBACKS_PER_CHANNEL) },
  { name: JSX_SYNTHESIS_PASS, gate: (has) => has(...JS_FAMILY), run: (_q, c, y) => reactJsxChildEdges(c, y) },
  { name: 'vueEdges', gate: (has) => has('vue'), run: (_q, c, y) => vueTemplateEdges(c, y) },
  { name: 'svelteKitEdges', gate: (has) => has('svelte'), run: (_q, c, y) => svelteKitLoadEdges(c, y) },
  { name: 'pascalEdges', gate: ALWAYS, run: (q, c, y) => pascalFormEdges(q, c, y) },
  { name: 'flutterEdges', gate: (has) => has('dart'), run: (q, c, y) => flutterBuildEdges(q, c, y) },
  { name: 'arkuiStateEdges', gate: (has) => has('arkts'), run: (q, c, y) => arkuiStateBuildEdges(q, c, y) },
  { name: 'arkuiEmitter', gate: (has) => has('arkts'), run: (_q, c, y) => arkuiEmitterEdges(c, y) },
  { name: 'arkuiRoutes', gate: (has) => has('arkts'), run: (_q, c, y) => arkuiRouterEdges(c, y) },
  { name: 'cppEdges', gate: (has) => has('cpp'), run: (q, c, y) => cppOverrideEdges(q, c, y) },
  { name: IFACE_OVERRIDE_PASS, gate: interfaceOverrideGate, run: (q, c, y) => interfaceOverrideEdges(q, c, y) },
  { name: 'kotlinExpectActual', gate: (has) => has('kotlin'), run: (q, _c, y) => kotlinExpectActualEdges(q, y) },
  { name: 'goGrpcEdges', gate: (has) => has('go'), run: (q, c, y) => goGrpcStubImplEdges(q, c, y) },
  { name: 'rnEventEdgesList', gate: (has) => has(...JS_FAMILY), run: (_q, c, y) => rnEventEdges(c, y) },
  { name: 'fabricNativeEdges', gate: ALWAYS, run: (_q, c, y) => fabricNativeImplEdges(c, y) },
  // Expo module nodes (`expo-module:` ids) are emitted only from .swift/.kt
  // files, and a pair needs BOTH platforms — so without both languages the
  // pass's only collection loop is provably empty (it was streaming every
  // method row on pure-Java repos to find nothing).
  { name: 'expoXPlatEdges', gate: (has) => has('swift') && has('kotlin'), run: (q, _c, y) => expoCrossPlatformEdges(q, y) },
  // An RN cross-platform edge requires a JS-language caller on the native
  // method (`isBridge`) — no JS-family files means no JS-language nodes, so
  // the result is provably empty.
  { name: 'rnXPlatEdges', gate: (has) => has(...JS_FAMILY), run: (q, _c, y) => rnCrossPlatformEdges(q, y) },
  {
    name: 'mybatisEdges',
    gate: (has) => has('java', 'kotlin') && has('xml'),
    run: (q, _c, y) => mybatisJavaXmlEdges(q, y),
  },
  { name: 'ginEdges', gate: (has) => has('go'), run: (q, c, y) => ginMiddlewareChainEdges(q, c, y) },
  { name: 'thunkEdges', gate: (has) => has(...JS_FAMILY), run: (q, c, y) => reduxThunkEdges(q, c, y) },
  // `export const extname = isWin ? win32.extname : posix.extname` onto each function it can hold.
  { name: CONST_ALIAS_PASS, gate: (has) => has(...JS_FAMILY), run: (q, c, y) => constAliasEdges(q, c, y) },
  { name: OBJECT_REGISTRY_PASS, gate: ALWAYS, run: (_q, c, y) => objectRegistryEdges(c, y) },
  { name: 'rtkEdges', gate: (has) => has(...JS_FAMILY), run: (q, c, y) => rtkQueryEdges(q, c, y) },
  { name: 'piniaEdges', gate: (has) => has('vue', ...JS_FAMILY), run: (_q, c, y) => piniaStoreEdges(c, y) },
  { name: VUEX_DISPATCH_PASS, gate: (has) => has('vue', ...JS_FAMILY), run: (_q, c, y) => vuexDispatchEdges(c, y) },
  { name: 'celeryEdges', gate: (has) => has('python'), run: (q, c, y) => celeryDispatchEdges(q, c, y) },
  { name: 'springEdges', gate: (has) => has('java'), run: (_q, c, y) => springEventEdges(c, y) },
  { name: 'mediatrEdges', gate: (has) => has('csharp'), run: (_q, c, y) => mediatrDispatchEdges(c, y) },
  { name: 'sidekiqEdges', gate: (has) => has('ruby'), run: (_q, c, y) => sidekiqDispatchEdges(c, y) },
  {
    name: 'erlangBehaviourEdges',
    gate: (has) => has('erlang'),
    run: (q, c, y) => erlangBehaviourDispatchEdges(q, c, y),
  },
  { name: 'laravelEdges', gate: (has) => has('php'), run: (_q, c, y) => laravelEventEdges(c, y) },
  {
    name: C_FN_PTR_PASS,
    gate: (has) => has('c', 'cpp'),
    run: (q, c, y, sub) => cFnPointerDispatchEdges(q, c, y, sub),
  },
  // `Txn::Put(…)` in `template <typename Txn> class Mixin` onto each class the project writes as `Txn`.
  // After the other C++ passes: a pair one of them bridges keeps its edge.
  { name: 'cppTemplateEdges', gate: (has) => has('cpp'), run: (q, c, y) => cppTemplateArgumentEdges(q, c, y) },
  { name: 'goframeEdges', gate: (has) => has('go'), run: (q, c, y) => goframeRouteEdges(q, c, y) },
  // `d.refreshf(ctx)` onto the functions put in that func field (`RefreshF: d.refresh`).
  // After the Go framework passes: a pair one of them bridges keeps its more specific edge.
  { name: GO_FUNC_FIELD_PASS, gate: (has) => has('go'), run: (q, c, y, _sub, capture) => goFuncFieldEdges(q, c, y, MAX_CALLBACKS_PER_CHANNEL, capture) },
  // `router.push(await helper())` — the helper's return literals are the screens.
  { name: 'expoRouterReturnEdges', gate: (has) => has(...JS_FAMILY), run: (_q, c, y) => expoRouterReturnEdges(c, y) },
  // `<Link href="/x">` / an internal `<a href>` — markup, not a call; the component navigates.
  { name: 'nextLinkEdges', gate: (has) => has(...JS_FAMILY), run: (_q, c, y) => nextLinkEdges(c, y) },
  // `proxy.ts` / `middleware.ts` — every route its `config.matcher` accepts runs it first.
  { name: 'nextProxyEdges', gate: (has) => has(...JS_FAMILY), run: (_q, c, y) => nextProxyEdges(c, y) },
  { name: REACT_ROUTER_LINK_PASS, gate: (has) => has(...JS_FAMILY), run: (_q, c, y) => reactRouterLinkEdges(c, y) },
  { name: 'tanstackLinkEdges', gate: (has) => has(...JS_FAMILY), run: (_q, c, y) => tanstackLinkEdges(c, y) },
  { name: 'vueRouterLinkEdges', gate: (has) => has('vue', ...JS_FAMILY), run: (_q, c, y) => vueRouterLinkEdges(c, y) },
  // An Angular template: the child components it renders and its `routerLink`s.
  { name: 'angularTemplateEdges', gate: (has) => has('typescript'), run: (_q, c, y) => angularTemplateEdges(c, y) },
  { name: 'svelteKitPageEdges', gate: (has) => has('svelte'), run: (_q, c, y) => svelteKitPageComponentEdges(c, y) },
  { name: 'svelteKitLinkEdges', gate: (has) => has('svelte'), run: (_q, c, y) => svelteKitLinkEdges(c, y) },
  { name: 'nixOptionEdges', gate: (has) => has('nix'), run: (q, _c, y) => nixOptionPathEdges(q, y) },
];

/**
 * Rough relative cost of the passes that run longest on large repos. Only
 * the pooled dispatch ORDER reads it — heaviest first, so the longest passes
 * start before the short ones fill the workers; unlisted passes keep registry
 * order after these. A wrong hint costs wall time, never edges.
 */
const SYNTH_PASS_COST_HINT: Readonly<Record<string, number>> = {
  cFnPtrEdges: 100, registryEdges: 60, tierEdges: 55, goFuncFieldEdges: 30, jsxEdges: 25, rnEventEdgesList: 24,
  ifaceEdges: 18, flutterEdges: 16, cppEdges: 15, emitterEdges: 12, fieldEdges: 11,
  mybatisEdges: 10, vuexEdges: 8, closureCollEdges: 6, piniaEdges: 5, renderEdges: 4,
};
function synthPassCostHint(name: string): number {
  return SYNTH_PASS_COST_HINT[name] ?? 0;
}

/** Fixed non-registry steps: goMethodContains, goImplements, dedupe-merge, insertMergedEdges. */
const FIXED_SYNTH_STEPS = 4;
export const SYNTH_PROGRESS_STEPS = SYNTH_PASSES.length + FIXED_SYNTH_STEPS;

/** The ids of every node a Jest or Vitest manual mock (`__mocks__/`) declares. */
function manualMockNodeIds(ctx: ResolutionContext): Set<string> {
  const ids = new Set<string>();
  for (const file of ctx.getAllFiles()) {
    if (!isManualMockPath(file)) continue;
    for (const n of ctx.getNodesInFile(file)) ids.add(n.id);
  }
  return ids;
}

/** Apply the manual-mock rule to the first proposal for a pair. */
export function admitSynthesisProposal(
  proposal: Edge,
  isMockTarget: (id: string) => boolean,
  ctx: Pick<ResolutionContext, 'getNodeById'>,
): Edge | undefined {
  if (!isMockTarget(proposal.target)) return proposal;
  const source = ctx.getNodeById?.(proposal.source);
  return !source || isTestPath(source.filePath) ? proposal : undefined;
}

export async function synthesizeCallbackEdges(
  queries: QueryBuilder,
  ctx: ResolutionContext,
  onProgress?: (done: number, total: number) => void,
  // A live resolver pool to fan the independent passes across (structural type
  // so this file never imports the pool — resolver-worker imports THIS file).
  // Null/omitted → the sequential path, byte-identical to the pool path.
  pool?: {
    runSynthPass(name: string, options?: { capture: boolean; goProof: boolean }): Promise<SynthPassRun & { ms: number }>;
    readonly size?: number;
  } | null,
  // WAL-valve writer backstop (WalCheckpointValve.backpressure), called at
  // pool-idle points in the edge-insert loops below — the passes themselves
  // only read; every write in this function happens with the pool idle.
  backpressure?: () => Promise<void> | null,
  // Main-thread work to run while the pool computes the passes (the main
  // thread otherwise only waits there) — e.g. building a deferred index.
  whilePoolBusy?: () => void,
  goSynthesis?: GoFuncFieldSynthesis
): Promise<number> {
  countSyncWork('wholeGraphSynthesisCalls');
  // Each sub-pass below is a whole-graph scan, and there are ~30 of them, all
  // running synchronously on the indexer's main thread. Their AGGREGATE can run
  // for well over a minute on a large repo — long enough for the #850 liveness
  // watchdog to SIGKILL the process mid-index (#1091), since its heartbeat lives
  // on this same thread. Yield between passes so the heartbeat can fire; a pass
  // that itself hangs (a real wedge) never reaches the next yield, so the
  // watchdog still catches that. See ./cooperative-yield.
  const yieldToLoop = createYielder();

  // Synthesis runs AFTER the resolution progress bar reaches 100%, so without
  // its own progress the UI freezes at "Resolving refs 100%" for the whole
  // tail — long enough on big repos that users conclude the index hung and
  // kill it. Report each completed pass; the caller surfaces it as its own
  // progress phase. Emit 0/total up front so the phase flips immediately.
  // Emissions are throttled to whole-percent movement (each consumes a UI
  // message); values may be fractional steps from within-pass reporting.
  let passesDone = 0;
  let lastPct = -1;
  const emit = (value: number): void => {
    if (!onProgress) return;
    const v = Math.min(value, SYNTH_PROGRESS_STEPS);
    const pct = Math.floor((v / SYNTH_PROGRESS_STEPS) * 100);
    if (pct === lastPct) return;
    lastPct = pct;
    onProgress(v, SYNTH_PROGRESS_STEPS);
  };
  // A single long pass otherwise parks the bar between steps; a pass that
  // takes this callback reports a 0..1 fraction of its own work, surfaced
  // here as fractional progress within its step.
  const subProgress = (fraction: number): void =>
    emit(passesDone + Math.max(0, Math.min(fraction, 1)));
  emit(0);

  // Per-pass wall-clock timing to stderr, opt-in via CODEGRAPH_SYNTH_TIMINGS
  // (=1: passes over 250ms; =all: every pass). This is the diagnostic that
  // located both the #1091/#1122 watchdog stalls and the #1212 OOM — keep it.
  const markT = { t: Date.now() };
  const __mark = (label: string): void => {
    const now = Date.now();
    const dt = now - markT.t;
    markT.t = now;
    if (process.env.CODEGRAPH_SYNTH_TIMINGS && (dt > 250 || process.env.CODEGRAPH_SYNTH_TIMINGS === 'all')) {
      console.error(`[synth-timing] ${label}: ${dt}ms`);
    }
    passesDone++;
    emit(passesDone);
  };

  // Language gating: one indexed DISTINCT over the files table lets a pass
  // whose own filters reference a specific language/extension be skipped
  // outright when the project has no such files — its result is provably
  // empty, so skipping is behavior-identical and the cost drops to zero
  // (the Kotlin pass was the OOM culprit on the pure-C Linux kernel, #1212).
  // Passes without an explicit language filter always run.
  const langs = queries.getDistinctFileLanguages();
  const has = (...ls: string[]): boolean => ls.some((l) => langs.has(l));
  const NONE: Edge[] = [];

  // Cross-file Go method→type `contains` edges must be synthesized AND persisted
  // FIRST: a method declared in a different file from its receiver type is
  // otherwise orphaned from the struct, and goImplementsEdges (next) derives a
  // struct's method set from its `contains` edges — so without this it would
  // under-count the interfaces a cross-file struct satisfies. (#583)
  // Writer-side WAL backstop for the insert loops here (see the param doc):
  // one fstat when under the valve's hard cap, a parked full backfill past it.
  const foldIfOver = async (): Promise<void> => {
    const bp = backpressure?.();
    if (bp) await bp;
  };

  const completeEdgeSpan = goSynthesis?.captureEdgeSpan?.();
  // Each partition's reads and its proposals with the order keyed replay keys them by.
  const goOwnership: OwnershipPartition[] | undefined = goSynthesis?.sealProposals ? [] : undefined;
  const goMethodContains = has('go') ? await goCrossFileMethodContainsEdges(queries, yieldToLoop,
    goOwnership && (partition => goOwnership.push(partition))) : NONE;
  for (let i = 0; i < goMethodContains.length; i += 2000) {
    queries.insertEdges(goMethodContains.slice(i, i + 2000));
    await yieldToLoop();
    await foldIfOver();
  }
  await yieldToLoop(); __mark('goMethodContains');

  // Go implicit `implements` edges must be synthesized AND persisted next: the
  // interface-dispatch bridge below reads `implements` edges from the DB, and
  // Go has none statically. (Other languages already have static implements
  // edges from extraction, so they don't need this pre-pass.)
  const goImplementsPartitions: GoImplementsPartition[] | undefined = goSynthesis?.sealProposals ? [] : undefined;
  const goImpl = has('go') ? await goImplementsEdges(queries, ctx, yieldToLoop,
    goImplementsPartitions && (partition => goImplementsPartitions.push(partition))) : NONE;
  if (!has('go')) goImplementsPartitions?.push(goImplementsReady());
  for (let i = 0; i < goImpl.length; i += 2000) {
    queries.insertEdges(goImpl.slice(i, i + 2000));
    await yieldToLoop();
    await foldIfOver();
  }
  await yieldToLoop(); __mark('goImplements');

  // Run the independent passes (see SYNTH_PASSES). Their results are merged in
  // REGISTRY ORDER below regardless of execution order, and none of their edges
  // persist until that merge — so every pass sees the same committed
  // post-resolution DB state whether it runs sequentially here or on a resolver
  // pool worker. With a live pool (already booted on ≥150k-ref repos), passes
  // fan out across its read-only workers and the per-pass wall-clock comes from
  // the worker; a pass that fails on a worker falls back to running on the main
  // thread, so a worker crash isolates to a retry instead of failing synthesis.
  const passEdges: Edge[][] = new Array<Edge[]>(SYNTH_PASSES.length).fill(NONE);
  const markPass = (label: string, dt: number): void => {
    if (process.env.CODEGRAPH_SYNTH_TIMINGS && (dt > 250 || process.env.CODEGRAPH_SYNTH_TIMINGS === 'all')) {
      console.error(`[synth-timing] ${label}: ${dt}ms`);
    }
    passesDone++;
    emit(passesDone);
  };
  let goFuncFieldProof: GoFuncFieldProof | undefined;
  // A base build that seals synthesis captures every pass's reads and proposals
  // through its evaluator (synthesis-pass-evaluators.ts), gated-out passes included.
  const capture = goSynthesis?.sealProposals !== undefined;
  const evaluators = synthPassEvaluators();
  const gates = SYNTH_PASSES.map(pass => recordSynthPassGate(pass, langs));
  const passCaptures: (SynthPassCapture | undefined)[] = new Array<SynthPassCapture | undefined>(SYNTH_PASSES.length);
  const environment: SynthPassEnvironment = {
    queries, ctx, onYield: yieldToLoop, capture, goProof: goSynthesis?.sealProposals !== undefined, progress: subProgress,
  };
  const settlePass = (i: number, run: SynthPassRun): void => {
    passEdges[i] = run.edges;
    if (run.capture) {
      passCaptures[i] = { pass: evaluators[i]!.pass, version: evaluators[i]!.version, gate: gates[i]!.asked, ...run.capture };
    }
    if (run.proof) goFuncFieldProof = run.proof;
  };
  let allPassesCompleted = true;
  const runPassOnMain = async (i: number): Promise<void> => {
    const pass = SYNTH_PASSES[i]!;
    const t0 = Date.now();
    settlePass(i, await runSynthPassEvaluator(evaluators[i]!, environment, true));
    await yieldToLoop();
    markPass(pass.name, Date.now() - t0);
  };

  const gatedIn: number[] = [];
  for (let i = 0; i < SYNTH_PASSES.length; i++) {
    if (gates[i]!.open) {
      gatedIn.push(i);
      continue;
    }
    if (capture) settlePass(i, await runSynthPassEvaluator(evaluators[i]!, environment, false));
    markPass(SYNTH_PASSES[i]!.name, 0);
  }

  // Above this node count, a pass that OOM-killed its worker must NOT be
  // retried on the main thread — the retry would OOM the whole process and
  // take the index with it (the #1212 failure class). Below it, a worker
  // failure is more likely a transient crash than a memory ceiling, and the
  // main-thread retry keeps coverage. Skipping loses only that pass's
  // synthesized edges; the index still completes.
  const MAIN_RETRY_MAX_NODES = 1_500_000;
  const graphNodes = queries.getNodeAndEdgeCount().nodes;

  // Files whose text could feed a pass (inputs that produce NO edges included,
  // e.g. an over-cap channel: deleting one may make the full pass viable). It
  // depends only on the files, so with a pool the main thread reads them while
  // the workers run the passes instead of after. A module a file's own lazy
  // value loads feeds the JSX that names the value, even with no markup of its
  // own: a page given its default export, or a barrel rewired, redraws it. So
  // does every file a tag imported from the project is read through.
  const admission = goSynthesis?.sealProposals ? createSynthesisAdmissionCapture(ctx) : undefined;
  const inputMembershipReads: DerivedRead[] | undefined = goSynthesis?.sealProposals ? [SYNTHESIS_MEMBERSHIP] : undefined;
  const evaluateSynthesisInput = createSynthesisInputEvaluator(ctx, inputMembershipReads !== undefined);
  const collectInputs = async (): Promise<string[]> => {
    const found = new Set<string>();
    for (const file of ctx.getAllFiles()) {
      const content = ctx.readFile(file);
      // A file over the source size limit reads as null by design, and every pass
      // reads it as no content: admit it as an empty file, not as an unread one.
      admission?.observeFile(file, content ?? (isStoredOverSourceLimit(queries.getFileByPath(file)) ? '' : null));
      if (content !== null) {
        const input = evaluateSynthesisInput(file, content);
        for (const member of input.members) found.add(member);
        for (const read of input.reads) inputMembershipReads?.push(read);
      }
      await yieldToLoop();
    }
    return [...found];
  };
  let inputs: string[] | null = null;

  if (pool && gatedIn.length > 1) {
    const runPooled = async (i: number): Promise<void> => {
      const pass = SYNTH_PASSES[i]!;
      try {
        // A worker evaluates the pass as the main thread would, and returns its
        // captured reads, proposals and Go proof with its edges.
        const out = await pool.runSynthPass(pass.name, { capture, goProof: environment.goProof === true });
        if (capture && !out.capture) throw new Error(`resolver-worker: synth pass '${pass.name}' returned no capture`);
        settlePass(i, out);
        markPass(pass.name, out.ms);
      } catch (err) {
        if (graphNodes > MAIN_RETRY_MAX_NODES) {
          // A shared base build seals the proposal receipt from every pass. A
          // skipped pass would publish the base without it, and every sync would
          // rebuild its overlay, so the build fails instead (B1Lead, tax8 item C).
          if (goSynthesis?.sealProposals) throw err;
          // Worker died at a scale where the main-thread retry is a process
          // OOM risk: skip the pass, keep the index alive, and say so.
          allPassesCompleted = false;
          console.error(
            `[synthesis] pass '${pass.name}' failed on a worker at ${graphNodes} nodes — skipped (edges from this pass are absent): ${err instanceof Error ? err.message : String(err)}`
          );
          markPass(`${pass.name} (skipped at scale)`, 0);
          return;
        }
        // Worker-side failure (crash, OOM, unknown pass after a version
        // mismatch): retry this one pass on the main thread.
        await runPassOnMain(i);
      }
    };
    // One pass per worker at a time, heaviest first. Handing every pass out
    // at once split them by count, and a worker interleaves what it holds, so
    // a heavy pass finished only with its worker's whole share: on vscode the
    // 6s registry pass ended ~16s in. Pulling keeps workers busy until the
    // queue drains. Edges merge by registry index below, so order is free.
    const lanes = Math.min(pool.size ?? gatedIn.length, gatedIn.length);
    const queue = [...gatedIn].sort(
      (a, b) => synthPassCostHint(SYNTH_PASSES[b]!.name) - synthPassCostHint(SYNTH_PASSES[a]!.name) || a - b
    );
    const lane = async (): Promise<void> => {
      for (let i = queue.shift(); i !== undefined; i = queue.shift()) await runPooled(i);
    };
    const fanOut = Promise.all(Array.from({ length: lanes }, lane));
    // Observed now, awaited below: a rejection while the scan runs must not
    // surface as an unhandled one.
    fanOut.catch(() => undefined);
    whilePoolBusy?.();
    inputs = await collectInputs();
    await fanOut;
  } else {
    for (const i of gatedIn) {
      await runPassOnMain(i);
    }
  }
  // The passes are done. In a long-lived process (the MCP server, `watch`),
  // the two line caches would otherwise keep the last file read until the next
  // synthesis; a pool worker's go with the worker.
  releaseLineCaches();

  // A Jest or Vitest manual mock answers only for test code (#2455): whatever
  // pass paired them, production code never links into a `__mocks__/` file.
  const mockNodes = manualMockNodeIds(ctx);
  const isMockTarget = (id: string): boolean => mockNodes.has(id);
  const merged: Edge[] = [];
  const seen = new Set<string>();
  for (const e of passEdges.flat()) {
    const key = synthesisProposalKey(e.source, e.target);
    if (seen.has(key)) continue;
    seen.add(key);
    const admitted = admitSynthesisProposal(e, isMockTarget, ctx);
    if (admitted) merged.push(admitted);
  }
  __mark('dedupe-merge');
  // Chunked insert with yields: on the Linux kernel the merged synthesized
  // edge set is ~275k rows, and one transaction for all of them was a 20s
  // unyielded main-thread span (#1212 follow-up) — the last one in the tail.
  for (let i = 0; i < merged.length; i += 2000) {
    queries.insertEdges(merged.slice(i, i + 2000));
    await yieldToLoop();
    await foldIfOver();
  }
  queries.replaceSynthesisInputs(inputs ?? await collectInputs());
  if (allPassesCompleted) completeEdgeSpan?.();
  // passEdges still holds every proposal in registry order. A skipped worker
  // failure cannot certify that its slot would have been empty.
  if (goSynthesis?.sealProposals && allPassesCompleted) {
    await goSynthesis.sealProposals({
      passes: passCaptures.map((passCapture, i) => {
        if (!passCapture) throw new Error(`synthesis capture: pass '${SYNTH_PASSES[i]!.name}' left no capture`);
        return passCapture;
      }),
      goMethodContains,
      goImplements: goImpl,
      goFuncFieldProof,
      goOwnership,
      goImplementsPartitions,
      admissionReads: admission?.reads(),
      inputMembershipReads,
    }, async () => {
      await yieldToLoop();
      await foldIfOver();
    });
  }
  __mark('insertMergedEdges');
  return merged.length + goImpl.length + goMethodContains.length;
}
