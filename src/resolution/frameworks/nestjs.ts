/**
 * NestJS Framework Resolver
 *
 * Handles NestJS decorator-based routing across its transport layers:
 *   - HTTP:          @Controller(prefix) + @Get/@Post/@Put/@Patch/@Delete/@Head/@Options/@All
 *   - GraphQL:       @Resolver + @Query/@Mutation/@Subscription
 *   - Microservices: @MessagePattern / @EventPattern
 *   - WebSockets:    @WebSocketGateway(namespace) + @SubscribeMessage(event)
 *
 * Like the other framework extractors this is regex-over-source (comment-
 * stripped), not AST traversal. NestJS differs from Spring/ASP.NET in two ways
 * that this resolver has to account for:
 *
 *   1. An HTTP route's path is split across TWO decorators — the class-level
 *      `@Controller` prefix and the method-level `@Get`/`@Post` path — and both
 *      are frequently empty (`@Controller()`, `@Get()`). We pair each method
 *      decorator with its enclosing class and join the two paths.
 *
 *   2. `@Query()` is overloaded: it's a GraphQL *method* decorator (from
 *      `@nestjs/graphql`) AND a REST *parameter* decorator (from
 *      `@nestjs/common`). We only treat it as GraphQL when it sits inside an
 *      `@Resolver` class, which is what disambiguates the two.
 */

import { Node } from '../../types';
import {
  FrameworkResolver,
  UnresolvedRef,
  ResolvedRef,
  ResolutionContext,
} from '../types';
import { stripCommentsForRegex } from '../strip-comments';
import { declaredDependencies } from './package-deps';
import { compareSourcePaths, reconcileRouteNames, type PostExtractPartitions } from './post-extract-partitions';
import { lineAt } from '../synth-utils';
import { filesPassing, type FileTest } from '../../shared/framework-detection';

// ---------------------------------------------------------------------------
// Public surface — see comment at top of file. This file owns four NestJS
// concerns: HTTP routes, GraphQL ops, microservice handlers, WebSocket
// handlers, and (in postExtract below) cross-file RouterModule prefixing.
// ---------------------------------------------------------------------------

type JsLang = 'typescript' | 'javascript';

const HTTP_METHODS = ['Get', 'Post', 'Put', 'Patch', 'Delete', 'Head', 'Options', 'All'];
const GQL_OPS = ['Query', 'Mutation', 'Subscription'];

/** Conventionally named NestJS sources, read for a NestJS decorator (ruling 214: the read states its test, and detection records it). */
const NEST_CONVENTION_FILES: FileTest = { pattern: /\.(?:controller\.(?:ts|js)|module\.ts|resolver\.ts|gateway\.ts)$/.source };

