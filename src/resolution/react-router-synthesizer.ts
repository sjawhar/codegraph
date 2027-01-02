/**
 * React Router — navigation written as markup.
 *
 *   <Link to="/placeorder">Continue</Link>
 *   <NavLink to="/profile">Profile</NavLink>
 *   <Navigate to="/login" replace />
 *   <LinkContainer to="/payment">…</LinkContainer>   // react-router-bootstrap
 *   <Link to={{ pathname: '/shipping' }}>…</Link>    // v5's object form
 *   <Redirect to="/login" />                          // v5
 *   <HeaderLink to="/features">                        // HeaderLink = styled(Link)
 *
 * A JSX attribute is not a call, so the extractor records no reference for it
 * and the resolver in `frameworks/react-router.ts` — which binds
 * `history.push` and `navigate` — never sees it. This pass reads every `to`
 * attribute out of the source, attributes it to the component (the innermost
 * function) it is written in, matches it against the React Router route
 * table, and synthesizes one `navigates` edge from the component to the
 * route. That is the edge the Screens view walks back from, so a screen's
 * links are its transitions exactly as its pushes are.
 *
 * Edges are `provenance:'heuristic'`, `synthesizedBy:'react-router-link'`,
 * with the path as written and `registeredAt` = the JSX site. A computed
 * target (`to={next}`) is nothing; a path no route serves is nothing; a
 * relative `to` is nothing, because it is resolved against a nesting this
 * scan does not read. Nothing here runs on a project with no React Router
 * routes.
 *
 * This is `next-router-synthesizer.ts`'s twin — the same shape over the other
 * attribute (`to`, not `href`) and the other table.
 */

import * as path from 'node:path';
import type { DerivedPartitionUpdate } from '../shared/replay-derived-dependencies';
import { INPUT_OPERATION_POSTING_KIND } from '../shared/resolution-dependencies';
import type { SynthesisProposal } from '../shared/synthesis-proposals';
import { inputOperationKey } from '../shared/witnesses';
import type { Edge, Language, Node } from '../types';
import type { ResolutionContext } from './types';
import type { MaybeYield } from './cooperative-yield';
import { stripCommentsForRegex } from './strip-comments';
import { escapeRegExp } from '../utils';
import { isTestPath } from '../search/query-utils';
import { matchRoute, parseHrefExpression, toHref, type HrefLiteral } from './frameworks/expo-router';
import { matchBracket } from './frameworks/object-literal';
import { destinationsForHref } from './frameworks/nextjs';
import { reactRouterResolver, reactRouterRoot, reactRouterTable } from './frameworks/react-router';
import { configHrefExpression } from './frameworks/react';
import { enclosingFn, firstIndexOfEach, makeLineAt } from './synth-utils';
import { resolveImportPath } from './import-resolver';
import { loadProjectAliases, type AliasConfigReader, type AliasMap } from './path-aliases';
import { SynthesisReads } from './synthesis-reads';

export const REACT_ROUTER_LINK_PASS = 'reactRouterLinkEdges';
export const REACT_ROUTER_LINK_BOUNDARY = 'callback-react-router-link';
export const REACT_ROUTER_ROUTE_FILE = 'route-member-file';
export const REACT_ROUTER_ROUTE_ROOT = 'route-member-root';
export const REACT_ROUTER_ROUTE_EXACT = 'route-member-exact';
export const REACT_ROUTER_ROUTE_DYNAMIC = 'route-member-dynamic';
export const REACT_ROUTER_ROUTE_ANSWER = 'route-answer';
export const REACT_ROUTER_WRAPPER = 'wrapper-answer';
export const REACT_ROUTER_WRAPPER_READ = 'wrapper-read';
export const REACT_ROUTER_LINK_PAIR = 'proposal-pair';
export const REACT_ROUTER_LINK_CANDIDATE = 'link-candidate';
export const REACT_ROUTER_LINK_FORMAT = '2';

export const reactRouterRouteRead = (kind: string): string => `${kind}-read`;

type CaptureLinkPartition = (partition: DerivedPartitionUpdate & { proposals: readonly SynthesisProposal[] }) => void;

export function reactRouterLinkReceipt(active: boolean): DerivedPartitionUpdate & { proposals: readonly SynthesisProposal[] } {
  const boundary = REACT_ROUTER_LINK_BOUNDARY;
  const pass = REACT_ROUTER_LINK_PASS;
  const partition = '';
  return { boundary, pass, partition, proposals: [], reads: [{
    boundary, pass, partition, lookupKind: 'format',
    lookupKey: REACT_ROUTER_LINK_FORMAT, empty: !active,
  }] };
}

