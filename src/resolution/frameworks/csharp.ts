/**
 * C# Framework Resolver
 *
 * Handles ASP.NET Core, ASP.NET MVC, and common C# patterns.
 */

import { Node } from '../../types';
import { FrameworkResolver, UnresolvedRef, ResolvedRef, ResolutionContext } from '../types';
import { stripCommentsForRegex } from '../strip-comments';
import { pickByNameAndKind } from './name-heuristic';
import { csharpTypeArityFits } from '../name-matcher';
import { aspnetAttributeRoutes, aspnetDeclaredTemplates, aspnetRoutePath } from './aspnet-routes';
import { lineAt } from '../synth-utils';
import { filesPassing, type FileTest } from '../../shared/framework-detection';
import { compareSourcePaths, reconcileRouteNames, type PostExtractPartitions } from './post-extract-partitions';

/** Project files, read for an ASP.NET reference (ruling 214: the read states its test, and detection records it). */
const CSPROJ_FILES: FileTest = { suffix: '.csproj' };
/** Controller, entrypoint and endpoint-group sources, read for an ASP.NET signature (ruling 214). */
const ASPNET_SOURCES: FileTest = { pattern: /(?:Controller|Program|Startup|Endpoints?|Extensions)\.cs$|(?:^|\/)Endpoints\/[^/]+\.cs$/.source };

