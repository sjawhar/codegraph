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
import { parseHrefExpression, routesForFile, toHref, type HrefLiteral, type RouteTable } from './frameworks/expo-router';
import { matchBracket } from './frameworks/object-literal';
import { destinationsForHref } from './frameworks/nextjs';
import { reactRouterResolver, reactRouterTable } from './frameworks/react-router';
import { configHrefExpression } from './frameworks/react';
import { enclosingFn, makeLineAt } from './synth-utils';
import { resolveImportPath } from './import-resolver';
import { loadProjectAliases, type AliasConfigReader, type AliasMap } from './path-aliases';
import { SynthesisReads } from './synthesis-reads';

export const REACT_ROUTER_LINK_PASS = 'reactRouterLinkEdges';
export const REACT_ROUTER_LINK_BOUNDARY = 'callback-react-router-link';
export const REACT_ROUTER_ROUTE_FILE = 'route-member-file';

type CaptureLinkPartition = (partition: DerivedPartitionUpdate & { proposals: readonly SynthesisProposal[] }) => void;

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

interface LinkWrappers {
  /** File → the wrapper components it declares by name. */
  named: Map<string, Set<string>>;
  /** Files whose default export is a wrapper. */
  defaults: Set<string>;
}

/** The styled(Link) scan of one file: add the wrappers it declares. */
function scanLinkWrapper(ctx: ResolutionContext, file: string, wrappers: LinkWrappers): void {
  if (ctx.fileContains && !ctx.fileContains(file, 'styled')) return;
  const source = ctx.readFile(file);
  if (!source || !/\bstyled\s*\(\s*(?:Link|NavLink)\s*\)/.test(source) || !ROUTER_IMPORT.test(source)) return;
  if (STYLED_LINK_DEFAULT.test(source)) wrappers.defaults.add(file);
  STYLED_LINK_CONST.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = STYLED_LINK_CONST.exec(source)) !== null) {
    let set = wrappers.named.get(file);
    if (!set) wrappers.named.set(file, (set = new Set()));
    set.add(m[1]!);
  }
}

/**
 * Every styled-components / emotion wrapper of `Link` or `NavLink` in the
 * project — react-boilerplate's header links are `export default
 * styled(Link)`…``, used as `<HeaderLink to="/features">` from another file.
 */
function linkWrappers(ctx: ResolutionContext, observe?: (file: string, scan: () => void) => void): LinkWrappers {
  const wrappers: LinkWrappers = { named: new Map(), defaults: new Set() };
  for (const file of ctx.getAllFiles()) {
    if (!isReactRouterLinkFile(file)) continue;
    if (observe) observe(file, () => scanLinkWrapper(ctx, file, wrappers));
    else scanLinkWrapper(ctx, file, wrappers);
  }
  return wrappers;
}

/** The link scan of a file stops here, before any other read, when its source cannot hold a `to` attribute. */
function mayWriteLink(source: string | null): source is string {
  return !!source && /\bto\s*=/.test(source);
}