const JSX_FILE = /\.(?:[cm]?[jt]sx?|mdx)$/;

/** The path gate for link and wrapper readers. Route targets use the table's own gate. */
export function isReactRouterLinkFile(file: string): boolean {
  return JSX_FILE.test(file) && !isTestPath(file);
}

export function isReactRouterLinkRoute(node: Node, context: ResolutionContext): boolean {
  return node.kind === 'route' && reactRouterResolver.navigation?.scope(node, context) != null;
}

/** The tags that carry a route as a `to` attribute. */
const LINK_TAGS = ['Link', 'NavLink', 'Navigate', 'Redirect', 'LinkContainer', 'IndexLinkContainer'];

/** `<Tag … to=…>` for any of `tags`, the attribute anywhere in the tag. */
function linkTagPattern(tags: readonly string[]): RegExp {
  // An attribute before `to` may hold an arrow (`onMouseEnter={() => …}`), whose `>` is not the tag's end.
  return new RegExp(`<(${tags.map(escapeRegExp).join('|')})\\b((?:[^>]|=>)*?)\\bto\\s*=\\s*(?:"([^"]*)"|'([^']*)'|(?=\\{))`, 'g');
}

const LINK_TAG = linkTagPattern(LINK_TAGS);

/** A file that imports React Router's own components. */
const ROUTER_IMPORT = /\bfrom\s*['"]react-router(?:-dom)?['"]/;

/** `const HeaderLink = styled(Link)` — a styled wrapper is the link it wraps. */
const STYLED_LINK_CONST = /\b(?:export\s+)?(?:const|let)\s+([A-Z][\w$]*)\s*=\s*styled\s*\(\s*(?:Link|NavLink)\s*\)/g;
const STYLED_LINK_DEFAULT = /\bexport\s+default\s+styled\s*\(\s*(?:Link|NavLink)\s*\)/;

export interface ReactRouterWrapper {
  names: ReadonlySet<string>;
  default: boolean;
}

export const noReactRouterWrapper: ReactRouterWrapper = { names: new Set(), default: false };

export function reactRouterWrapper(context: ResolutionContext, file: string): ReactRouterWrapper {
  if (!isReactRouterLinkFile(file) || (context.fileContains && !context.fileContains(file, 'styled'))) {
    return noReactRouterWrapper;
  }
  const source = context.readFile(file);
  if (!source || !/\bstyled\s*\(\s*(?:Link|NavLink)\s*\)/.test(source) || !ROUTER_IMPORT.test(source)) {
    return noReactRouterWrapper;
  }
  STYLED_LINK_CONST.lastIndex = 0;
  const names = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = STYLED_LINK_CONST.exec(source)) !== null) names.add(m[1]!);
  return { names, default: STYLED_LINK_DEFAULT.test(source) };
}

export const reactRouterWrapperKey = (wrapper: ReactRouterWrapper): string =>
  JSON.stringify([wrapper.default, ...wrapper.names]);

type RouteMembership = { kind: string; key: string };

export const reactRouterExactKey = (root: string, pathname: string): string => JSON.stringify([root, pathname]);

/** A hole in the first href segment can match any dynamic route of that length. */
export function reactRouterDynamicReads(root: string, segments: readonly string[]): string[] {
  const first = segments[0];
  const starts = first === '*' ? [true] : [first ?? '', false];
  return starts.flatMap(start => [segments.length, null].map(length => JSON.stringify([root, length, start])));
}

export function reactRouterTableForNodes(context: ResolutionContext, nodes: Node[]) {
  return reactRouterTable({ ...context, getNodesByKind: () => nodes });
}

/** Include duplicate declarations and optional paths that could win after a withdrawal. */
export function reactRouterRouteMembership(context: ResolutionContext, node: Node): RouteMembership[] {
  if (!isReactRouterLinkRoute(node, context)) return [];
  const root = reactRouterRoot(node.filePath);
  const table = reactRouterTableForNodes(context, [node]).byRoot.get(root)!;
  const keys: RouteMembership[] = [{ kind: REACT_ROUTER_ROUTE_ROOT, key: root }];
  for (const path of table.exact.keys()) {
    keys.push({ kind: REACT_ROUTER_ROUTE_EXACT, key: reactRouterExactKey(root, path) });
  }
  const dynamic = new Set<string>();
  for (const { segs } of table.dynamic) {
    const first = segs[0]!;
    const start = first.startsWith(':') || first.startsWith('[') ? false : first;
    const length = segs.some(seg => seg.startsWith('[...') || (seg.startsWith(':') && seg.endsWith('*'))) ? null : segs.length;
    for (const bucket of [start, true]) {
      dynamic.add(JSON.stringify([root, length, bucket]));
    }
  }
  for (const key of dynamic) keys.push({ kind: REACT_ROUTER_ROUTE_DYNAMIC, key });
  return keys;
}