export const nestjsResolver: FrameworkResolver = {
  name: 'nestjs',
  languages: ['typescript', 'javascript'],

  detect(context: ResolutionContext): boolean {
    // Primary, fast path: any @nestjs/* dependency in a package.json — the
    // root's, or a workspace's (`apps/api/`, `server/`).
    for (const name of declaredDependencies(context)) if (name.startsWith('@nestjs/')) return true;

    // Fallback: NestJS-specific decorators in conventionally named files.
    for (const file of filesPassing(context, NEST_CONVENTION_FILES)) {
      const content = context.readFile(file);
      if (
        content &&
        (content.includes('@nestjs/') ||
          content.includes('@Controller') ||
          content.includes('@Module(') ||
          content.includes('@Resolver(') ||
          content.includes('@WebSocketGateway('))
      ) {
        return true;
      }
    }

    return false;
  },

  resolve(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
    // Resolve provider/controller references (e.g. constructor-injected
    // `UsersService`) to their class, preferring the Nest file-name
    // convention (`*.service.ts`, `*.controller.ts`, …).
    for (const [suffix, convention] of PROVIDER_CONVENTIONS) {
      if (!suffix.test(ref.referenceName)) continue;
      const candidates = context
        .getNodesByName(ref.referenceName)
        .filter((n) => n.kind === 'class');
      if (candidates.length === 0) return null;
      // A TS module reaches another file's class only by importing it — the
      // import resolver's — so a guess by name stays in the feature: the
      // file itself, or the convention file beside it (`users.controller.ts`
      // → `users.service.ts`). Every Nest sample app declares its own
      // `CatsService`, and the file-name preference sent specs across apps.
      const own = candidates.find((n) => n.filePath === ref.filePath);
      if (own) return { original: ref, targetNodeId: own.id, confidence: 0.85, resolvedBy: 'framework' };
      if (/\.(?:m?[jt]sx?|cjs|cts|mts)$/.test(ref.filePath)) {
        const dir = ref.filePath.slice(0, ref.filePath.lastIndexOf('/') + 1);
        const beside = candidates.find((n) => n.filePath.includes(convention) &&
          n.filePath.startsWith(dir) && !n.filePath.slice(dir.length).includes('/'));
        return beside ? { original: ref, targetNodeId: beside.id, confidence: 0.85, resolvedBy: 'framework' } : null;
      }
      const preferred = candidates.find((n) => n.filePath.includes(convention));
      const target = preferred ?? candidates[0]!;
      return {
        original: ref,
        targetNodeId: target.id,
        confidence: preferred ? 0.85 : 0.7,
        resolvedBy: 'framework',
      };
    }
    return null;
  },

  extract(filePath, content) {
    if (!/\.(m?js|tsx?|cjs)$/.test(filePath)) return { nodes: [], references: [] };
    const nodes: Node[] = [];
    const references: UnresolvedRef[] = [];
    const now = Date.now();
    const lang = detectLanguage(filePath);
    const safe = stripCommentsForRegex(content, lang);

    const addRoute = (
      index: number,
      method: string,
      path: string,
      length: number,
      handler: string | null
    ): void => {
      const line = lineAt(safe, index);
      const node: Node = {
        id: `route:${filePath}:${line}:${method}:${path}`,
        kind: 'route',
        name: `${method} ${path}`,
        qualifiedName: `${filePath}::${method}:${path}`,
        filePath,
        startLine: line,
        endLine: line,
        startColumn: 0,
        endColumn: length,
        language: lang,
        updatedAt: now,
      };
      nodes.push(node);
      if (handler) {
        references.push({
          fromNodeId: node.id,
          referenceName: handler,
          referenceKind: 'references',
          line,
          column: 0,
          filePath,
          language: lang,
        });
      }
    };

    const scopes = buildClassScopes(safe);

    // HTTP routes: method decorator path joined onto the enclosing controller's prefix.
    for (const hit of findDecorators(safe, HTTP_METHODS)) {
      const scope = scopeFor(scopes, hit.index);
      const prefix = scope && scope.kind === 'controller' ? scope.prefix : '';
      const path = joinHttpPath(prefix, parseStringArg(hit.args));
      addRoute(hit.index, hit.name.toUpperCase(), path, hit.length, methodNameAfter(safe, hit.end));
    }

    // GraphQL operations: only inside an @Resolver class (disambiguates the
    // REST `@Query()` parameter decorator, which lives inside @Controller classes).
    for (const hit of findDecorators(safe, GQL_OPS)) {
      const scope = scopeFor(scopes, hit.index);
      if (!scope || scope.kind !== 'resolver') continue;
      const handler = methodNameAfter(safe, hit.end);
      const name = parseGraphqlName(hit.args, handler);
      addRoute(hit.index, hit.name.toUpperCase(), name, hit.length, handler);
    }

    // Microservice message/event handlers.
    for (const hit of findDecorators(safe, ['MessagePattern', 'EventPattern'])) {
      const verb = hit.name === 'EventPattern' ? 'EVENT' : 'MESSAGE';
      const handler = methodNameAfter(safe, hit.end);
      addRoute(hit.index, verb, parseStringArg(hit.args) || handler || '', hit.length, handler);
    }

    // WebSocket message handlers, prefixed with the gateway namespace when present.
    for (const hit of findDecorators(safe, ['SubscribeMessage'])) {
      const scope = scopeFor(scopes, hit.index);
      const namespace = scope && scope.kind === 'gateway' ? scope.prefix : '';
      const handler = methodNameAfter(safe, hit.end);
      const event = parseStringArg(hit.args) || handler || '';
      addRoute(hit.index, 'WS', namespace ? `${namespace}:${event}` : event, hit.length, handler);
    }

    return { nodes, references };
  },

  /**
   * Cross-file finalization for `RouterModule.register([...])`. The per-file
   * extract() above only sees `@Controller(prefix) + @Get(path)` — it can't
   * learn about the route prefix supplied by a sibling `app.module.ts` like:
   *
   *   RouterModule.register([
   *     { path: 'admin', module: AdminModule, children: [
   *       { path: 'users', module: UsersModule } ] } ])
   *
   * This pass scans every `*.module.{ts,js}` file, walks the registration
   * tree to build a `Module → /full/prefix` map, walks each `@Module({
   * controllers: [...] })` to build a `Controller → Module` map, and rewrites
   * affected route nodes so `GET /` becomes `GET /admin/users` (and
   * `@Controller('foo') + @Get(':id')` under that same module becomes
   * `GET /admin/users/foo/:id`).
   *
   * The route node's `id` and `qualifiedName` are deliberately preserved
   * across the update: `id` because existing route→handler edges reference
   * it, `qualifiedName` because it still encodes the *original* in-file
   * `method:path` — which keeps this pass idempotent (a second run recovers
   * the same input regardless of how many times it has already prefixed).
   */
  postExtract: nestRouteNames,
};

const NEST_SCRIPT = /\.(m?[jt]s|cjs)$/;
const SOURCE_PREFIX = 'nest-source\0';
const ROOT_PREFIX = 'nest-root\0';

interface NestSource {
  prefixes: Array<[string, string]>;
  controllers: Array<[string, string]>;
  bootstrap: NestBootstrap | null;
}

function readNestSource(file: string, context: ResolutionContext): NestSource {
  const prefixes = new Map<string, string>();
  const controllers = new Map<string, string>();
  const isModule = /\.module\.(m?[jt]s|cjs)$/.test(file);
  const content = isModule || (context.fileContains?.(file, 'NestFactory') ?? true) ? context.readFile(file) : null;
  let bootstrap: NestBootstrap | null = null;
  if (content) {
    const safe = stripCommentsForRegex(content, detectLanguage(file));
    if (isModule) {
      collectRouterModuleRegistrations(safe, prefixes);
      collectModuleControllers(safe, controllers);
    }
    if (/\bNestFactory\s*\.\s*create/.test(safe)) bootstrap = { root: appRootOf(file), config: readBootstrap(safe) };
  }
  return { prefixes: [...prefixes], controllers: [...controllers], bootstrap };
}

interface NestRoutePlan {
  route: Node;
  modulePrefix: string;
  config: NestAppConfig | null;
  version: string | null | undefined;
}

function planControllerRoutes(plan: Map<string, NestRoutePlan>, cls: Node, prefix: string, nodes: readonly Node[]): void {
  for (const route of nodes) {
    if (route.kind !== 'route' || route.startLine < cls.startLine || route.startLine > cls.endLine) continue;
    plan.set(route.id, { route, modulePrefix: prefix, config: null, version: undefined });
  }
}

function planBootstrapRoutes(plan: Map<string, NestRoutePlan>, file: string, config: NestAppConfig,
  nodes: readonly Node[], context: ResolutionContext): void {
  const routes = nodes.filter(n => n.kind === 'route' && HTTP_ROUTE_QN.test(n.qualifiedName));
  if (!routes.length) return;
  const content = context.readFile(file);
  if (!content) return;
  const safe = stripCommentsForRegex(content, detectLanguage(file));
  const scopes = buildClassScopes(safe);
  const hits = new Map<number, DecoratorHit>();
  for (const hit of findDecorators(safe, HTTP_METHODS)) {
    const line = lineAt(safe, hit.index);
    if (!hits.has(line)) hits.set(line, hit);
  }
  for (const route of routes) {
    const hit = hits.get(route.startLine);
    const scope = hit ? scopeFor(scopes, hit.index) : null;
    if (!hit || !scope || scope.kind !== 'controller') continue;
    const planned = plan.get(route.id);
    plan.set(route.id, { route, modulePrefix: planned?.modulePrefix ?? '', config, version: routeVersion(safe, hit, scope) });
  }
}