export const aspnetResolver: FrameworkResolver = {
  name: 'aspnet',
  languages: ['csharp'],
  // A Razor page's `@model CheckoutModel` names the PageModel in the
  // code-behind beside it (`Checkout.cshtml.cs`); these rules look there first.
  resolveLanguages: ['csharp', 'razor'],

  detect(context: ResolutionContext): boolean {
    // Check for .csproj files with ASP.NET references
    for (const file of filesPassing(context, CSPROJ_FILES)) {
      const content = context.readFile(file);
      if (content && (
        content.includes('Microsoft.AspNetCore') ||
        content.includes('Microsoft.NET.Sdk.Web') ||
        content.includes('System.Web.Mvc')
      )) {
        return true;
      }
    }

    // Check for Program.cs with WebApplication
    const programCs = context.readFile('Program.cs');
    if (programCs && (
      programCs.includes('WebApplication') ||
      programCs.includes('CreateHostBuilder') ||
      programCs.includes('UseStartup')
    )) {
      return true;
    }

    // Check for Startup.cs (ASP.NET Core signature)
    if (context.fileExists('Startup.cs')) {
      return true;
    }

    // ASP.NET signatures in controller/entrypoint SOURCE — covers feature-folder
    // apps with no `/Controllers/` dir and a subdir `Program.cs` that the
    // root-only checks above miss (e.g. realworld: Features/*/FooController.cs).
    // `.csproj` often isn't in the indexed source set, so source-scan is the
    // reliable signal.
    // Endpoint-group apps (`Endpoints/TodoItems.cs : IEndpointGroup`) have
    // none of those names: their files, and the extension that maps them, count.
    for (const file of filesPassing(context, ASPNET_SOURCES)) {
      const c = context.readFile(file);
      if (c && (
        /\[(?:ApiController|Route|Http(?:Get|Post|Put|Patch|Delete))\b/.test(c) ||
        c.includes('ControllerBase') || c.includes(': Controller') ||
        c.includes('MapControllers') || c.includes('WebApplication') ||
        c.includes('Microsoft.AspNetCore') || c.includes('IEndpointGroup') ||
        c.includes('EndpointGroupBase') || c.includes('RouteGroupBuilder')
      )) return true;
    }
    return false;
  },

  resolve(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
    // Pattern 1: Controller references
    if (ref.referenceName.endsWith('Controller')) {
      const result = resolveByNameAndKind(ref, CLASS_KINDS, CONTROLLER_DIRS, context);
      if (result) {
        return {
          original: ref,
          targetNodeId: result,
          confidence: 0.85,
          resolvedBy: 'framework',
        };
      }
    }

    // Pattern 2: Service references (dependency injection)
    if (ref.referenceName.endsWith('Service') || ref.referenceName.startsWith('I') && ref.referenceName.length > 1) {
      const result = resolveByNameAndKind(ref, SERVICE_KINDS, SERVICE_DIRS, context);
      if (result) {
        return {
          original: ref,
          targetNodeId: result,
          confidence: 0.85,
          resolvedBy: 'framework',
        };
      }
    }

    // Pattern 3: Repository references
    if (ref.referenceName.endsWith('Repository')) {
      const result = resolveByNameAndKind(ref, SERVICE_KINDS, REPO_DIRS, context);
      if (result) {
        return {
          original: ref,
          targetNodeId: result,
          confidence: 0.85,
          resolvedBy: 'framework',
        };
      }
    }

    // Pattern 4: Model/Entity references
    if (/^[A-Z][a-zA-Z]+$/.test(ref.referenceName)) {
      const result = resolveByNameAndKind(ref, CLASS_KINDS, MODEL_DIRS, context);
      if (result) {
        return {
          original: ref,
          targetNodeId: result,
          confidence: 0.7,
          resolvedBy: 'framework',
        };
      }
    }

    // Pattern 5: ViewModel references
    if (ref.referenceName.endsWith('ViewModel') || ref.referenceName.endsWith('Dto')) {
      const result = resolveByNameAndKind(ref, CLASS_KINDS, VIEWMODEL_DIRS, context);
      if (result) {
        return {
          original: ref,
          targetNodeId: result,
          confidence: 0.8,
          resolvedBy: 'framework',
        };
      }
    }

    return null;
  },

  extract(filePath, content) {
    if (!filePath.endsWith('.cs')) return { nodes: [], references: [] };
    const nodes: Node[] = [];
    const references: UnresolvedRef[] = [];
    const now = Date.now();
    const safe = stripCommentsForRegex(content, 'csharp');

    // Attribute routing: each controller's own `[Route]` templates (or its
    // base class's), each action's verb, `[AcceptVerbs]` and `[Route]`
    // attributes, and the route tokens, as ASP.NET Core reads them (#2905).
    const seen = new Set<string>();
    for (const r of aspnetAttributeRoutes(safe)) {
      const id = `route:${filePath}:${r.line}:${r.method}:${r.path}`;
      if (seen.has(id)) continue;
      seen.add(id);
      nodes.push({
        id,
        kind: 'route',
        name: `${r.method} ${r.path}`,
        // A controller that declares no template takes its base class's, which
        // postExtract reads once every file is in: the qualified name keeps
        // what the route is made of until then (inheritedControllerRoutes).
        qualifiedName: r.inherit
          ? `${filePath}::aspnet-base:${r.inherit.base}:${r.inherit.controller}:${r.inherit.action}:${r.method}:${JSON.stringify(r.inherit.template)}`
          : `${filePath}::route:${r.path}`,
        filePath,
        startLine: r.line,
        endLine: r.line,
        startColumn: 0,
        endColumn: r.length,
        language: 'csharp',
        updatedAt: now,
      });
      references.push({
        fromNodeId: id,
        referenceName: r.handler,
        referenceKind: 'references',
        line: r.line,
        column: 0,
        filePath,
        language: 'csharp',
      });
    }

    let match: RegExpExecArray | null;

    // Minimal APIs: app.MapGet("/path", handler)
    const minimalRegex = /\.Map(Get|Post|Put|Patch|Delete)\s*\(\s*"([^"]+)"\s*,\s*([^,)]+)/g;
    while ((match = minimalRegex.exec(safe)) !== null) {
      const [, verb, rawPath, handlerExpr] = match;
      // `app.MapGet("api/todos", …)` serves `/api/todos`.
      const routePath = joinCsPath('', rawPath!);
      const method = verb!.toUpperCase();
      const line = lineAt(safe, match.index);

      const routeNode: Node = {
        id: `route:${filePath}:${line}:${method}:${routePath}`,
        kind: 'route',
        name: `${method} ${routePath}`,
        qualifiedName: `${filePath}::route:${routePath}`,
        filePath,
        startLine: line,
        endLine: line,
        startColumn: 0,
        endColumn: match[0].length,
        language: 'csharp',
        updatedAt: now,
      };
      nodes.push(routeNode);

      const handlerName = extractCSharpTailIdent(handlerExpr!);
      if (handlerName) {
        references.push({
          fromNodeId: routeNode.id,
          referenceName: handlerName,
          referenceKind: 'references',
          line,
          column: 0,
          filePath,
          language: 'csharp',
        });
      }
    }

    // Minimal APIs, handler first — the endpoint-group idiom (Jason Taylor's
    // Clean Architecture template and its descendants):
    //
    //   public class TodoItems : IEndpointGroup {
    //     public static void Map(RouteGroupBuilder group) {
    //       group.MapPost(CreateTodoItem);
    //       group.MapPut(UpdateTodoItem, "{id}");
    //
    // The class is the group, the handler is the first argument, the path the
    // optional second. The group's prefix is the app's convention
    // (`$"/api/{groupName}"`, read repo-wide in postExtract) or the class's own
    // `RoutePrefix` literal; here the route is named under the class.
    const groupRegex = /\.Map(Get|Post|Put|Patch|Delete)\s*\(\s*([A-Za-z_]\w*)\s*(?:,\s*"([^"]*)")?\s*\)/g;
    const routePrefixLiteral = /\bRoutePrefix\s*(?:=>|=)\s*"([^"]+)"/.exec(safe);
    while ((match = groupRegex.exec(safe)) !== null) {
      const [, verb, handlerName, sub] = match;
      const method = verb!.toUpperCase();
      const line = lineAt(safe, match.index);
      const before = safe.slice(0, match.index);
      const classMatch = [...before.matchAll(/\bclass\s+([A-Za-z_]\w*)/g)].pop();
      if (!classMatch) continue;
      const group = classMatch[1]!;
      const routePath = joinCsPath(routePrefixLiteral ? routePrefixLiteral[1]! : `/${group}`, sub ?? '');
      const routeNode: Node = {
        id: `route:${filePath}:${line}:${method}:${routePath}`,
        kind: 'route',
        name: `${method} ${routePath}`,
        qualifiedName: `${filePath}::group:${group}:${method}:${sub ?? ''}`,
        filePath,
        startLine: line,
        endLine: line,
        startColumn: 0,
        endColumn: match[0].length,
        language: 'csharp',
        updatedAt: now,
      };
      nodes.push(routeNode);
      references.push({
        fromNodeId: routeNode.id,
        referenceName: handlerName!,
        referenceKind: 'references',
        line,
        column: 0,
        filePath,
        language: 'csharp',
      });
    }

    // FastEndpoints: an endpoint class (`: Endpoint<TReq, TRes>`,
    // `EndpointWithoutRequest`, `Ep.Req<…>.Res<…>`) declares its verb and path in
    // `Configure()` — `Get("/Contributors")`, `Post(CreateContributorRequest.Route)`
    // — and handles the request in its own `HandleAsync` / `ExecuteAsync`. A
    // constant path (`X.Route`, usually in the request's own file) is read in
    // postExtract; until then the route is named by the expression.
    const endpointClass = /\bclass\s+([A-Za-z_]\w*)[^{;]*?:\s*(?:FastEndpoints\.)?(?:Endpoint(?:WithoutRequest|WithoutResponse)?\b|Ep\.)/g;
    while ((match = endpointClass.exec(safe)) !== null) {
      const body = safe.slice(match.index);
      const configure = /\bvoid\s+Configure\s*\(\s*\)\s*\{/.exec(body);
      if (!configure) continue;
      const handler = /\b(HandleAsync|ExecuteAsync)\s*\(/.exec(body)?.[1];
      const verbRegex = /\b(Get|Post|Put|Patch|Delete)\s*\(\s*([^;]*?)\s*\)\s*;/g;
      verbRegex.lastIndex = configure.index;
      const configureEnd = configure.index + 3000;
      let verb: RegExpExecArray | null;
      while ((verb = verbRegex.exec(body)) !== null && verb.index < configureEnd) {
        const method = verb[1]!.toUpperCase();
        const args = verb[2]!;
        // `$"/{nameof(Project)}s"` is `/Projects`.
        const literals = [...args.matchAll(/"([^"]+)"/g)].map((l) => joinCsPath('', l[1]!.replace(/\{\s*nameof\s*\(\s*(\w+)\s*\)\s*\}/g, '$1')));
        const constant = /^([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/.exec(args);
        const targets = literals.length > 0 ? literals.map((p) => ({ name: p, key: p })) : constant ? [{ name: `${constant[1]}.${constant[2]}`, key: `const:${constant[1]}.${constant[2]}` }] : [];
        const line = lineAt(safe, match.index + verb.index);
        for (const t of targets) {
          const id = `route:${filePath}:${line}:${method}:${t.name}`;
          nodes.push({
            id, kind: 'route', name: `${method} ${t.name}`,
            qualifiedName: `${filePath}::fastendpoint:${method}:${t.key}`,
            filePath, startLine: line, endLine: line, startColumn: 0, endColumn: 0, language: 'csharp', updatedAt: now,
          });
          if (handler) references.push({ fromNodeId: id, referenceName: handler, referenceKind: 'references', line, column: 0, filePath, language: 'csharp' });
        }
        // A second verb call (`Get(...); Post(...)`) is a second route; stop at Configure's end.
        if (/\n\s*\}\s*\n/.test(body.slice(configure.index, verb.index))) break;
      }
    }

    return { nodes, references };
  },

  /** Route names only the whole repository can give: FastEndpoints constant paths, endpoint-group prefixes, inherited controller templates. */
  postExtract: aspnetRouteNames,
};

/** A route of a controller that declares no `[Route]` of its own: base, controller, action, verb, and the action's template as JSON. */
const INHERITED_ROUTE = /::aspnet-base:([A-Za-z_]\w*):([A-Za-z_]\w*):([A-Za-z_]\w*):([A-Z]+):(.*)$/;
const CONSTANT_ROUTE = /::fastendpoint:([A-Z]+):const:([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/;
const GROUP_ROUTE = /::group:([A-Za-z_]\w*):([A-Z]+):(.*)$/;
const GROUP_PREFIX = 'group\0';
const GROUP_HEAD = '\0group-head';
const GROUP_ORDER = 'group-order\0';

function aspnetRoute(node: Node): boolean {
  return node.kind === 'route' && node.language === 'csharp' &&
    (CONSTANT_ROUTE.test(node.qualifiedName) || GROUP_ROUTE.test(node.qualifiedName) || INHERITED_ROUTE.test(node.qualifiedName));
}

export function aspnetRouteNames(context: ResolutionContext, partitions?: PostExtractPartitions, active = true): Node[] {
  if (!partitions) {
    const routes = context.getNodesByKind('route');
    return [...fastEndpointConstantRoutes(context, routes), ...endpointGroupRoutes(context, routes, groupHead(context)),
      ...inheritedControllerRoutes(context, routes, new Map())];
  }
  const scope = partitions.scope;
  const full = !scope || active && !scope.previousFrameworks.includes(partitions.pass);
  const files = new Set<string>();
  const routesByFile = new Map<string, Node[]>();
  if (full) {
    for (const node of context.getNodesByKind('route')) {
      if (!aspnetRoute(node)) continue;
      const bucket = routesByFile.get(node.filePath);
      if (bucket) bucket.push(node);
      else routesByFile.set(node.filePath, [node]);
      files.add(node.filePath);
    }
  } else if (active) {
    for (const file of partitions.dirtyPaths(path => /\.cs$/i.test(path))) {
      if (!file.startsWith(GROUP_PREFIX) && file !== GROUP_HEAD) files.add(file);
    }
    for (const path of scope.changedPaths) {
      if (!/\.cs$/i.test(path)) continue;
      for (const decl of context.getNodesInFile(path)) {
        if (decl.language !== 'csharp' || (decl.kind !== 'class' && decl.kind !== 'struct')) continue;
        for (const read of partitions.lookup('name', decl.name)) files.add(read.partition);
      }
    }
  } else {
    const groupOrder = new GroupCandidateOrder(partitions);
    for (const read of partitions.lookup('group-candidate', '')) {
      partitions.evaluate(read.partition, () => {});
      groupOrder.set(read.partition.slice(GROUP_PREFIX.length), undefined);
    }
    groupOrder.flush();
    partitions.evaluate(GROUP_HEAD, () => {});
    for (const read of partitions.lookup('written-routes', '')) files.add(read.partition);
  }
  function routes(file: string): Node[] {
    let nodes = routesByFile.get(file);
    if (!nodes) {
      nodes = context.getNodesInFile(file).filter(aspnetRoute);
      routesByFile.set(file, nodes);
    }
    return nodes;
  }
  const head = active ? scopedGroupHead(context, partitions, full, files) : null;
  if (active) {
    // The inherited-template memo is shared by ordered routes. Join every
    // file that can share one of these names, including missing declarations.
    for (const file of files) {
      for (const parent of partitions.prior(file)) {
        if (parent.lookupKind === 'inherited-name') {
          for (const read of partitions.lookup('inherited-name', parent.lookupKey)) files.add(read.partition);
        }
      }
      const bases = routes(file).flatMap(route => INHERITED_ROUTE.exec(route.qualifiedName)?.[1] ?? []);
      if (!bases.length) continue;
      partitions.evaluate(file, view => {
        const names = new Set(bases);
        for (const name of names) {
          for (const read of partitions.lookup('inherited-name', name)) files.add(read.partition);
          partitions.record(file, 'inherited-name', name);
          for (const decl of view.getNodesByName(name)) {
            if (decl.language !== 'csharp' || decl.kind !== 'class') continue;
            const content = view.readFile(decl.filePath);
            if (!content) continue;
            const declared = aspnetDeclaredTemplates(stripCommentsForRegex(content, 'csharp'), name);
            if (declared?.next && !declared.templates.length) names.add(declared.next);
          }
        }
      });
    }
  }
  const changed: Node[] = [];
  const templates = new Map<string, string | null>();
  for (const file of [...files].sort(compareSourcePaths)) {
    const rows = reconcileRouteNames(partitions, file, routes(file), (original, view) => {
      if (!active) return [];
      if (original.some(route => GROUP_ROUTE.test(route.qualifiedName))) partitions.record(file, 'group-route', '');
      return [...fastEndpointConstantRoutes(view, original), ...endpointGroupRoutes(view, original, head),
        ...inheritedControllerRoutes(view, original, templates)];
    });
    for (const row of rows) changed.push(row);
  }
  return changed;
}

function scopedGroupHead(context: ResolutionContext, partitions: PostExtractPartitions,
  full: boolean, files: Set<string>): string | null {
  const prior = [...partitions.prior(GROUP_HEAD)].find(read => read.lookupKind === 'head');
  const before = prior ? prior.lookupKey : null;
  const inputs = new Set<string>();
  const order = new GroupCandidateOrder(partitions);
  if (full) {
    for (const file of context.getAllFiles()) if (file.endsWith('.cs')) inputs.add(file);
  } else {
    for (const file of partitions.scope?.changedPaths ?? []) {
      if (!file.endsWith('.cs')) continue;
      const contains = context.fileContains?.(file, 'MapGroup') ?? context.readFile(file)?.includes('MapGroup');
      if (contains || [...partitions.prior(GROUP_PREFIX + file)].some(read => read.lookupKind === 'group-candidate')) inputs.add(file);
    }
    if (inputs.size === 0) return before;
  }
  for (const file of inputs) {
    const partition = GROUP_PREFIX + file;
    const prefix = partitions.evaluate(partition, view => groupCandidate(view, file));
    order.set(file, prefix);
    if (prefix !== undefined) partitions.record(partition, 'group-candidate', '');
  }
  let head: string | null = null;
  let looked = 0;
  for (const candidate of order.values()) {
    if (candidate !== null) {
      head = candidate;
      break;
    }
    if (++looked === 400) break;
  }
  order.flush();
  partitions.evaluate(GROUP_HEAD, () => {});
  if (head !== null) partitions.record(GROUP_HEAD, 'head', head);
  if (head !== before) for (const read of partitions.lookup('group-route', '')) files.add(read.partition);
  return head;
}

interface GroupCandidateBranch {
  children: string[];
  prefix?: string | null;
}

/**
 * Keep the ordered MapGroup candidates in the existing derived postings.
 * Hex digits preserve SQLite's binary UTF-8 path order, and each branch
 * has at most sixteen children. Seeking a head stops at the first match
 * or after 400 candidates without reading the unexamined suffix.
 */
class GroupCandidateOrder {
  private readonly branches = new Map<string, GroupCandidateBranch>();
  private readonly changed = new Set<string>();

  constructor(private readonly partitions: PostExtractPartitions) {}

  private branch(key: string): GroupCandidateBranch {
    let branch = this.branches.get(key);
    if (!branch) {
      const read = [...this.partitions.prior(GROUP_ORDER + key)].find(row => row.lookupKind === 'branch');
      branch = read ? JSON.parse(read.lookupKey) as GroupCandidateBranch : { children: [] };
      this.branches.set(key, branch);
    }
    return branch;
  }

  set(file: string, prefix: string | null | undefined): void {
    const key = Buffer.from(file).toString('hex');
    const leaf = this.branch(key);
    if (leaf.prefix === prefix) return;
    leaf.prefix = prefix;
    this.changed.add(key);
    for (let length = key.length; length > 0; length--) {
      const child = this.branch(key.slice(0, length));
      const parentKey = key.slice(0, length - 1);
      const parent = this.branch(parentKey);
      const digit = key[length - 1]!;
      const index = parent.children.indexOf(digit);
      const present = child.prefix !== undefined || child.children.length > 0;
      if (present === (index >= 0)) break;
      if (present) {
        parent.children.push(digit);
        parent.children.sort();
      } else parent.children.splice(index, 1);
      this.changed.add(parentKey);
    }
  }

  *values(): IterableIterator<string | null> {
    const stack = [''];
    while (stack.length) {
      const key = stack.pop()!;
      const branch = this.branch(key);
      if (branch.prefix !== undefined) yield branch.prefix;
      for (let i = branch.children.length - 1; i >= 0; i--) stack.push(key + branch.children[i]!);
    }
  }

  flush(): void {
    for (const key of this.changed) {
      const partition = GROUP_ORDER + key;
      const branch = this.branch(key);
      if (branch.prefix !== undefined || branch.children.length > 0) {
        this.partitions.record(partition, 'branch', JSON.stringify(branch));
      } else this.partitions.evaluate(partition, () => {});
    }
  }
}

/**
 * A controller with no `[Route]` of its own takes the templates of the
 * nearest base class that declares any — jellyfin's controllers derive from
 * `BaseJellyfinApiController`, whose `[Route("[controller]")]` names
 * `/Audio/{itemId}/stream` — wherever that base is declared. Only the first
 * such template names the route. Idempotent: the qualified name keeps what
 * the route is made of.
 */
function inheritedControllerRoutes(context: ResolutionContext, routes: readonly Node[], templates: Map<string, string | null>): Node[] {
  const updates: Node[] = [];
  for (const route of routes) {
    if (route.language !== 'csharp') continue;
    const q = INHERITED_ROUTE.exec(route.qualifiedName);
    if (!q) continue;
    const [, base, controller, action, method, json] = q;
    let actionTemplate: string | null;
    try {
      actionTemplate = JSON.parse(json!) as string | null;
    } catch {
      continue;
    }
    const template = inheritedTemplate(base!, context, templates, 0);
    if (template === null) continue;
    const name = `${method} ${aspnetRoutePath(template, actionTemplate, controller!, action!, null)}`;
    if (name !== route.name) updates.push({ ...route, name });
  }
  return updates;
}

/** The first `[Route]` template the C# class `name` passes to its subclasses: its own, or a base's (a few levels up). */
function inheritedTemplate(name: string, context: ResolutionContext, memo: Map<string, string | null>, depth: number): string | null {
  const hit = memo.get(name);
  if (hit !== undefined) return hit;
  // A cycle, or a lookup already under way, finds nothing.
  memo.set(name, null);
  let found: string | null = null;
  for (const decl of context.getNodesByName(name)) {
    if (decl.language !== 'csharp' || decl.kind !== 'class') continue;
    const content = context.readFile(decl.filePath);
    if (!content) continue;
    const declared = aspnetDeclaredTemplates(stripCommentsForRegex(content, 'csharp'), name);
    if (!declared) continue;
    if (declared.templates.length > 0) found = declared.templates[0]!;
    else if (declared.next && depth < 4) found = inheritedTemplate(declared.next, context, memo, depth + 1);
    if (found !== null) break;
  }
  memo.set(name, found);
  return found;
}

/**
 * A FastEndpoints route named by a constant (`Post(CreateContributorRequest.Route)`)
 * gets the constant's value: `public const string Route = "/Contributors";` in
 * that class, wherever it is declared. Idempotent — the qualified name keeps the
 * expression.
 */
function fastEndpointConstantRoutes(context: ResolutionContext, routes: readonly Node[]): Node[] {
  const updates: Node[] = [];
  for (const route of routes) {
    if (route.language !== 'csharp') continue;
    const q = CONSTANT_ROUTE.exec(route.qualifiedName);
    if (!q) continue;
    const [, method, owner, field] = q;
    let value: string | null = null;
    for (const decl of context.getNodesByName(owner!)) {
      if (decl.language !== 'csharp' || (decl.kind !== 'class' && decl.kind !== 'struct')) continue;
      const text = context.readFile(decl.filePath) ?? '';
      const m = new RegExp(`\\b(?:const\\s+string|static\\s+readonly\\s+string|static\\s+string)\\s+${field}\\s*=\\s*"([^"]+)"`).exec(text);
      if (m) {
        value = m[1]!;
        break;
      }
    }
    if (!value) continue;
    const name = `${method} ${joinCsPath('', value)}`;
    if (name !== route.name) updates.push({ ...route, name });
  }
  return updates;
}

/**
 * The endpoint-group prefix convention, read once from the app: the
 * `MapGroup($"/api/{groupName}")` that registers every `IEndpointGroup`
 * (or `EndpointGroupBase`) under a head — `/api/` — before the class name.
 * A group route extracted as `POST /TodoItems` becomes `POST /api/TodoItems`;
 * a class with its own `RoutePrefix` literal already has its path. Idempotent:
 * `qualifiedName` keeps the group and the sub-path.
 */
function groupCandidate(context: ResolutionContext, file: string): string | null | undefined {
  if (context.fileContains && !context.fileContains(file, 'MapGroup')) return undefined;
  const content = context.readFile(file);
  if (!content?.includes('MapGroup')) return undefined;
  const m = /\$"([^"{]*)\{\s*(?:groupName|type\.Name|name|prefix)\s*\}"/.exec(content) ?? /MapGroup\(\s*\$"([^"{]*)\{/.exec(content);
  return m?.[1] ?? null;
}

function groupHead(context: ResolutionContext): string | null {
  let looked = 0;
  for (const file of context.getAllFiles()) {
    if (!file.endsWith('.cs')) continue;
    const prefix = groupCandidate(context, file);
    if (prefix === undefined) continue;
    if (++looked > 400) break;
    if (prefix !== null) return prefix;
  }
  return null;
}

function endpointGroupRoutes(context: ResolutionContext, routes: readonly Node[], head: string | null): Node[] {
  if (!head || head === '/' || head === '') return [];
  const updates: Node[] = [];
  for (const route of routes) {
    if (route.language !== 'csharp') continue;
    const q = GROUP_ROUTE.exec(route.qualifiedName);
    if (!q) continue;
    const content = context.readFile(route.filePath);
    if (content && /\bRoutePrefix\s*(?:=>|=)\s*"/.test(content)) continue;
    const name = `${q[2]} ${joinCsPath(head.replace(/\/+$/, '') + '/' + q[1], q[3]!)}`;
    if (name !== route.name) updates.push({ ...route, name });
  }
  return updates;
}

/** Join a class-level [Route] prefix and an action's path into one normalized `/path`. */
function joinCsPath(prefix: string, sub: string): string {
  const parts = [prefix, sub].map((p) => p.replace(/^\/+|\/+$/g, '')).filter(Boolean);
  return '/' + parts.join('/');
}

/** Extract last identifier from an expression like `MyService.Handler` or `Handler`. */
function extractCSharpTailIdent(expr: string): string | null {
  const cleaned = expr.trim().replace(/\s+/g, '');
  const m = cleaned.match(/(?:\.|^)([A-Za-z_][A-Za-z0-9_]*)$/);
  return m ? m[1]! : null;
}

// Directory patterns
const CONTROLLER_DIRS = ['/Controllers/'];
const SERVICE_DIRS = ['/Services/', '/Service/', '/Application/'];
const REPO_DIRS = ['/Repositories/', '/Repository/', '/Data/', '/Infrastructure/'];
const MODEL_DIRS = ['/Models/', '/Model/', '/Entities/', '/Entity/', '/Domain/'];
const VIEWMODEL_DIRS = ['/ViewModels/', '/ViewModel/', '/DTOs/', '/Dto/'];

const CLASS_KINDS = new Set(['class']);
const SERVICE_KINDS = new Set(['class', 'interface']);

/** A framework name heuristic's pick (see name-heuristic.ts), preferring these folders. */
function resolveByNameAndKind(
  ref: UnresolvedRef,
  kinds: Set<string>,
  preferredDirPatterns: string[],
  context: ResolutionContext,
): string | null {
  const picked = pickByNameAndKind(ref, kinds, (f) => preferredDirPatterns.some((d) => f.includes(d)), context);
  const type = picked ? context.getNodeById?.(picked) : undefined;
  return type && !csharpTypeArityFits(type, ref, context) ? null : picked;
}