interface ReactRouterLinkInputs {
  active: boolean;
  wrapper(file: string): ReactRouterWrapper;
  hasRoot(root: string): boolean;
  exact(root: string, path: string): Node | null;
  dynamic(root: string, segments: string[]): Node | null;
}

/** Record the exact lookup and, on a miss, the dynamic candidates the matcher can use. */
export function reactRouterLinkDestination(
  input: Pick<ReactRouterLinkInputs, 'exact' | 'dynamic'>, root: string, segments: string[], reads?: SynthesisReads,
): Node | null {
  const path = '/' + segments.join('/');
  const exact = input.exact(root, path);
  reads?.read(reactRouterRouteRead(REACT_ROUTER_ROUTE_EXACT), reactRouterExactKey(root, path), exact === null);
  if (exact) return exact;
  const dynamic = input.dynamic(root, segments);
  if (reads) {
    for (const key of reactRouterDynamicReads(root, segments)) {
      reads.read(reactRouterRouteRead(REACT_ROUTER_ROUTE_DYNAMIC), key, dynamic === null);
    }
  }
  return dynamic;
}

/** The link tags `file` can write: React Router's own and the wrappers in scope there. */
function linkTagsFor(file: string, source: string, wrapper: ReactRouterLinkInputs['wrapper'], ctx: ResolutionContext): string[] {
  const tags = [...LINK_TAGS, ...wrapper(file).names];
  const language = languageOf(file);
  const imports = ctx.getImportMappings(file, language);
  const prefixes = imports.length > 8 && firstIndexOfEach(source, imports.map(m => `<${m.localName}`));
  for (const m of imports) {
    const tag = `<${m.localName}`;
    if (!(prefixes ? prefixes.has(tag) : source.includes(tag))) continue;
    const target = resolveImportPath(m.source, file, language, ctx);
    if (!target) continue;
    const style = wrapper(target);
    if ((m.isDefault && style.default) || style.names.has(m.exportedName)) tags.push(m.localName);
  }
  return tags;
}

function languageOf(file: string): Language {
  return /\.tsx$/.test(file) ? 'tsx' : /\.[cm]?ts$/.test(file) ? 'typescript' : /\.jsx$/.test(file) ? 'jsx' : 'javascript';
}

/** Links a single component may carry before it is a navigation menu, not a decision. */
const MAX_LINKS_PER_COMPONENT = 24;

/** Record the keyed reads that the coordinator can serve from its own caches. */
function linkReadContext(context: ResolutionContext, reads: SynthesisReads): ResolutionContext {
  const view = reads.context(context);
  if (context.fileContains) view.fileContains = (file, needle) => {
    const answer = context.fileContains!(file, needle);
    reads.read('source', file, !answer);
    return answer;
  };
  if (context.getNodesInFileNamed) view.getNodesInFileNamed = (file, name) => {
    const nodes = context.getNodesInFileNamed!(file, name);
    reads.read('graph-file', file, nodes.length === 0);
    return nodes;
  };
  if (context.getWorkspacePackages) view.getWorkspacePackages = () => {
    const answer = context.getWorkspacePackages!(view.observeDependency);
    reads.read('workspace-set', '', answer === null);
    reads.read(INPUT_OPERATION_POSTING_KIND, inputOperationKey({
      op: 'derived', name: 'workspace-fingerprint', path: '.', profile: 'resolver',
    }), answer === null);
    return answer;
  };
  if (context.isDeclaredPackage) view.isDeclaredPackage = (source, file) => {
    const answer = context.isDeclaredPackage!(source, file, view);
    reads.read('declared-package', '', !answer);
    return answer;
  };

  const root = context.getProjectRoot();
  const configReader: AliasConfigReader = {
    read(file) {
      const key = path.relative(root, file).replace(/\\/g, '/');
      const answer = context.input.readText(key);
      reads.read('source', key, answer === null);
      return answer;
    },
    exists(file, type) {
      const key = path.relative(root, file).replace(/\\/g, '/');
      const kind = context.input.kind(key);
      const answer = type === 'entry' ? kind !== 'absent' : kind === 'file';
      reads.read('path-exists', key, !answer);
      return answer;
    },
  };
  const project = new Map<string, AliasMap | null>();
  const nearest = new Map<string, boolean>();
  function noteNearest(dir: string): boolean {
    if (!dir || dir === '.' || dir === '/') return false;
    return reads.memo(nearest, dir, () => {
      const folder = path.join(root, dir);
      const exists = ['tsconfig.json', 'jsconfig.json'].some(name => configReader.exists(path.join(folder, name), 'entry'));
      return (exists && loadProjectAliases(folder, undefined, configReader) !== null) || noteNearest(path.posix.dirname(dir));
    });
  }
  const getProjectAliases = view.getProjectAliases;
  if (getProjectAliases) view.getProjectAliases = () => {
    reads.memo(project, '', () => loadProjectAliases(root, undefined, configReader));
    return getProjectAliases();
  };
  const getNearestAliases = view.getNearestAliases;
  if (getNearestAliases) view.getNearestAliases = file => {
    noteNearest(path.posix.dirname(file.replace(/\\/g, '/')));
    return getNearestAliases(file);
  };
  return view;
}