function updatedNestRoutes(plan: Map<string, NestRoutePlan>): Node[] {
  const updates: Node[] = [];
  for (const { route, modulePrefix, config, version } of plan.values()) {
    const updated = applyAppConfig(route, modulePrefix, config, version);
    if (updated && updated.name !== route.name) updates.push(updated);
  }
  return updates;
}

function addsConfig(config: NestAppConfig): boolean {
  return config.prefix !== '' || config.uri;
}

function stockNestRouteNames(context: ResolutionContext): Node[] {
    const moduleToPrefix = new Map<string, string>();
    const controllerToModule = new Map<string, string>();
    const bootstraps: NestBootstrap[] = [];
    for (const filePath of context.getAllFiles()) {
      if (!NEST_SCRIPT.test(filePath)) continue;
      const source = readNestSource(filePath, context);
      for (const [module, prefix] of source.prefixes) if (!moduleToPrefix.has(module)) moduleToPrefix.set(module, prefix);
      for (const [controller, module] of source.controllers) if (!controllerToModule.has(controller)) controllerToModule.set(controller, module);
      if (source.bootstrap) bootstraps.push(source.bootstrap);
    }

    const controllerToPrefix = new Map<string, string>();
    for (const [controller, module] of controllerToModule) {
      const prefix = moduleToPrefix.get(module);
      // `''` and `'/'` are no-op prefixes; skip them so we don't run updates
      // that would set name to the value it already has.
      if (prefix && prefix !== '' && prefix !== '/') {
        controllerToPrefix.set(controller, prefix);
      }
    }

    const adds = bootstraps.some(b => addsConfig(b.config));
    if (controllerToPrefix.size === 0 && !adds) return [];

    // Route → what the app adds to it. A RouterModule prefix binds through the
    // controller class's line range; the bootstrap's prefix and versioning
    // only to a route its source shows is in a `@Controller` — an Express
    // route has the same qualified-name shape.
    const plan = new Map<string, NestRoutePlan>();
    for (const [controllerName, prefix] of controllerToPrefix) {
      for (const cls of context.getNodesByName(controllerName).filter((n) => n.kind === 'class')) {
        planControllerRoutes(plan, cls, prefix, context.getNodesInFile(cls.filePath));
      }
    }
    if (adds) {
      for (const filePath of context.getAllFiles()) {
        if (!NEST_SCRIPT.test(filePath)) continue;
        if (!(context.fileContains?.(filePath, '@Controller') ?? true)) continue;
        const config = bootstrapFor(bootstraps, filePath);
        if (config && addsConfig(config)) planBootstrapRoutes(plan, filePath, config, context.getNodesInFile(filePath), context);
      }
    }

    return updatedNestRoutes(plan);
}