/** The link tags `file` can write: React Router's own and the wrappers in scope there. */
function linkTagsFor(file: string, wrappers: LinkWrappers, ctx: ResolutionContext): string[] {
  const tags = [...LINK_TAGS, ...(wrappers.named.get(file) ?? [])];
  if (wrappers.named.size > 0 || wrappers.defaults.size > 0) {
    for (const m of ctx.getImportMappings(file, languageOf(file))) {
      const target = resolveImportPath(m.source, file, languageOf(file), ctx);
      if (!target) continue;
      if ((m.isDefault && wrappers.defaults.has(target)) || wrappers.named.get(target)?.has(m.exportedName)) tags.push(m.localName);
    }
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

export async function reactRouterLinkEdges(
  context: ResolutionContext, onYield: MaybeYield, capture?: CaptureLinkPartition,
): Promise<Edge[]> {
  const table = reactRouterTable(context);
  const pass = REACT_ROUTER_LINK_PASS;
  const boundary = REACT_ROUTER_LINK_BOUNDARY;
  if (capture) {
    capture({ boundary, pass, partition: '', proposals: [], reads: [
      { boundary, pass, partition: '', lookupKind: 'format', lookupKey: '1', empty: false },
      { boundary, pass, partition: '', lookupKind: 'route-domain', lookupKey: '', empty: table.byRoot.size === 0 },
    ] });
    let ordinal = 0;
    for (const node of table.source) {
      if (!isReactRouterLinkRoute(node, context)) continue;
      // Record candidates in table input order, including duplicate paths and test declarations.
      const partition = `route:${ordinal++}`;
      capture({ boundary, pass, partition, proposals: [], reads: [
        { boundary, pass, partition, lookupKind: REACT_ROUTER_ROUTE_FILE, lookupKey: node.filePath, empty: false },
        { boundary, pass, partition, lookupKind: 'node', lookupKey: node.id, empty: false },
      ] });
    }
  }
  if (table.byRoot.size === 0) return [];
  const reads = capture && new SynthesisReads(boundary, pass);
  const ctx = reads ? linkReadContext(context, reads) : context;
  const edges: Edge[] = [];
  const seen = new Set<string>();
  const perComponent = new Map<string, number>();
  const wrappers = linkWrappers(ctx, capture && reads ? (file, scan) => {
    const partition = `wrapper:${file}`;
    reads.inPartition(partition, scan);
    capture({ boundary, pass, partition, proposals: [], reads: reads.reads(partition) });
  } : undefined);

  function scan(file: string, routes: RouteTable): void {
    const source = ctx.readFile(file);
    if (!mayWriteLink(source)) return;
    const tags = linkTagsFor(file, wrappers, ctx);
    const pattern = tags.length === LINK_TAGS.length ? LINK_TAG : linkTagPattern(tags);
    if (!new RegExp(`<(?:${tags.map(escapeRegExp).join('|')})\\b`).test(source)) return;
    const safe = stripCommentsForRegex(source, 'typescript');
    const nodes = ctx.getNodesInFile(file);
    const lineOf = makeLineAt(safe, 1);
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
      for (const { node: route, href: arm } of destinationsForHref(href, routes)) {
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

  let scanned = 0;
  for (const file of ctx.getAllFiles()) {
    if (!isReactRouterLinkFile(file)) continue;
    const routes = routesForFile(table, file);
    if (!routes || routes.exact.size === 0) continue;
    if ((++scanned & 63) === 0) await onYield();
    if (capture && reads) {
      const partition = `link:${file}`;
      const start = edges.length;
      reads.inPartition(partition, () => scan(file, routes));
      const proposals = edges.slice(start).map((edge, i) => ({ pass, edge, ordinal: start + i }));
      capture({ boundary, pass, partition, proposals, reads: reads.reads(partition) });
    } else {
      scan(file, routes);
    }
  }
  return edges;
}

/**
 * The `wrapper:<file>` and, when `linked`, `link:<file>` partitions of one
 * file, read as the whole pass reads them, when they show that the file adds
 * nothing to the pass's output: it declares no styled(Link) wrapper, and its
 * link scan stops at the source test, so the scan emits no edge and reads
 * nothing else. Null when the file may declare a wrapper or write a link.
 * `linked` says whether the route table serves the file, as the file's
 * previous `link:` partition shows while the table is unchanged.
 */
export function reactRouterFileReads(
  context: ResolutionContext, file: string, linked: boolean,
): DerivedPartitionUpdate[] | null {
  const boundary = REACT_ROUTER_LINK_BOUNDARY;
  const pass = REACT_ROUTER_LINK_PASS;
  const reads = new SynthesisReads(boundary, pass);
  const ctx = linkReadContext(context, reads);
  const wrappers: LinkWrappers = { named: new Map(), defaults: new Set() };
  const wrapper = `wrapper:${file}`;
  reads.inPartition(wrapper, () => scanLinkWrapper(ctx, file, wrappers));
  if (wrappers.named.size > 0 || wrappers.defaults.size > 0) return null;
  const updates: DerivedPartitionUpdate[] = [{ boundary, pass, partition: wrapper, reads: reads.reads(wrapper) }];
  if (!linked) return updates;
  const link = `link:${file}`;
  if (reads.inPartition(link, () => mayWriteLink(ctx.readFile(file)))) return null;
  updates.push({ boundary, pass, partition: link, reads: reads.reads(link) });
  return updates;
}