/** Resolve one link source with indexed or in-memory route and wrapper lookups. */
export function createReactRouterLinkEvaluator(context: ResolutionContext, input: ReactRouterLinkInputs, capture?: CaptureLinkPartition) {
  const pass = REACT_ROUTER_LINK_PASS;
  const boundary = REACT_ROUTER_LINK_BOUNDARY;
  const reads = capture && new SynthesisReads(boundary, pass);
  const ctx = reads ? linkReadContext(context, reads) : context;
  const wrapper = (file: string): ReactRouterWrapper => {
    const answer = input.wrapper(file);
    reads?.read(REACT_ROUTER_WRAPPER_READ, file, !answer.default && !answer.names.size);
    return answer;
  };
  function rootFor(file: string): string | undefined {
    for (let slash = file.lastIndexOf('/'); ; slash = file.lastIndexOf('/', slash - 1)) {
      const root = file.slice(0, slash + 1);
      const found = input.hasRoot(root);
      reads?.read(reactRouterRouteRead(REACT_ROUTER_ROUTE_ROOT), root, !found);
      if (found) return root;
      if (slash <= 0) return undefined;
    }
  }

  function scan(file: string, edges: Edge[]): void {
    let root: string | null | undefined = capture ? undefined : rootFor(file) ?? null;
    if (root === null) return;
    const source = ctx.readFile(file);
    if (!source || !/\bto\s*=/.test(source)) return;
    reads?.read(REACT_ROUTER_LINK_CANDIDATE, '');
    if (!input.active) return;
    const tags = linkTagsFor(file, source, wrapper, ctx);
    const pattern = tags.length === LINK_TAGS.length ? LINK_TAG : linkTagPattern(tags);
    if (!new RegExp(`<(?:${tags.map(escapeRegExp).join('|')})\\b`).test(source)) return;
    const safe = stripCommentsForRegex(source, 'typescript');
    const nodes = ctx.getNodesInFile(file);
    const lineOf = makeLineAt(safe, 1);
    const seen = new Set<string>();
    const perComponent = new Map<string, number>();
    pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(safe)) !== null) {
      const tag = m[1]!;
      const quoted: string | null = m[3] ?? m[4] ?? null;
      let href: HrefLiteral | null;
      if (quoted !== null) href = toHref(quoted);
      else {
        // `to={…}` holds an EXPRESSION, and it is read with the same reader
        // the `history.push(…)` path uses — a string, a template, a
        // `{ pathname }` object, or a conditional whose arms agree
        // (`to={redirect ? `/register?redirect=${redirect}` : '/register'}`,
        // which is how react-router apps write a link that carries state).
        // Peeking at the first character instead missed every one of those.
        const at = m.index + m[0].length;
        const close = matchBracket(safe, at);
        if (close < 0) continue;
        const expr = safe.slice(at + 1, close);
        href = parseHrefExpression(expr);
        // `to={paths.app.discussion.getHref(id)}`: a route-config object's href.
        if (!href) {
          const configured = configHrefExpression(expr, file, ctx);
          if (configured) href = parseHrefExpression(configured);
        }
      }
      // A relative `to` is resolved against the route this markup renders
      // under — a nesting this scan does not read, so it is not a destination.
      if (!href || !href.path.startsWith('/')) continue;
      const line = lineOf(m.index);
      const component = enclosingFn(nodes, line);
      if (!component) continue;
      // A destination written as a choice names one route per arm, and the
      // user reaches every one of them — each is drawn.
      if (root === undefined) root = rootFor(file) ?? null;
      if (root === null) break;
      const app = root;
      for (const { node: route, href: arm } of destinationsForHref(href, segments => {
        const target = reactRouterLinkDestination(input, app, segments, reads);
        reads?.read(REACT_ROUTER_ROUTE_ANSWER, JSON.stringify([app, segments, target?.id ?? null]), target === null);
        return target;
      })) {
        const key = `${component.id}>${route.id}`;
        if (seen.has(key)) continue;
        const count = (perComponent.get(component.id) ?? 0) + 1;
        perComponent.set(component.id, count);
        if (count > MAX_LINKS_PER_COMPONENT) continue;
        seen.add(key);
        edges.push({
          source: component.id,
          target: route.id,
          kind: 'navigates',
          line,
          provenance: 'heuristic',
          metadata: {
            synthesizedBy: 'react-router-link',
            href: arm.display,
            navMethod: tag === 'Navigate' ? 'navigate' : tag === 'Redirect' ? 'redirect' : 'link',
            registeredAt: `${file}:${line}`,
          },
        });
      }
    }
  }

  return (file: string): Edge[] => {
    const edges: Edge[] = [];
    const partition = `link:${file}`;
    if (!capture || !reads) {
      scan(file, edges);
      return edges;
    }
    reads.inPartition(partition, () => {
      scan(file, edges);
      for (const edge of edges) reads.read(REACT_ROUTER_LINK_PAIR, JSON.stringify([edge.source, edge.target]));
    });
    const proposals = edges.map((edge, ordinal) => ({
      pass, edge, ordinal, order: { partition, file, offset: ordinal, ordinal },
    }));
    capture({ boundary, pass, partition, proposals, reads: reads.reads(partition) });
    return edges;
  };
}