export function nestRouteNames(context: ResolutionContext, partitions?: PostExtractPartitions, active = true): Node[] {
  if (!partitions) return stockNestRouteNames(context);
  const scope = partitions.scope;
  const full = !scope || active && !scope.previousFrameworks.includes(partitions.pass);
  const files = new Set<string>();
  const inputs = new Set<string>();
  if (full) {
    for (const file of context.getAllFiles()) {
      if (!NEST_SCRIPT.test(file)) continue;
      inputs.add(file);
      files.add(file);
    }
    for (const node of context.getNodesByKind('route')) files.add(node.filePath);
  } else if (active) {
    for (const partition of partitions.dirtyPaths(file => NEST_SCRIPT.test(file))) {
      if (partition.startsWith(SOURCE_PREFIX)) inputs.add(partition.slice(SOURCE_PREFIX.length));
      else if (!partition.startsWith(ROOT_PREFIX)) files.add(partition);
    }
    for (const file of scope.changedPaths) if (NEST_SCRIPT.test(file)) inputs.add(file);
  } else {
    for (const read of partitions.lookup('nest-source', '')) {
      partitions.evaluate(read.partition, () => {});
    }
    for (const read of partitions.lookup('nest-root', '')) {
      partitions.evaluate(read.partition, () => {});
    }
    for (const read of partitions.lookup('written-routes', '')) files.add(read.partition);
  }

  const sources = new Map<string, NestSource>();
  const localByLookup = new Map<string, Set<string>>();
  const dirtyRoots = new Set<string>();
  function record(sourceFile: string, kind: string, key: string): void {
    partitions!.record(SOURCE_PREFIX + sourceFile, kind, key);
    const compound = JSON.stringify([kind, key]);
    let bucket = localByLookup.get(compound);
    if (!bucket) localByLookup.set(compound, (bucket = new Set()));
    bucket.add(sourceFile);
  }
  function sourceCandidates(kind: string, key: string): string[] {
    const result = new Set(localByLookup.get(JSON.stringify([kind, key])));
    if (!full) {
      for (const read of partitions!.lookup(kind, key)) {
        const file = read.partition.slice(SOURCE_PREFIX.length);
        if (!inputs.has(file)) result.add(file);
      }
    }
    return [...result].sort(compareSourcePaths);
  }
  function previousSource(file: string): NestSource | undefined {
    const row = [...partitions!.prior(SOURCE_PREFIX + file)].find(read => read.lookupKind === 'nest-source-value');
    return row ? JSON.parse(row.lookupKey) as NestSource : undefined;
  }
  function currentSource(file: string): NestSource {
    let source = sources.get(file);
    if (!source) {
      source = previousSource(file)!;
      sources.set(file, source);
    }
    return source;
  }
  for (const file of inputs) {
    const partition = SOURCE_PREFIX + file;
    const before = previousSource(file);
    const source = partitions.evaluate(partition, view => readNestSource(file, view));
    sources.set(file, source);
    if (source.controllers.length || source.prefixes.length || source.bootstrap) {
      partitions.record(partition, 'nest-source', '');
      partitions.record(partition, 'nest-source-value', JSON.stringify(source));
    }
    for (const [name] of source.controllers) record(file, 'controller-declaration', name);
    for (const [name] of source.prefixes) record(file, 'module-registration', name);
    if (source.bootstrap) record(file, 'bootstrap-source', source.bootstrap.root);
    if (before?.bootstrap) dirtyRoots.add(before.bootstrap.root);
    if (source.bootstrap) dirtyRoots.add(source.bootstrap.root);
    if (full) continue;
    const names = new Set([...(before?.controllers ?? []), ...source.controllers].map(([name]) => name));
    for (const name of names) for (const read of partitions.lookup('nest-controller', name)) files.add(read.partition);
    const modules = new Set([...(before?.prefixes ?? []), ...source.prefixes].map(([name]) => name));
    for (const name of modules) for (const read of partitions.lookup('nest-module', name)) files.add(read.partition);
  }

  const roots = new Map<string, NestAppConfig | null>();
  function configFor(root: string): NestAppConfig | null {
    if (!roots.has(root)) {
      const configs = sourceCandidates('bootstrap-source', root).map(file => currentSource(file).bootstrap!.config);
      roots.set(root, configs.find(addsConfig) ?? configs[0] ?? null);
    }
    return roots.get(root)!;
  }
  function soleRoot(after: boolean): string | undefined {
    const found = new Set<string>();
    if (after) for (const root of dirtyRoots) {
      if (configFor(root)) found.add(root);
      if (found.size > 1) return undefined;
    }
    for (const read of partitions!.lookup('nest-root', '')) {
      const root = read.partition.slice(ROOT_PREFIX.length);
      if (!after || !dirtyRoots.has(root)) found.add(root);
      if (found.size > 1) return undefined;
    }
    return found.values().next().value;
  }
  let sole: string | undefined;
  let soleKnown = false;
  if (active && dirtyRoots.size) {
    sole = soleRoot(true);
    soleKnown = true;
    const previous = soleRoot(false);
    if (sole !== previous || sole !== undefined && dirtyRoots.has(sole)) {
      for (const read of partitions.lookup('sole-bootstrap', '')) files.add(read.partition);
    }
    for (const root of dirtyRoots) {
      partitions.evaluate(ROOT_PREFIX + root, () => {});
      if (configFor(root)) partitions.record(ROOT_PREFIX + root, 'nest-root', '');
      if (!full) for (const read of partitions.lookup('nest-bootstrap', root)) files.add(read.partition);
    }
  }

  const controllers = new Map<string, { file: string; ordinal: number; module: string } | null>();
  function controllerFor(name: string) {
    if (!controllers.has(name)) {
      const file = sourceCandidates('controller-declaration', name)[0];
      const ordinal = file === undefined ? -1 : currentSource(file).controllers.findIndex(([entry]) => entry === name);
      controllers.set(name, file !== undefined && ordinal >= 0
        ? { file, ordinal, module: currentSource(file).controllers[ordinal]![1] } : null);
    }
    return controllers.get(name)!;
  }
  const prefixes = new Map<string, string>();
  function prefixFor(module: string): string {
    if (!prefixes.has(module)) {
      const file = sourceCandidates('module-registration', module)[0];
      prefixes.set(module, file === undefined ? '' : currentSource(file).prefixes.find(([name]) => name === module)?.[1] ?? '');
    }
    return prefixes.get(module)!;
  }
  const changed: Node[] = [];
  for (const file of [...files].sort(compareSourcePaths)) {
    const nodes = context.getNodesInFile(file);
    const rows = reconcileRouteNames(partitions, file, nodes.filter(node => node.kind === 'route'), (routes, view) => {
      if (!active || !routes.length) return [];
      const plan = new Map<string, NestRoutePlan>();
      const eligible = nodes.flatMap(cls => {
        if (cls.kind !== 'class') return [];
        partitions.record(file, 'nest-controller', cls.name);
        const declaration = controllerFor(cls.name);
        return declaration ? [{ cls, ...declaration }] : [];
      }).sort((a, b) => compareSourcePaths(a.file, b.file) || a.ordinal - b.ordinal);
      for (const { cls, module } of eligible) {
        partitions.record(file, 'nest-module', module);
        const prefix = prefixFor(module);
        if (prefix && prefix !== '/') planControllerRoutes(plan, cls, prefix, routes);
      }
      if (NEST_SCRIPT.test(file) && (view.fileContains?.(file, '@Controller') ?? true)) {
        let config: NestAppConfig | null = null;
        for (let end = file.lastIndexOf('/') + 1; ; end = file.lastIndexOf('/', end - 2) + 1) {
          const root = file.slice(0, end);
          partitions.record(file, 'nest-bootstrap', root);
          config = configFor(root);
          if (config || end === 0) break;
        }
        if (!config) {
          partitions.record(file, 'sole-bootstrap', '');
          if (!soleKnown) {
            sole = soleRoot(true);
            soleKnown = true;
          }
          if (sole !== undefined) config = configFor(sole);
        }
        if (config && addsConfig(config)) planBootstrapRoutes(plan, file, config, routes, view);
      }
      return updatedNestRoutes(plan);
    });
    for (const row of rows) changed.push(row);
  }
  return changed;
}

// ---------------------------------------------------------------------------
// The app's bootstrap: global prefix and URI versioning
// ---------------------------------------------------------------------------

/** A route's in-file shape in its qualified name: `file::GET:/users`. */
const HTTP_ROUTE_QN = /::(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|ALL):/;

/** The version marker for `VERSION_NEUTRAL`: served without a version segment. */
const NEUTRAL = '\u0000neutral';

interface NestAppConfig {
  /** `setGlobalPrefix('api')` — '' when none, or not a literal. */
  prefix: string;
  /** Paths the prefix skips: `exclude: ['health', { path: 'metrics', method }]`, without a leading `/`. */
  excludes: string[];
  /** URI versioning is on (`enableVersioning({ type: VersioningType.URI })`, the default type). */
  uri: boolean;
  /** `defaultVersion: '1'` — the version a route without its own is served at; null for none. */
  defaultVersion: string | null;
  /** The segment's prefix: `v` unless `prefix:` says otherwise (`false` is none). */
  versionPrefix: string;
}