export async function reactRouterLinkEdges(
  context: ResolutionContext, onYield: MaybeYield, capture?: CaptureLinkPartition, active = true,
): Promise<Edge[]> {
  const table = reactRouterTable(context);
  if (!capture && !table.byRoot.size) return [];
  const pass = REACT_ROUTER_LINK_PASS;
  const boundary = REACT_ROUTER_LINK_BOUNDARY;
  if (capture) {
    capture(reactRouterLinkReceipt(active));
    for (const node of table.source) {
      const pause = onYield();
      if (pause) await pause;
      const keys = reactRouterRouteMembership(context, node);
      if (!keys.length) continue;
      const partition = `route:${node.id}`;
      capture({ boundary, pass, partition, proposals: [], reads: [
        { boundary, pass, partition, lookupKind: REACT_ROUTER_ROUTE_FILE, lookupKey: node.filePath, empty: false },
        ...keys.map(({ kind, key }) => ({ boundary, pass, partition, lookupKind: kind, lookupKey: key, empty: false })),
      ] });
    }
  }

  const wrappers = new Map<string, ReactRouterWrapper>();
  const files = new Set(context.getAllFiles().filter(isReactRouterLinkFile));
  const evaluate = createReactRouterLinkEvaluator(context, {
    active,
    wrapper(file) {
      if (!files.has(file)) return noReactRouterWrapper;
      let wrapper = wrappers.get(file);
      if (!wrapper) {
        wrappers.set(file, (wrapper = reactRouterWrapper(context, file)));
        const partition = `wrapper:${file}`;
        capture?.({ boundary, pass, partition, proposals: [], reads: [
          { boundary, pass, partition, lookupKind: REACT_ROUTER_WRAPPER, lookupKey: reactRouterWrapperKey(wrapper), empty: false },
        ] });
      }
      return wrapper;
    },
    hasRoot: root => table.byRoot.has(root),
    exact: (root, path) => table.byRoot.get(root)?.exact.get(path) ?? null,
    dynamic: (root, segments) => matchRoute(segments, table.byRoot.get(root)!),
  }, capture);
  const edges: Edge[] = [];
  for (const file of files) {
    const pause = onYield();
    if (pause) await pause;
    for (const edge of evaluate(file)) edges.push(edge);
  }
  return edges;
}