interface NestBootstrap {
  root: string;
  config: NestAppConfig;
}

/** The app a file belongs to: the directory above its `src/` (`apps/api/`), else the repository. */
function appRootOf(filePath: string): string {
  const m = /^((?:[^/]+\/)*?)src\//.exec(filePath);
  return m ? m[1]! : '';
}

/**
 * The config of the app that holds `filePath`: the bootstrap with the longest
 * root above it, else — for a file outside every app, like an Nx `libs/`
 * controller — the app, when there is only one.
 */
function bootstrapFor(bootstraps: readonly NestBootstrap[], filePath: string): NestAppConfig | null {
  let root: string | null = null;
  for (const b of bootstraps) {
    if (filePath.startsWith(b.root) && (root === null || b.root.length > root.length)) root = b.root;
  }
  if (root === null) {
    if (new Set(bootstraps.map((b) => b.root)).size !== 1) return null;
    root = bootstraps[0]!.root;
  }
  // A seed or migration script creates the same app without serving it: the
  // bootstrap that configures the app is the one that serves it.
  const here = bootstraps.filter((b) => b.root === root);
  return (here.find((b) => b.config.prefix !== '' || b.config.uri) ?? here[0])?.config ?? null;
}

/** One version value: `'2'`, `['1', '2']` (the first), `VERSION_NEUTRAL`. */
function versionValue(text: string): string | null {
  const t = text.trim();
  if (/^VERSION_NEUTRAL\b/.test(t)) return NEUTRAL;
  const lit = /^\[?\s*(['"`])([^'"`]*)\1/.exec(t);
  return lit ? lit[2]! : null;
}

/** `setGlobalPrefix` and `enableVersioning` from the file that calls `NestFactory.create`. */
function readBootstrap(safe: string): NestAppConfig {
  const config: NestAppConfig = { prefix: '', excludes: [], uri: false, defaultVersion: null, versionPrefix: 'v' };
  const prefixCall = /\.setGlobalPrefix\s*\(/.exec(safe);
  if (prefixCall) {
    const open = prefixCall.index + prefixCall[0].length - 1;
    const close = matchingClose(safe, open);
    const args = close > open ? safe.slice(open + 1, close) : '';
    const lit = /^\s*(['"`])([^'"`$]*)\1/.exec(args);
    if (lit) {
      config.prefix = lit[2]!.replace(/^\/+|\/+$/g, '');
      const ex = /\bexclude\s*:\s*\[/.exec(args);
      if (ex) {
        const exOpen = ex.index + ex[0].length - 1;
        const exClose = matchingClose(args, exOpen);
        const list = exClose > exOpen ? args.slice(exOpen + 1, exClose) : '';
        for (const item of splitTopLevel(list)) {
          const text = item.trim();
          const path = /^(['"])([^'"]*)\1$/.exec(text)?.[2] ?? /\bpath\s*:\s*(['"])([^'"]*)\1/.exec(text)?.[2];
          if (path !== undefined) config.excludes.push(path.replace(/^\/+/, ''));
        }
      }
    }
  }
  const versioning = /\.enableVersioning\s*\(/.exec(safe);
  if (versioning) {
    const open = versioning.index + versioning[0].length - 1;
    const close = matchingClose(safe, open);
    const args = close > open ? safe.slice(open + 1, close) : '';
    const type = /\btype\s*:\s*VersioningType\s*\.\s*(\w+)/.exec(args)?.[1];
    config.uri = type === undefined || type === 'URI';
    const def = /\bdefaultVersion\s*:\s*/.exec(args);
    if (def) config.defaultVersion = versionValue(args.slice(def.index + def[0].length));
    const pre = /\bprefix\s*:\s*(false|(['"`])([^'"`]*)\2)/.exec(args);
    if (pre) config.versionPrefix = pre[1] === 'false' ? '' : pre[3]!;
  }
  return config;
}

/** A route excluded from the global prefix: `health`, `health/(.*)`, `health{/*wildcard}`, `health/*`. */
function isExcluded(path: string, excludes: readonly string[]): boolean {
  const route = path.replace(/^\/+/, '');
  for (const pattern of excludes) {
    const wild = /(?:\{\/?\*\w*\}|\/?\(\.\*\)|\/?\*\w*)$/.exec(pattern);
    const base = wild ? pattern.slice(0, wild.index).replace(/\/+$/, '') : pattern.replace(/\/+$/, '');
    if (route === base || (wild && route.startsWith(`${base}/`))) return true;
  }
  return false;
}

/**
 * The version a route is served at: `@Version(…)` among its own decorators,
 * else its controller's (`@Version(…)` on the class, `@Controller({ version })`).
 * Undefined when neither says.
 */
function routeVersion(safe: string, hit: DecoratorHit, scope: ClassScope): string | null | undefined {
  // The method's decorators: back through the ones stacked above this one…
  const from = decoratorChainStart(safe, hit.index, scope.start);
  // …and on to the handler itself — past the decorators between (`@UseGuards(…)`, `@Version('2')`).
  const handler = methodNameAfter(safe, hit.end);
  const at = handler ? new RegExp(String.raw`(?<![@\w$])${handler.replace(/\$/g, '\\$')}\s*\(`).exec(safe.slice(hit.end)) : null;
  const to = at ? hit.end + at.index : hit.end;
  const own = /@Version\s*\(([^)]*)\)/.exec(safe.slice(from, to));
  if (own) return versionValue(own[1]!);
  // The class's decorators, on either side of `@Controller`.
  const cls = /\bclass\b/g;
  cls.lastIndex = scope.start;
  const head = safe.slice(decoratorChainStart(safe, scope.start, 0), cls.exec(safe)?.index ?? scope.start + 400);
  const onClass = /@Version\s*\(([^)]*)\)/.exec(head);
  if (onClass) return versionValue(onClass[1]!);
  const inController = /@Controller\s*\(\s*\{[^)]*\bversion\s*:\s*([^,}]+)/.exec(head);
  if (inController) return versionValue(inController[1]!);
  return undefined;
}

/**
 * Where the stack of decorators ending at `at` begins: back over each
 * `@Name(…)` / `@Name` above it. A decorator's arguments may hold an object
 * (`@ApiResponse({ status: 200 })`), so this steps over balanced parentheses
 * rather than stopping at the first brace.
 */
function decoratorChainStart(safe: string, at: number, floor: number): number {
  let start = at;
  for (;;) {
    let i = start;
    while (i > floor && /\s/.test(safe[i - 1]!)) i--;
    if (safe[i - 1] === ')') {
      let depth = 0;
      let j = i - 1;
      for (; j >= floor; j--) {
        if (safe[j] === ')') depth++;
        else if (safe[j] === '(' && --depth === 0) break;
      }
      if (j < floor) return start;
      i = j;
    }
    let name = i;
    while (name > floor && /[\w$.]/.test(safe[name - 1]!)) name--;
    if (name === i || safe[name - 1] !== '@') return start;
    start = name - 1;
  }
}

/**
 * A route's name with everything the app adds to it, in NestJS's order:
 * `/{globalPrefix}/{v}{version}/{RouterModule prefix}/{controller}/{method}`.
 * Recomputed from the in-file `method:path` in the qualified name, so the pass
 * is idempotent.
 */
function applyAppConfig(route: Node, modulePrefix: string, config: NestAppConfig | null, version: string | null | undefined): Node | null {
  const sep = route.qualifiedName.indexOf('::');
  if (sep < 0) return null;
  const tail = route.qualifiedName.slice(sep + 2);
  const colon = tail.indexOf(':');
  if (colon < 0) return null;
  const method = tail.slice(0, colon);
  const inner = joinHttpPath(modulePrefix, tail.slice(colon + 1));
  let path = inner;
  if (config) {
    const v = version === undefined ? config.defaultVersion : version;
    const versionSeg = config.uri && v !== null && v !== NEUTRAL ? `${config.versionPrefix}${v}` : '';
    const prefix = config.prefix && !isExcluded(inner, config.excludes) ? config.prefix : '';
    path = joinHttpPath(joinHttpPath(prefix, versionSeg), inner);
  }
  return { ...route, name: `${method} ${path}`, updatedAt: Date.now() };
}

// ---------------------------------------------------------------------------
// Provider resolution conventions
// ---------------------------------------------------------------------------

const PROVIDER_CONVENTIONS: Array<[RegExp, string]> = [
  [/Service$/, '.service.'],
  [/Controller$/, '.controller.'],
  [/Resolver$/, '.resolver.'],
  [/Gateway$/, '.gateway.'],
  [/Repository$/, '.repository.'],
  [/Guard$/, '.guard.'],
  [/Interceptor$/, '.interceptor.'],
  [/Pipe$/, '.pipe.'],
  [/Module$/, '.module.'],
];

// ---------------------------------------------------------------------------
// Decorator scanning
// ---------------------------------------------------------------------------

interface DecoratorHit {
  /** Decorator name without the leading `@` (e.g. `Get`). */
  name: string;
  /** Raw text between the decorator's parentheses. */
  args: string;
  /** Index of the leading `@` in the (comment-stripped) source. */
  index: number;
  /** Index just past the decorator's closing `)`. */
  end: number;
  /** Character length of the whole `@Name(...)` decorator. */
  length: number;
}

/**
 * Find every `@Name(...)` decorator whose name is in `names`. Uses a
 * string-aware balanced-paren reader for the argument list so type thunks
 * like `@Query(() => [User])` are captured whole rather than truncated at the
 * inner `()`.
 */
function findDecorators(safe: string, names: string[]): DecoratorHit[] {
  const hits: DecoratorHit[] = [];
  const re = new RegExp(`@(${names.join('|')})\\s*\\(`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(safe)) !== null) {
    const openIndex = m.index + m[0].length - 1; // position of '('
    const parsed = readArgs(safe, openIndex);
    if (!parsed) continue;
    hits.push({
      name: m[1]!,
      args: parsed.args,
      index: m.index,
      end: parsed.end,
      length: parsed.end - m.index,
    });
    re.lastIndex = parsed.end; // resume past the args so nested text isn't re-scanned
  }
  return hits;
}

/**
 * Read a balanced `(...)` starting at `openIndex` (which must point at `(`).
 * String-aware, so parens inside string literals don't unbalance the count.
 * Returns the inner text and the index just past the closing `)`.
 */
function readArgs(s: string, openIndex: number): { args: string; end: number } | null {
  if (s[openIndex] !== '(') return null;
  let depth = 0;
  let inStr: string | null = null;
  for (let i = openIndex; i < s.length; i++) {
    const ch = s[i]!;
    if (inStr) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inStr = ch;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return { args: s.slice(openIndex + 1, i), end: i + 1 };
    }
  }
  return null;
}

/**
 * Starting just after a method decorator's `)`, return the name of the method
 * it decorates. Skips any further stacked decorators (`@UseGuards(...)`,
 * `@HttpCode(204)`, …) and access/async modifiers in between.
 */
function methodNameAfter(safe: string, start: number): string | null {
  let i = start;
  const ws = /\s*/y;
  const decoName = /@[\w.]+/y;
  const modifier = /(?:public|private|protected|async|static)\b/y;
  const ident = /([A-Za-z_$][\w$]*)\s*\(/y;

  const eatWs = (): void => {
    ws.lastIndex = i;
    if (ws.exec(safe)) i = ws.lastIndex;
  };

  // Skip stacked decorators.
  for (;;) {
    eatWs();
    if (safe[i] !== '@') break;
    decoName.lastIndex = i;
    if (!decoName.exec(safe)) break;
    i = decoName.lastIndex;
    eatWs();
    if (safe[i] === '(') {
      const parsed = readArgs(safe, i);
      if (!parsed) return null;
      i = parsed.end;
    }
  }

  // Skip access/async/static modifiers.
  for (;;) {
    eatWs();
    modifier.lastIndex = i;
    if (modifier.exec(safe) && modifier.lastIndex > i) {
      i = modifier.lastIndex;
      continue;
    }
    break;
  }

  eatWs();
  ident.lastIndex = i;
  const m = ident.exec(safe);
  return m ? m[1]! : null;
}

// ---------------------------------------------------------------------------
// Class scopes (controller / resolver / gateway boundaries)
// ---------------------------------------------------------------------------

type ClassKind = 'controller' | 'resolver' | 'gateway' | 'other';

interface ClassScope {
  kind: ClassKind;
  /** HTTP prefix (controller) or WS namespace (gateway); '' otherwise. */
  prefix: string;
  start: number;
  end: number;
}

/**
 * Build the list of class-level decorator scopes, sorted by position. Each
 * scope runs from its decorator up to the next class decorator (of any kind),
 * which lets a method decorator find its enclosing class regardless of how
 * many classes share a file.
 */
function buildClassScopes(safe: string): ClassScope[] {
  const defs: Array<{ kind: ClassKind; name: string; prefixOf: (a: string) => string }> = [
    { kind: 'controller', name: 'Controller', prefixOf: parseControllerPrefix },
    { kind: 'resolver', name: 'Resolver', prefixOf: () => '' },
    { kind: 'gateway', name: 'WebSocketGateway', prefixOf: parseGatewayNamespace },
    { kind: 'other', name: 'Injectable', prefixOf: () => '' },
    { kind: 'other', name: 'Module', prefixOf: () => '' },
    { kind: 'other', name: 'Catch', prefixOf: () => '' },
  ];

  const raw: Array<{ kind: ClassKind; prefix: string; index: number }> = [];
  for (const def of defs) {
    for (const hit of findDecorators(safe, [def.name])) {
      raw.push({ kind: def.kind, prefix: def.prefixOf(hit.args), index: hit.index });
    }
  }
  raw.sort((a, b) => a.index - b.index);

  return raw.map((r, i) => ({
    kind: r.kind,
    prefix: r.prefix,
    start: r.index,
    end: i + 1 < raw.length ? raw[i + 1]!.index : safe.length,
  }));
}

function scopeFor(scopes: ClassScope[], index: number): ClassScope | null {
  for (const s of scopes) {
    if (index >= s.start && index < s.end) return s;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

/** First string literal anywhere in the args, or '' (covers `'x'`, `{ k: 'x' }`). */
function parseStringArg(args: string): string {
  const m = args.match(/['"`]([^'"`]*)['"`]/);
  return m ? m[1]! : '';
}

/** `@Controller('users')` | `@Controller({ path: 'users', host })` | `@Controller(['a','b'])` | `@Controller()`. */
function parseControllerPrefix(args: string): string {
  const obj = args.match(/path\s*:\s*['"`]([^'"`]*)['"`]/);
  if (obj) return obj[1]!;
  return parseStringArg(args);
}

/** `@WebSocketGateway({ namespace: 'chat' })` | `@WebSocketGateway(81, { namespace: '/chat' })` | `@WebSocketGateway()`. */
function parseGatewayNamespace(args: string): string {
  const m = args.match(/namespace\s*:\s*['"`]([^'"`]*)['"`]/);
  return m ? m[1]! : '';
}

/**
 * GraphQL operation name. Prefers an explicit `{ name: 'x' }` or a leading
 * string literal (`@Query('users')`); otherwise the field name defaults to the
 * handler method name. Avoids mistaking a `description` string for the name.
 */
function parseGraphqlName(args: string, handler: string | null): string {
  const named = args.match(/name\s*:\s*['"`]([^'"`]*)['"`]/);
  if (named) return named[1]!;
  const lead = args.match(/^\s*['"`]([^'"`]*)['"`]/);
  if (lead) return lead[1]!;
  return handler ?? '';
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

/** Join a controller prefix and method path into a single normalised `/path`. */
function joinHttpPath(prefix: string, sub: string): string {
  const parts = [prefix, sub]
    .map((p) => p.trim().replace(/^\/+|\/+$/g, ''))
    .filter((p) => p.length > 0);
  return '/' + parts.join('/');
}

function detectLanguage(filePath: string): JsLang {
  if (filePath.endsWith('.ts') || filePath.endsWith('.tsx')) return 'typescript';
  return 'javascript';
}

// ---------------------------------------------------------------------------
// RouterModule + @Module walkers (used by postExtract above)
// ---------------------------------------------------------------------------

/**
 * Walk every `RouterModule.register([...])` call (and the equivalent
 * `RouterModule.forRoot([...])` and `forChild([...])` aliases) and populate
 * `out` with `Module → /full/prefix`. Recursive `children` arrays inherit
 * their parent's prefix.
 *
 * First-write-wins: if the same module appears in two registrations we keep
 * the first prefix seen rather than overwriting. NestJS itself does the same.
 */
function collectRouterModuleRegistrations(safe: string, out: Map<string, string>): void {
  const re = /\bRouterModule\s*\.\s*(?:register|forRoot|forChild)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(safe)) !== null) {
    const openIndex = m.index + m[0].length - 1;
    const parsed = readArgs(safe, openIndex);
    if (!parsed) continue;
    const items = parseRoutesArray(parsed.args);
    walkRoutesTree(items, '', out);
    re.lastIndex = parsed.end;
  }
}

interface RouteItem {
  path: string;
  moduleName: string | null;
  children: RouteItem[];
}

/**
 * Parse a `[ {...}, {...} ]` argument list into a list of `RouteItem`s. The
 * args are expected to be an inline literal — references to a `const routes:
 * Routes = [...]` declared earlier in the file aren't followed (rare in
 * practice; the registration is usually inline).
 */
function parseRoutesArray(args: string): RouteItem[] {
  const trimmed = args.trim();
  if (!trimmed.startsWith('[')) return [];
  // Strip outer [ ... ] respecting balanced brackets.
  const close = matchingClose(trimmed, 0);
  if (close < 0) return [];
  return parseRouteObjects(trimmed.slice(1, close));
}

function parseRouteObjects(s: string): RouteItem[] {
  const items: RouteItem[] = [];
  for (const obj of splitTopLevelObjects(s)) {
    const path = parseStringField(obj, 'path');
    const moduleName = parseIdentField(obj, 'module');
    const childrenStr = parseArrayField(obj, 'children');
    const children = childrenStr ? parseRouteObjects(childrenStr) : [];
    items.push({ path, moduleName, children });
  }
  return items;
}

function walkRoutesTree(
  items: RouteItem[],
  parentPrefix: string,
  out: Map<string, string>
): void {
  for (const item of items) {
    const myPrefix = joinHttpPath(parentPrefix, item.path);
    if (item.moduleName && !out.has(item.moduleName)) {
      out.set(item.moduleName, myPrefix);
    }
    if (item.children.length > 0) {
      walkRoutesTree(item.children, myPrefix, out);
    }
  }
}

/**
 * Walk every `@Module(...)` decorator and populate `out` with
 * `Controller → enclosingModuleClassName`, based on the decorator's
 * `controllers: [...]` field and the class declaration that follows the
 * decorator (skipping stacked decorators and export/default/abstract
 * modifiers).
 */
function collectModuleControllers(safe: string, out: Map<string, string>): void {
  for (const hit of findDecorators(safe, ['Module'])) {
    const className = classNameAfter(safe, hit.end);
    if (!className) continue;
    for (const controller of parseControllersField(hit.args)) {
      // First-write-wins, same as RouterModule, so a controller listed in two
      // modules picks up the one declared earliest in source.
      if (!out.has(controller)) out.set(controller, className);
    }
  }
}

function parseControllersField(args: string): string[] {
  const inner = parseArrayField(args, 'controllers');
  if (inner === null) return [];
  return inner
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^[A-Za-z_$][\w$]*$/.test(s));
}

/**
 * Starting just after a class decorator's `)`, return the name of the class
 * it decorates. Mirrors `methodNameAfter` for methods: skips stacked
 * decorators and `export`/`default`/`abstract` modifiers.
 */
function classNameAfter(safe: string, start: number): string | null {
  let i = start;
  const ws = /\s*/y;
  const decoName = /@[\w.]+/y;
  const classDecl = /(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/y;

  const eatWs = (): void => {
    ws.lastIndex = i;
    if (ws.exec(safe)) i = ws.lastIndex;
  };

  for (;;) {
    eatWs();
    if (safe[i] !== '@') break;
    decoName.lastIndex = i;
    if (!decoName.exec(safe)) break;
    i = decoName.lastIndex;
    eatWs();
    if (safe[i] === '(') {
      const parsed = readArgs(safe, i);
      if (!parsed) return null;
      i = parsed.end;
    }
  }

  eatWs();
  classDecl.lastIndex = i;
  const m = classDecl.exec(safe);
  return m ? m[1]! : null;
}


// ---------------------------------------------------------------------------
// Small string utilities (object/array literal splitters)
// ---------------------------------------------------------------------------

/** A list's comma-separated items at depth 0, strings and brackets stepped over. */
function splitTopLevel(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let inStr: string | null = null;
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    const ch = list[i]!;
    if (inStr) {
      if (ch === '\\') { i++; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '[' || ch === '{' || ch === '(') depth++;
    else if (ch === ']' || ch === '}' || ch === ')') depth--;
    else if (ch === ',' && depth === 0) {
      out.push(list.slice(start, i));
      start = i + 1;
    }
  }
  out.push(list.slice(start));
  return out.filter((item) => item.trim().length > 0);
}

/** Return the index of the bracket that closes the one at `open`, or -1. */
function matchingClose(s: string, open: number): number {
  const opener = s[open];
  if (opener !== '[' && opener !== '{' && opener !== '(') return -1;
  let depth = 0;
  let inStr: string | null = null;
  for (let i = open; i < s.length; i++) {
    const ch = s[i]!;
    if (inStr) {
      if (ch === '\\') { i++; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '{' || ch === '[' || ch === '(') depth++;
    else if (ch === '}' || ch === ']' || ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Split `s` into the contents of each top-level object literal. Brackets and
 * string literals are balanced so nested arrays/objects/strings inside an
 * object don't cause an early split.
 */
function splitTopLevelObjects(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let objStart = -1;
  let inStr: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (inStr) {
      if (ch === '\\') { i++; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (depth === 0 && ch === '{') {
      depth = 1;
      objStart = i;
      continue;
    }
    if (ch === '{' || ch === '[' || ch === '(') depth++;
    else if (ch === '}' || ch === ']' || ch === ')') {
      depth--;
      if (depth === 0 && objStart >= 0 && ch === '}') {
        out.push(s.slice(objStart + 1, i));
        objStart = -1;
      }
    }
  }
  return out;
}

/**
 * Read a string-valued field — `key: 'value'` — out of one object literal's
 * body. Returns `''` if not present. The leading character class guards
 * against matching a field whose name *contains* the target as a suffix.
 */
function parseStringField(obj: string, name: string): string {
  const re = new RegExp(`(?:^|[,{\\s])${name}\\s*:\\s*['"\`]([^'"\`]*)['"\`]`);
  const m = obj.match(re);
  return m ? m[1]! : '';
}

/** Read an identifier-valued field — `key: SomeIdent` — out of one object body. */
function parseIdentField(obj: string, name: string): string | null {
  const re = new RegExp(`(?:^|[,{\\s])${name}\\s*:\\s*([A-Za-z_$][\\w$]*)`);
  const m = obj.match(re);
  return m ? m[1]! : null;
}

/** Read an array-valued field — `key: [ ... ]` — as the raw inner text. */
function parseArrayField(obj: string, name: string): string | null {
  const re = new RegExp(`(?:^|[,{\\s])${name}\\s*:\\s*\\[`);
  const m = re.exec(obj);
  if (!m) return null;
  const open = m.index + m[0].length - 1;
  const close = matchingClose(obj, open);
  if (close < 0) return null;
  return obj.slice(open + 1, close);
}
