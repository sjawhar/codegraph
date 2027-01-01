/**
 * Tauri IPC — the hop between a desktop app's web frontend and its Rust core.
 *
 * A Tauri app is two programs in one window: the page calls
 * `invoke('save_file', { path })` and the Rust `#[tauri::command] fn save_file`
 * answers, while the core sends `app.emit("saved", …)` back to a page that wrote
 * `listen('saved', …)`. Neither side names the other, and tree-sitter sees a
 * string and a function in two languages. The string is the evidence, as it is
 * for the cross-tier channels (`tier-synthesizer.ts`): this pass pairs the
 * literals and draws the hop the runtime makes.
 *
 * - **`tauri-command`** — the function a frontend call is written in → the Rust
 *   function that answers it. A command answers only if a handler list registers
 *   it (`generate_handler![…]`, tauri-specta's `collect_commands![…]`), so an
 *   `invoke` that names an unregistered function stays unlinked, as it fails at
 *   run time. tauri-specta's generated client needs nothing of its own when it
 *   is in the index: `commands.saveFile()` already reaches `bindings.ts`, whose
 *   body is an aliased `invoke('save_file')`. When it is not (a gitignored
 *   bindings file), the call is read by its camelCase name.
 * - **`tauri-event`** — an `emit` → the listeners of that event, in either
 *   language and between windows (`calls`), and a listener → the Rust struct
 *   deriving tauri-specta's `Event` (`references`), so a struct's callers list
 *   who subscribes. A typed `Struct { … }.emit(&app)` and an
 *   `events.struct.listen(…)` meet a raw `emit("struct")` / `listen('struct')`
 *   on the same wire name.
 *
 * A name is only as good as the app it is looked up in, so the table is per app:
 * a monorepo's two `greet`s stay apart, and a tie is nothing.
 */

import type { Edge, Language, Node } from '../types';
import type { QueryBuilder } from '../db/queries';
import type { ImportMapping, ResolutionContext } from './types';
import type { MaybeYield } from './cooperative-yield';
import { blankStringContents, stripCommentsForRegex } from './strip-comments';
import { resolveImportPath } from './import-resolver';
import { isTestPath } from '../search/query-utils';
import { HOLE, readStringAt } from './frameworks/expo-router';
import { FN_KINDS, enclosingFn, enclosingValue, makeLineAt } from './synth-utils';
import { TIER_CLIENT_TO_SERVER, TIER_SERVER_TO_CLIENT } from './tier-synthesizer';
import { jsCodeBindsName } from './name-matcher';
import { maxOf } from '../utils';
import { nodesNamed, nodesNamedIn } from './nodes-around';
import { contentClassMembers, TAURI_OPEN_LISTS } from './content-classes';
import { compareSynthesisPaths } from './event-emitter-synthesizer';
import type { ChannelEdge, ChannelSite, ChannelSitesOf } from './callback-synthesizer';

const FRONTEND_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte)$/;
export const TAURI_FILE = /(?:\.rs|\.(?:[cm]?[jt]sx?|vue|svelte))$/;
const FRONTEND_GATE = /invoke|listen|once|\bemit|\bcommands\b|\bevents\b|__TAURI/;
const RUST_GATE = /\btauri|generate_handler|collect_commands|\.\s*(?:emit|listen|once)/;

/** One command's platform variants: more than this and the name is not a command's. */
const MAX_VARIANTS = 6;

/** Above this many emitters or listeners, an event is too generic to read as a flow. */
const EVENT_FANOUT_CAP = 16;

const API_ROOT = '@tauri-apps/api';
const CORE_MODULES: ReadonlySet<string> = new Set([`${API_ROOT}/core`, `${API_ROOT}/tauri`, API_ROOT]);
const EVENT_MODULE = `${API_ROOT}/event`;
/** Modules whose handles (`getCurrentWindow()`, `appWindow`, …) have their own `listen` / `once` / `emit`. */
const HANDLE_MODULES: ReadonlySet<string> = new Set([`${API_ROOT}/window`, `${API_ROOT}/webviewWindow`, `${API_ROOT}/webview`]);

// =============================================================================
// Reading source
// =============================================================================

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const CLOSER: Readonly<Record<string, string>> = { '(': ')', '[': ']', '{': '}' };

/** Index of the bracket closing the one at `open`, over text with its strings blanked; -1 if none. */
function closeBracket(code: string, open: number): number {
  const stack = [CLOSER[code[open]!]!];
  for (let i = open + 1; i < code.length; i++) {
    const c = code[i]!;
    if (CLOSER[c]) stack.push(CLOSER[c]!);
    else if (c === stack[stack.length - 1]) {
      stack.pop();
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

/** Index of the bracket opening the one at `close`, over text with its strings blanked; -1 if none. */
function openBracket(code: string, close: number): number {
  const opener = code[close] === ')' ? '(' : code[close] === ']' ? '[' : '{';
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    const c = code[i];
    if (c === code[close]) depth++;
    else if (c === opener && --depth === 0) return i;
  }
  return -1;
}

/** The `[start, end)` spans of the arguments of the call whose `(` is at `open`, split at depth-0 commas. */
function argumentSpans(code: string, open: number): Array<[number, number]> {
  const close = closeBracket(code, open);
  if (close < 0) return [];
  const spans: Array<[number, number]> = [];
  let start = open + 1;
  for (let i = open + 1; i < close; i++) {
    const c = code[i]!;
    if (CLOSER[c]) {
      const end = closeBracket(code, i);
      if (end < 0) return spans;
      i = end;
    } else if (c === ',') {
      spans.push([start, i]);
      start = i + 1;
    }
  }
  if (code.slice(start, close).trim()) spans.push([start, close]);
  return spans;
}

/** Index of the first non-space at or after `i`. */
function skipSpace(s: string, i: number): number {
  while (i < s.length && /\s/.test(s[i]!)) i++;
  return i;
}

/** Past the `<…>` type arguments at `at`, an arrow's `>` not closing them; `at` when there are none. */
function skipTypeArguments(code: string, at: number): number {
  if (code[at] !== '<') return at;
  let depth = 0;
  const limit = Math.min(code.length, at + 40_000);
  for (let i = at; i < limit; i++) {
    const c = code[i];
    if (c === '<') depth++;
    else if (c === '>' && code[i - 1] !== '=' && --depth === 0) return skipSpace(code, i + 1);
  }
  return at;
}

// =============================================================================
// Names
// =============================================================================

/** The words of a Rust name, the way `heck` (tauri-specta's casing) splits them: `AIModelReady` → AI, Model, Ready. */
function words(name: string): string[] {
  return name.split('_').flatMap((part) => part.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z0-9]+|[0-9]+/g) ?? []);
}

/** `save_file` / `SaveFile` → `saveFile`. */
function toCamel(name: string): string {
  return words(name).map((w, i) => {
    const lower = w.toLowerCase();
    return i === 0 ? lower : lower.charAt(0).toUpperCase() + lower.slice(1);
  }).join('');
}

/** `SaveFile` → `save-file`: an event struct's name on the wire. */
function toKebab(name: string): string {
  return words(name).map((w) => w.toLowerCase()).join('-');
}

// =============================================================================
// The Rust side
// =============================================================================

export interface Command {
  /** One function, or one per platform: `#[cfg(target_os = "macos")] #[tauri::command] fn x` and its siblings. */
  nodes: Node[];
  /** Where it is wired in: `file:line`. */
  registeredAt: string;
}

/** A key with several answers is null: a tie links nothing. */
export type CommandTable = Map<string, Command | null>;

export interface TauriApp {
  /** The directory the app's code sits under; '' at the repository root. */
  root: string;
  commands: CommandTable;
  /** Every decorated function counts: a macro builds the handler list, so it can't be read. */
  openList: string | null;
}

export interface EventStruct {
  node: Node;
  /** The name on the wire. */
  event: string;
  scope: string | null;
}

export interface Endpoint {
  node: Node;
  event: string;
  file: string;
  line: number;
  column: number;
  rust: boolean;
  scope: string | null;
}

interface RustFile {
  file: string;
  source: string;
  /** Comments blanked, strings kept. */
  text: string;
  /** Comments and string contents blanked. */
  code: string;
  nodes: Node[];
  lineAt: (index: number) => number;
  offsetOfLine: (line: number) => number;
}

interface ListEntry {
  /** The path as written, with no turbofish: `cmd::save_file`. */
  segments: string[];
  line: number;
}

interface HandlerList {
  file: string;
  line: number;
  entries: ListEntry[];
  /** A `$…` metavariable in the list: the names are the macro's to fill in. */
  opaque: boolean;
  /** The plugin these commands are registered under, `plugin:<name>|<command>`. */
  plugin: string | null;
}

const HANDLER_LIST = /\b(?:generate_handler|collect_commands)\s*!\s*[[({]/g;
const PLUGIN_HEAD = /\bBuilder\s*(?:::\s*<[^;()]*>\s*)?::\s*(?:new\s*\(\s*(?:"([^"]+)"|([A-Z][A-Z0-9_]*))|default\s*\()|\.\s*plugin_name\s*\(\s*(?:"([^"]+)"|([A-Z][A-Z0-9_]*))/g;

/** Rust's own attributes and the usual tracing ones: none of them makes a function a command. */
const PLAIN_ATTRIBUTE = /^(?:cfg|cfg_attr|doc|allow|expect|warn|deny|forbid|inline|cold|must_use|deprecated|track_caller|test|ignore|no_mangle|rustfmt|clippy|instrument|tracing|specta|async_trait)\b/;

function readHandlerList(rust: RustFile, constant: ConstantLookup, at: number, open: number): HandlerList | null {
  const close = closeBracket(rust.code, open);
  if (close < 0) return null;
  const entries: ListEntry[] = [];
  let opaque = false;
  for (const [start, end] of argumentSpans(rust.code, open)) {
    // A `#[cfg(…)]` on an entry is the entry's business, not part of its name.
    const item = rust.code.slice(start, end).replace(/#\s*\[[^\]]*\]/g, ' ').trim();
    if (item.includes('$')) {
      opaque = true;
      continue;
    }
    const path = item.replace(/::\s*<[\s\S]*>$/, '').replace(/\s+/g, '');
    if (!/^[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*$/.test(path)) continue;
    const segments = path.split('::');
    const named = rust.code.indexOf(segments[segments.length - 1]!, end - item.length);
    entries.push({ segments, line: rust.lineAt(named >= start && named < end ? named : start) });
  }
  return { file: rust.file, line: rust.lineAt(at), entries, opaque, plugin: pluginOf(rust, constant, at) };
}

/** The plugin a handler list sits in: the nearest builder before it, when it names one. */
function pluginOf(rust: RustFile, constant: ConstantLookup, at: number): string | null {
  let plugin: string | null = null;
  for (const m of rust.text.matchAll(PLUGIN_HEAD)) {
    if (m.index! >= at) break;
    const literal = m[1] ?? m[3];
    const name = m[2] ?? m[4];
    plugin = literal ?? (name ? constant(name) ?? null : null);
  }
  return plugin;
}

/** The attributes written on and directly above the line a function starts on. */
function attributesAbove(lines: readonly string[], startLine: number): string[] {
  const out: string[] = [lines[startLine - 1]?.trim() ?? ''];
  for (let i = startLine - 2; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line || line.startsWith('//')) continue;
    if (line.startsWith('#[') || line.endsWith(']') || line.endsWith(',') || line.endsWith('(')) {
      out.push(line);
      if (out.length > 16) break;
      continue;
    }
    break;
  }
  return out;
}

/**
 * Whether an attribute made this function a command. `generate_handler!` reads
 * what an attribute macro generates, so a plain function can't be registered:
 * a namesake of a list's entry that has none is some other function, the entry
 * being an external crate's. `#[tauri::command]` is on the node; `#[command]`
 * (with `use tauri::command`) and a project's own macro around it
 * (GitButler's `#[but_api]`) are read from the lines above it.
 */
function isCommandFunction(node: Node, ctx: ResolutionContext): boolean {
  return attributeNames(node, ctx).some((name) => !PLAIN_ATTRIBUTE.test(name));
}

/** The stricter reading, for a list nothing can be checked against: Tauri's own attribute. */
function isDeclaredCommand(node: Node, ctx: ResolutionContext): boolean {
  return attributeNames(node, ctx).some((name) => name === 'command' || name === 'tauri::command');
}

function attributeNames(node: Node, ctx: ResolutionContext): string[] {
  if (node.decorators?.includes('tauri::command')) return ['tauri::command'];
  const lines = ctx.getFileLines?.(node.filePath) ?? ctx.readFile(node.filePath)?.split('\n');
  if (!lines) return [];
  return attributesAbove(lines, node.startLine).flatMap((line) => {
    const name = /^#\[\s*([A-Za-z_][\w:]*)/.exec(line)?.[1];
    return name ? [name] : [];
  });
}

/**
 * The names a Rust file answers to in a path: its crate and its modules.
 * `crates/my-api/src/cmd/network.rs` → my_api, cmd, network.
 */
function moduleNames(file: string): Set<string> {
  const parts = file.replace(/\.rs$/, '').split('/');
  const src = parts.lastIndexOf('src');
  const names = src >= 0 ? parts.slice(Math.max(0, src - 1)).filter((_, i) => i !== 1 || src === 0) : parts.slice(-1);
  return new Set(names.map((n) => n.replace(/-/g, '_')));
}

/** How many segments of a registered path name `node`'s crate or modules: a module re-exported from its parent still counts its parent. */
function pathScore(segments: readonly string[], node: Node): number {
  const names = moduleNames(node.filePath);
  return segments.slice(0, -1).filter((s) => names.has(s)).length;
}

/** Where a crate starts: the nearest directory above `file` holding a `Cargo.toml`; '' when none does. */
function crateRoot(env: TauriEnv, file: string): string {
  return crateDir(env, parentDir(file));
}

function crateDir(env: TauriEnv, dir: string): string {
  return env.memo(env.caches.crates, dir, () =>
    env.ctx.fileExists(dir ? `${dir}/Cargo.toml` : 'Cargo.toml') ? dir : dir === '' ? '' : crateDir(env, parentDir(dir)));
}

/** The directory `path` is in: '' for a path at the root. */
function parentDir(path: string): string {
  const at = path.lastIndexOf('/');
  return at < 0 ? '' : path.slice(0, at);
}

/** The directory above a `src-tauri` folder, the frontend's root by convention; null outside one. */
function conventionalRoot(file: string): string | null {
  const at = file.startsWith('src-tauri/') ? 0 : file.indexOf('/src-tauri/');
  if (at < 0) return null;
  return file.slice(0, at);
}

function isWithin(file: string, root: string): boolean {
  return root === '' || file.startsWith(`${root}/`);
}

function addCommand(table: CommandTable, key: string, command: Command): void {
  const known = table.get(key);
  if (known === undefined) table.set(key, command);
  else if (known !== null && !sameNodes(known.nodes, command.nodes)) table.set(key, null);
}

function sameNodes(a: readonly Node[], b: readonly Node[]): boolean {
  return a.length === b.length && a.every((n) => b.some((m) => m.id === n.id));
}

/**
 * The functions a list entry names. A name a list holds once can still be
 * several functions, a platform's each behind its own `#[cfg]` or module, and
 * every one of them is that command on its platform; a path that tells them
 * apart decides. Too many is a name, not a command.
 */
function commandsFor(env: TauriEnv, entry: { readonly segments: readonly string[] }, listFile: string): Node[] {
  const { ctx } = env;
  const name = entry.segments[entry.segments.length - 1]!;
  const named = ctx.getNodesByName(name).filter((n) => n.language === 'rust' && n.kind === 'function' && !isTestPath(n.filePath));
  let candidates = named.filter((n) => isCommandFunction(n, ctx));
  if (candidates.length > 1) {
    const scope = (file: string): string => conventionalRoot(file) ?? crateRoot(env, file);
    const own = scope(listFile);
    const sameScope = candidates.filter((n) => scope(n.filePath) === own);
    if (sameScope.length > 0) candidates = sameScope;
  }
  if (candidates.length > 1) {
    const scores = candidates.map((n) => pathScore(entry.segments, n));
    const best = maxOf(scores);
    candidates = candidates.filter((_, i) => scores[i] === best);
  }
  return candidates.length <= MAX_VARIANTS ? candidates : [];
}

type ConstantLookup = (name: string) => string | null | undefined;
type Memo = <V>(cache: Map<string, V>, key: string, run: () => V) => V;

export function tauriEnv(ctx: ResolutionContext, memo: Memo = memoValue) {
  return {
    ctx, memo,
    caches: {
      rust: new Map<string, RustFile | null>(),
      constants: new Map<string, string | null>(),
      srcTauri: new Map<string, boolean>(),
      scopes: new Map<string, string | null>(),
      crates: new Map<string, string>(),
      lists: new Map<string, HandlerList[]>(),
      structsOfFile: new Map<string, EventStruct[]>(),
      structsByType: new Map<string, EventStruct[]>(),
      structsByCamel: new Map<string, EventStruct[]>(),
      fronts: new Map<string, TauriFront | null>(),
      forwarderNames: new Map<string, boolean>(),
      forwardsIn: new Map<string, boolean>(),
    },
  };
}

export type TauriEnv = ReturnType<typeof tauriEnv>;

function memoValue<V>(cache: Map<string, V>, key: string, run: () => V): V {
  if (cache.has(key)) return cache.get(key)!;
  const value = run();
  cache.set(key, value);
  return value;
}

function gatedRust(env: TauriEnv, file: string): RustFile | null {
  return env.memo(env.caches.rust, file, () => {
    if (isTestPath(file)) return null;
    const source = env.ctx.readFile(file);
    return source && RUST_GATE.test(source) ? readRustFile(file, source, env.ctx) : null;
  });
}

function rustNodeFiles(nodes: readonly Node[]): string[] {
  return [...new Set(nodes.filter((node) => node.language === 'rust' && !isTestPath(node.filePath))
    .map((node) => node.filePath))].sort(compareSynthesisPaths);
}

function rustConstant(env: TauriEnv, name: string): string | null {
  return env.memo(env.caches.constants, name, () => {
    let value: string | undefined;
    for (const file of rustNodeFiles(env.ctx.getNodesByName(name))) {
      const rust = gatedRust(env, file);
      if (!rust) continue;
      for (const match of rust.text.matchAll(STR_CONST)) {
        if (match[1] !== name) continue;
        if (value !== undefined && value !== match[2]) return null;
        value = match[2];
      }
    }
    return value ?? null;
  });
}

function hasSrcTauri(env: TauriEnv, dir: string): boolean {
  return env.memo(env.caches.srcTauri, dir, () => env.ctx.fileExists(dir ? `${dir}/src-tauri` : 'src-tauri'));
}

function scopeOf(env: TauriEnv, file: string): string | null {
  return scopeOfDir(env, parentDir(file));
}

function scopeOfDir(env: TauriEnv, dir: string): string | null {
  return env.memo(env.caches.scopes, dir, () =>
    hasSrcTauri(env, dir) ? dir : dir === '' ? null : scopeOfDir(env, parentDir(dir)));
}

function handlerLists(env: TauriEnv, file: string): HandlerList[] {
  return env.memo(env.caches.lists, file, () => {
    const rust = gatedRust(env, file);
    if (!rust) return [];
    const lists: HandlerList[] = [];
    for (const m of rust.code.matchAll(HANDLER_LIST)) {
      const list = readHandlerList(rust, (name) => rustConstant(env, name), m.index!, m.index! + m[0].length - 1);
      if (list) lists.push(list);
    }
    return lists;
  });
}

function sameScope(a: string | null, b: string | null): boolean {
  return a === null || b === null || a === b;
}

/** The struct of the file's own app, else one no app holds. */
function structInScope(found: readonly EventStruct[] | undefined, scope: string | null): EventStruct | null {
  return found?.find((s) => s.scope === scope) ?? found?.find((s) => sameScope(s.scope, scope)) ?? null;
}

/** `const NAME: &str = "value";` across the Rust files; a name given two values is null. */
const STR_CONST = /\b(?:const|static)\s+([A-Z][A-Z0-9_]*)\s*:\s*&\s*(?:'static\s+)?str\s*=\s*"([^"\n]*)"/g;

const EVENT_DERIVE = /#\s*\[\s*derive\s*\(([^)]*)\)\s*\]/g;
const EVENT_ITEM = /^(?:\s*#\s*\[(?:[^\]]|\][^\s])*\])*\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:struct|enum)\s+([A-Za-z_]\w*)/;
const EVENT_RENAME = /#\s*\[\s*tauri_specta\s*\(\s*event_name\s*=\s*"([^"]+)"\s*\)\s*\]/;

const EMIT_CALL = /\.\s*(emit(?:_str|_all|_to|_str_to|_filter|_str_filter|_and_trigger)?)\s*(?:::\s*<[^()]*>\s*)?\(/g;
const LISTEN_CALL = /\.\s*(?:listen|once)(?:_any|_global)?\s*(?:::\s*<[^()]*>\s*)?\(/g;
/** tauri-specta's typed form: `Saved::listen(app, |e| …)`. */
const TYPED_LISTEN_CALL = /\b([A-Z]\w*)\s*::\s*(?:listen|once)(?:_any)?\s*\(/g;

/** The string a Rust argument is: a literal, or a `&str` constant. */
function rustStringAt(rust: RustFile, span: [number, number] | undefined, constant: ConstantLookup): string | null {
  if (!span) return null;
  const raw = rust.text.slice(span[0], span[1]).trim();
  const literal = /^&?"([^"\\]*)"$/.exec(raw);
  if (literal) return literal[1]!;
  const name = /^(?:[a-z_]\w*::)*([A-Z][A-Z0-9_]*)$/.exec(raw)?.[1];
  return name ? constant(name) ?? null : null;
}

/** The last segment of the path ending at `end` that names a type: `events::Saved` → `Saved`. */
function typeAt(code: string, end: number): string | null {
  const head = /(?:[A-Za-z_]\w*\s*::\s*)*[A-Za-z_]\w*\s*$/.exec(code.slice(Math.max(0, end - 200), end + 1));
  if (!head) return null;
  const segments = head[0].split('::').map((s) => s.trim());
  for (let i = segments.length - 1; i >= 0; i--) if (/^[A-Z]/.test(segments[i]!)) return segments[i]!;
  return null;
}

/** The type `x` was given in the function around `at`: `let x = Saved { … }`, `let x: Saved`, `x: &Saved`. */
function localType(code: string, name: string, from: number, at: number): string | null {
  const n = escapeRe(name);
  const pattern = new RegExp(
    `\\blet\\s+(?:mut\\s+)?${n}\\s*(?::\\s*&?\\s*(?:[a-z_]\\w*::)*([A-Z]\\w*)[^=;]*)?=\\s*&?\\s*(?:[a-z_]\\w*::)*([A-Z]\\w*)|\\b${n}\\s*:\\s*&?\\s*(?:[a-z_]\\w*::)*([A-Z]\\w*)`,
    'g'
  );
  const body = code.slice(from, at);
  let found: string | null = null;
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(body)) !== null) found = m[1] ?? m[2] ?? m[3] ?? found;
  return found;
}

/**
 * The type a `<receiver>.emit(…)` is called on, read back from its `.`:
 * `Saved`, `Saved { … }`, `(Saved { … })`, `Saved(…)`, `Saved::new(…)`, or a
 * local one of those was put in.
 */
function receiverType(code: string, dot: number, functionStart: number): string | null {
  let i = dot - 1;
  while (i >= 0 && /\s/.test(code[i]!)) i--;
  if (i < 0) return null;
  const c = code[i]!;
  if (c === ')' || c === '}') {
    const open = openBracket(code, i);
    if (open < 0) return null;
    let before = open - 1;
    while (before >= 0 && /\s/.test(code[before]!)) before--;
    if (before >= 0 && /\w/.test(code[before]!)) return typeAt(code, before);
    // `(Saved { … })`: the parentheses only wrap it.
    return /^\s*&?\s*(?:[a-z_]\w*::)*([A-Z]\w*)/.exec(code.slice(open + 1, i))?.[1] ?? null;
  }
  if (!/\w/.test(c)) return null;
  const word = /[A-Za-z_]\w*$/.exec(code.slice(Math.max(0, i - 120), i + 1))?.[0];
  if (!word) return null;
  if (/^[A-Z]/.test(word)) return word;
  return localType(code, word, functionStart, i);
}

function ownerOf(nodes: readonly Node[], line: number, column: number): Node | null {
  let best: Node | null = null;
  for (const n of nodes) {
    if (!FN_KINDS.has(n.kind) || n.startLine > line || n.endLine < line) continue;
    if ((n.startLine === line && n.startColumn > column) || (n.endLine === line && n.endColumn <= column)) continue;
    if (!best || n.startLine > best.startLine || (n.startLine === best.startLine && n.startColumn >= best.startColumn)) best = n;
  }
  return best ?? enclosingValue(nodes, line) ?? nodes.find((n) => n.kind === 'file') ?? null;
}

function columnAt(text: string, index: number): number {
  return index - (text.lastIndexOf('\n', index - 1) + 1);
}

/** The offset a 1-based line starts at, from an index of line starts built on first use. */
function makeOffsetOfLine(source: string): (line: number) => number {
  let starts: number[] | null = null;
  return (line: number) => {
    if (!starts) {
      starts = [0];
      for (let i = source.indexOf('\n'); i !== -1; i = source.indexOf('\n', i + 1)) starts.push(i + 1);
    }
    return starts[Math.min(line, starts.length) - 1] ?? 0;
  };
}

function readRustFile(file: string, source: string, ctx: ResolutionContext): RustFile {
  const text = stripCommentsForRegex(source, 'rust');
  return {
    file, source, text, code: blankStringContents(text), nodes: ctx.getNodesInFile(file),
    lineAt: makeLineAt(source, 1), offsetOfLine: makeOffsetOfLine(source),
  };
}

function readEventStructs(rust: RustFile, scope: string | null): EventStruct[] {
  const structs: EventStruct[] = [];
  EVENT_DERIVE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = EVENT_DERIVE.exec(rust.code)) !== null) {
    if (!/\bEvent\b/.test(m[1]!)) continue;
    const item = EVENT_ITEM.exec(rust.code.slice(m.index + m[0].length, m.index + m[0].length + 4000));
    if (!item) continue;
    const name = item[1]!;
    const node = rust.nodes.find((n) => n.name === name && (n.kind === 'struct' || n.kind === 'enum'));
    if (!node) continue;
    const span = rust.text.slice(Math.max(0, m.index - 400), m.index + m[0].length + item[0].length);
    const event = EVENT_RENAME.exec(span.slice(span.lastIndexOf('}') + 1))?.[1] ?? toKebab(name);
    structs.push({ node, event, scope });
  }
  return structs;
}

function structsOfFile(env: TauriEnv, file: string): EventStruct[] {
  return env.memo(env.caches.structsOfFile, file, () => {
    const rust = gatedRust(env, file);
    return rust?.source.includes('tauri_specta') ? readEventStructs(rust, scopeOf(env, file)) : [];
  });
}

function eventType(node: Node): boolean {
  return node.kind === 'struct' || node.kind === 'enum';
}

function structsByType(env: TauriEnv, name: string): EventStruct[] {
  return env.memo(env.caches.structsByType, name, () =>
    rustNodeFiles(env.ctx.getNodesByName(name).filter(eventType))
      .flatMap((file) => structsOfFile(env, file).filter((item) => item.node.name === name)));
}

function structsByCamel(env: TauriEnv, camel: string): EventStruct[] {
  return env.memo(env.caches.structsByCamel, camel, () => {
    const names = new Set([camel.toLowerCase(), words(camel).join('_').toLowerCase()]);
    const nodes = [...names].flatMap((name) => env.ctx.getNodesByLowerName(name)).filter(eventType);
    return rustNodeFiles(nodes).flatMap((file) => structsOfFile(env, file).filter((item) => toCamel(item.node.name) === camel));
  });
}

function readEmitters(rust: RustFile, env: TauriEnv, emit: (end: Endpoint) => void): void {
  const constant = (name: string) => rustConstant(env, name);
  EMIT_CALL.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = EMIT_CALL.exec(rust.code)) !== null) {
    const open = m.index + m[0].length - 1;
    const spans = argumentSpans(rust.code, open);
    const line = rust.lineAt(m.index);
    const column = columnAt(rust.source, m.index);
    const owner = enclosingFn(rust.nodes, line);
    if (!owner) continue;
    // `app.emit_to("main", "saved", payload)` names its target first, and a typed
    // `Saved { … }.emit_to(&app, "main")` has no event among its arguments.
    const targeted = /_to$/.test(m[1]!);
    let event = targeted && spans.length < 3 ? null : rustStringAt(rust, spans[targeted ? 1 : 0], constant);
    if (event === null) {
      const type = receiverType(rust.code, m.index, rust.offsetOfLine(owner.startLine));
      event = type ? structInScope(structsByType(env, type), scopeOf(env, rust.file))?.event ?? null : null;
    }
    if (event !== null) emit({ node: owner, event, file: rust.file, line, column, rust: true, scope: scopeOf(env, rust.file) });
  }
}

function readListeners(rust: RustFile, env: TauriEnv, listen: (end: Endpoint) => void): void {
  const constant = (name: string) => rustConstant(env, name);
  LISTEN_CALL.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = LISTEN_CALL.exec(rust.code)) !== null) {
    const open = m.index + m[0].length - 1;
    const spans = argumentSpans(rust.code, open);
    const event = rustStringAt(rust, spans[0], constant);
    if (event === null) continue;
    const line = rust.lineAt(m.index);
    const owner = enclosingFn(rust.nodes, line);
    if (owner) listen({ node: owner, event, file: rust.file, line, column: columnAt(rust.source, m.index), rust: true, scope: scopeOf(env, rust.file) });
  }
  TYPED_LISTEN_CALL.lastIndex = 0;
  while ((m = TYPED_LISTEN_CALL.exec(rust.code)) !== null) {
    const event = structInScope(structsByType(env, m[1]!), scopeOf(env, rust.file))?.event;
    const line = rust.lineAt(m.index);
    const owner = event ? enclosingFn(rust.nodes, line) : null;
    if (event && owner) listen({ node: owner, event, file: rust.file, line, column: columnAt(rust.source, m.index), rust: true, scope: scopeOf(env, rust.file) });
  }
}

// =============================================================================
// The frontend
// =============================================================================

export interface FrontFile {
  file: string;
  /** Comments blanked, strings kept. */
  text: string;
  /** Comments and string contents blanked. */
  code: string;
  nodes: Node[];
  lineAt: (index: number) => number;
  offsetOfLine: (line: number) => number;
}

export interface FrontScan {
  front: FrontFile;
  imports: readonly ImportMapping[];
  language: Language;
  bindings: FrontBindings;
}

interface CallSite {
  /** Offset of the callee's first character. */
  at: number;
  /** Offset of its `(`. */
  open: number;
}

/** Every call of the callee `pattern` matches, from where the match ends; type arguments are skipped. */
function callsOf(front: FrontFile, pattern: RegExp): CallSite[] {
  const sites: CallSite[] = [];
  pattern.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(front.code)) !== null) {
    const open = skipTypeArguments(front.code, skipSpace(front.code, m.index + m[0].length));
    if (front.code[open] === '(') sites.push({ at: m.index, open });
  }
  return sites;
}

/** What a JS argument is known to say: a literal with no holes, or a same-file constant holding one. */
function jsStringAt(front: FrontFile, span: [number, number] | undefined): string | null {
  if (!span) return null;
  const at = skipSpace(front.text, span[0]);
  const c = front.text[at];
  if (c === '"' || c === "'" || c === '`') {
    const value = readStringAt(front.text, at);
    if (value === null || value.includes(HOLE)) return null;
    // The whole argument, not the head of a concatenation.
    return front.text.slice(at, span[1]).trim().length === closedLength(front.text, at) ? value : null;
  }
  const name = /^[A-Za-z_$][\w$]*$/.exec(front.text.slice(span[0], span[1]).trim())?.[0];
  if (!name) return null;
  const constant = new RegExp(`\\bconst\\s+${escapeRe(name)}\\s*(?::[^=\\n]*)?=\\s*(['"\`])([^'"\`\\n$]*)\\1`).exec(front.text);
  if (!constant) return null;
  // Another function's local is not this argument.
  const declaredIn = ownerAt(front, constant.index);
  const local = declaredIn?.kind === 'function' || declaredIn?.kind === 'method';
  return local && declaredIn !== ownerAt(front, span[0]) ? null : constant[2]!;
}

function ownerAt(front: FrontFile, offset: number): Node | null {
  return ownerOf(front.nodes, front.lineAt(offset), columnAt(front.text, offset));
}

/** The length of the string literal at `at`, its quotes included. */
function closedLength(text: string, at: number): number {
  const q = text[at];
  for (let i = at + 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === q) return i - at + 1;
  }
  return text.length - at;
}

/** A relative or aliased specifier, never a package from npm: a project's own bindings file. */
const PROJECT_SPECIFIER = /^(?:\.{1,2}\/|[~@]\/|#\/|[#$]\w)/;

export interface FrontBindings {
  /** Local names of Tauri's `invoke`. */
  invoke: Set<string>;
  /** Local names of a namespace holding `invoke`: `core.invoke(…)`. */
  invokeHolders: Set<string>;
  listen: Set<string>;
  emit: Set<string>;
  /** The names in `emit` that are `emitTo(target, 'x', payload)`. */
  emitTo: Set<string>;
  /** Names bound by `const { invoke } = await import(…)`: a local that is the binding, not a shadow of it. */
  dynamic: Set<string>;
  /** Local names of a namespace holding `listen` / `once` / `emit`: `event.listen(…)`. */
  eventHolders: Set<string>;
  /** The file holds a window or webview handle: `appWindow.listen('x', …)`. */
  handles: boolean;
  /** tauri-specta's `commands`, its module not in the index. */
  typedCommands: Set<string>;
  /** tauri-specta's `events`. */
  typedEvents: Set<string>;
}

const GLOBAL_API = String.raw`(?:window\s*\.\s*)?__TAURI(?:_INTERNALS)?__`;
const GLOBAL_INVOKE = new RegExp(String.raw`(?<![\w$.])${GLOBAL_API}\s*\.\s*(?:(?:core|tauri)\s*\.\s*)?invoke\b`, 'g');
const GLOBAL_INVOKE_BINDING = new RegExp(
  String.raw`\b(?:const|let|var)\s*(?:\{[^}]*?\binvoke\b(?:\s*:\s*([\w$]+))?[^}]*\}\s*=\s*${GLOBAL_API}(?:\s*\.\s*(?:core|tauri))?\b|([\w$]+)\s*=\s*${GLOBAL_API}(?:\s*\.\s*(?:core|tauri))?\s*\.\s*invoke\b)`,
  'g'
);
const DYNAMIC_IMPORT = /\{([^{}]*)\}\s*=\s*await\s+import\(\s*['"](@tauri-apps\/api[^'"]*)['"]\s*\)/g;
const GLOBAL_EVENT_BINDING = new RegExp(
  String.raw`\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*${GLOBAL_API}\s*\.\s*event\b`,
  'g'
);

function readBindings(front: FrontFile, imports: readonly ImportMapping[], language: Language, ctx: ResolutionContext): FrontBindings {
  const b: FrontBindings = {
    invoke: new Set(), invokeHolders: new Set(), listen: new Set(), emit: new Set(), emitTo: new Set(), dynamic: new Set(), eventHolders: new Set(),
    handles: false, typedCommands: new Set(), typedEvents: new Set(),
  };
  const dynamic: ImportMapping[] = [];
  for (const m of front.text.matchAll(DYNAMIC_IMPORT)) {
    for (const part of m[1]!.split(',')) {
      const [name, local] = part.split(':').map((p) => p.trim());
      if (!name) continue;
      dynamic.push({ localName: local || name, exportedName: name, source: m[2]!, isDefault: false, isNamespace: false });
      b.dynamic.add(local || name);
    }
  }
  for (const m of [...imports, ...dynamic]) {
    if (m.source === API_ROOT && m.exportedName === 'tauri') b.invokeHolders.add(m.localName);
    else if (m.source === API_ROOT && m.exportedName === 'event') b.eventHolders.add(m.localName);
    else if (CORE_MODULES.has(m.source)) {
      if (m.isNamespace) b.invokeHolders.add(m.localName);
      else if (m.exportedName === 'invoke') b.invoke.add(m.localName);
    } else if (m.source === EVENT_MODULE) {
      if (m.isNamespace) b.eventHolders.add(m.localName);
      else if (m.exportedName === 'listen' || m.exportedName === 'once') b.listen.add(m.localName);
      else if (m.exportedName === 'emit' || m.exportedName === 'emitTo') {
        b.emit.add(m.localName);
        if (m.exportedName === 'emitTo') b.emitTo.add(m.localName);
      }
    } else if (HANDLE_MODULES.has(m.source)) b.handles = true;
    else if (m.exportedName === 'commands') {
      if (PROJECT_SPECIFIER.test(m.source) && resolveImportPath(m.source, front.file, language, ctx) === null) b.typedCommands.add(m.localName);
    } else if (m.exportedName === 'events') {
      if (PROJECT_SPECIFIER.test(m.source) || resolveImportPath(m.source, front.file, language, ctx) !== null) b.typedEvents.add(m.localName);
    }
  }
  GLOBAL_INVOKE_BINDING.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = GLOBAL_INVOKE_BINDING.exec(front.code)) !== null) b.invoke.add(m[1] ?? m[2] ?? 'invoke');
  GLOBAL_EVENT_BINDING.lastIndex = 0;
  while ((m = GLOBAL_EVENT_BINDING.exec(front.code)) !== null) {
    for (const part of m[1]!.split(',')) {
      const [name, local] = part.split(':').map((s) => s.trim());
      if (name === 'listen' || name === 'once') b.listen.add(local || name);
      else if (name === 'emit' || name === 'emitTo') {
        b.emit.add(local || name);
        if (name === 'emitTo') b.emitTo.add(local || name);
      }
    }
  }
  return b;
}

/** Whether a local or parameter hides the imported name at the call. */
function shadowed(name: string, owner: Node, front: FrontFile, line: number, column: number, ctx: ResolutionContext): boolean {
  if (owner.kind !== 'function' && owner.kind !== 'method') return false;
  if (jsCodeBindsName(name, owner, front.file, line, ctx)) return true;
  // Destructured, which that check leaves alone: `const { invoke } = api`, `({ invoke }) => …`.
  // Where the first such binding in the function ends is read once for the
  // function and the name: a call is shadowed when it stands after that. The
  // pattern reads on from a bracket to the first mention of the name, so the
  // first match is the one that ends soonest, and a call starts a word, so no
  // match ends at it. Tried on the code before each call, a function of some
  // thousand `invoke` calls read itself that many times.
  let ends = DESTRUCTURED_ENDS.get(front);
  if (!ends) DESTRUCTURED_ENDS.set(front, (ends = new Map()));
  const key = `${owner.id}\0${name}`;
  const from = front.offsetOfLine(owner.startLine) + owner.startColumn;
  let end = ends.get(key);
  if (end === undefined) {
    // Through the function's last line: the start of the line after it, or the end of the code when it has none.
    const lastLine = owner.endLine ?? owner.startLine;
    const after = front.offsetOfLine(lastLine + 1);
    const stop = after > front.offsetOfLine(lastLine) ? after : front.code.length;
    const n = escapeRe(name);
    const found = new RegExp(`(?:\\b(?:const|let|var)\\s*|\\(\\s*)[{[][^=;(){}]*?(?<![\\w$:.])${n}(?![\\w$])`)
      .exec(front.code.slice(from, stop));
    end = found ? from + found.index + found[0].length : Infinity;
    ends.set(key, end);
  }
  return end <= front.offsetOfLine(line) + column;
}

/** Per front-end file read: by function and name, where the first destructured binding of the name in the function ends (Infinity for none). */
const DESTRUCTURED_ENDS = new WeakMap<FrontFile, Map<string, number>>();

/** The node a JS handler argument names, else the function the listener is written in. */
function handlerOf(front: FrontFile, span: [number, number] | undefined, imports: readonly ImportMapping[], language: Language, owner: Node, ctx: ResolutionContext): Node {
  if (!span) return owner;
  const name = /^(?:this\s*\.\s*)?([A-Za-z_$][\w$]*)$/.exec(front.text.slice(span[0], span[1]).trim())?.[1];
  if (!name) return owner;
  const here = front.nodes.find((n) => n.name === name && FN_KINDS.has(n.kind));
  if (here) return here;
  const imported = imports.find((m) => m.localName === name);
  if (!imported) return owner;
  const path = resolveImportPath(imported.source, front.file, language, ctx);
  if (!path) return owner;
  return nodesNamed(ctx, path, imported.exportedName).find((n) => n.name === imported.exportedName && FN_KINDS.has(n.kind)) ?? owner;
}

/** Fixed-width site groups preserve the pass's Rust and frontend order across files. */
const SITE_GROUP = 2 ** 32;
const EDGE_PHASE = 2 ** 36;

type Position = { owner: Node; line: number; column: number };

export type TauriSite = ChannelSite & (
  | (Position & { kind: 'call'; command: string; callee: string })
  | { kind: 'register'; entry: { segments: readonly string[]; line: number }; plugin: string | null }
  | { kind: 'struct'; struct: EventStruct }
  | { kind: 'emit'; end: Endpoint }
  | { kind: 'listen'; end: Endpoint; subscriber: Position | null }
);

function commandEdge(site: Extract<TauriSite, { kind: 'call' }>, command: Command, target: Node): Edge {
  return {
    source: site.owner.id,
    target: target.id,
    kind: 'calls',
    line: site.line,
    column: site.column,
    provenance: 'heuristic',
    metadata: {
      synthesizedBy: 'tauri-command',
      channel: 'ipc',
      tier: TIER_CLIENT_TO_SERVER,
      callee: site.callee,
      command: site.command,
      registeredAt: command.registeredAt,
    },
  };
}

/** A callee's bare name, not a member of something else. */
function bareCallee(name: string): RegExp {
  return new RegExp(`(?<![\\w$.])${escapeRe(name)}(?![\\w$])`, 'g');
}

/** The first parameter `node` declares, read from its head. */
function firstParameter(front: FrontFile, node: Node): string | null {
  const start = front.offsetOfLine(node.startLine) + node.startColumn;
  const head = front.code.slice(start, start + 600);
  return /^[^(]*\(\s*([A-Za-z_$][\w$]*)/.exec(head)?.[1] ?? null;
}

interface TauriFront {
  scan: FrontScan;
  gated: boolean;
  aliases: ReadonlyMap<string, readonly string[]>;
  stringConstants: ReadonlySet<string>;
  invokeSites: ReadonlySet<number>;
}

function invokeHolder(holder: string): RegExp {
  return new RegExp(`(?<![\\w$.])${escapeRe(holder)}\\s*\\.\\s*invoke(?![\\w$])`, 'g');
}

function frontScan(env: TauriEnv, file: string): TauriFront | null {
  return env.memo(env.caches.fronts, file, () => {
    if (isTestPath(file)) return null;
    const source = env.ctx.readFile(file);
    if (!source) return null;
    const gated = FRONTEND_GATE.test(source);
    if (!gated && !/\(\s*['"`]|\bconst\s+[\w$]+\s*(?::[^=\n]*)?=\s*['"`]/.test(source)) return null;
    const text = stripCommentsForRegex(source, 'typescript');
    const language = languageOf(file);
    const imports = env.ctx.getImportMappings(file, language);
    const front = {
      file, text, code: blankStringContents(text), nodes: env.ctx.getNodesInFile(file),
      lineAt: makeLineAt(source, 1), offsetOfLine: makeOffsetOfLine(source),
    };
    const bindings = readBindings(front, imports, language, env.ctx);
    const aliases = new Map<string, string[]>();
    const invokeSites = new Set<number>();
    if (gated) {
      for (const m of front.code.matchAll(/(?:^|[\s;{])([A-Za-z_$][\w$]*)\s*(?::[^=;\n]*)?=\s*([A-Za-z_$][\w$]*)\s*(?=[;\n])/g)) {
        const known = aliases.get(m[1]!);
        if (known) known.push(m[2]!);
        else aliases.set(m[1]!, [m[2]!]);
      }
      const callees = [...[...bindings.invoke].map(bareCallee), ...[...bindings.invokeHolders].map(invokeHolder), GLOBAL_INVOKE];
      for (const callee of callees) for (const call of callsOf(front, callee)) invokeSites.add(call.open);
    }
    const stringConstants = new Set([...text.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]*)?=\s*['"`]/g)].map((m) => m[1]!));
    return { scan: { front, imports, language, bindings }, gated, aliases, stringConstants, invokeSites };
  });
}

const FORWARDER_DEPTH = 3;

interface NamedCall extends CallSite {
  name: string;
  member: boolean;
}

function* namedCalls(code: string, start = 0, end = code.length): IterableIterator<NamedCall> {
  const names = /(\.\s*)?(?<![\w$])([A-Za-z_$][\w$]*)/g;
  names.lastIndex = start;
  let m: RegExpExecArray | null;
  while ((m = names.exec(code)) !== null && m.index < end) {
    const open = skipTypeArguments(code, skipSpace(code, names.lastIndex));
    if (code[open] === '(') yield { at: m.index, open, name: m[2]!, member: m[1] !== undefined };
  }
}

function isForwarderName(env: TauriEnv, name: string, depth: number): boolean {
  if (depth === 0) return false;
  return env.memo(env.caches.forwarderNames, `${depth}:${name}`, () =>
    env.ctx.getNodesByName(name).some((node) => FRONTEND_FILE.test(node.filePath) && forwardsIn(env, node.filePath, name, depth)));
}

function forwardsIn(env: TauriEnv, file: string, name: string, depth: number): boolean {
  if (depth === 0) return false;
  return env.memo(env.caches.forwardsIn, `${depth}:${file}\0${name}`, () => {
    const front = frontScan(env, file);
    if (!front?.gated) return false;
    return nodesNamedIn(front.scan.front.nodes, name).some((node) => node.name === name && name !== '<anonymous>' &&
      (node.kind === 'function' || node.kind === 'method') && forwarderBody(env, front, node, depth)) ||
      (front.aliases.get(name)?.some((alias) => forwardsIn(env, file, alias, depth - 1)) ?? false);
  });
}

function importedForwarder(env: TauriEnv, scan: FrontScan, name: string, depth: number): ImportMapping | undefined {
  return scan.imports.find((mapping) => mapping.localName === name && isForwarderName(env, mapping.exportedName, depth) &&
    resolveImportPath(mapping.source, scan.front.file, scan.language, env.ctx) !== null);
}

function forwarderBody(env: TauriEnv, prepared: TauriFront, node: Node, depth: number): boolean {
  const { scan, invokeSites } = prepared;
  const { front } = scan;
  const parameter = firstParameter(front, node);
  if (!parameter) return false;
  const start = front.offsetOfLine(node.startLine) + node.startColumn;
  const end = front.offsetOfLine(node.endLine) + node.endColumn;
  for (const call of namedCalls(front.code, start, end)) {
    const span = argumentSpans(front.code, call.open)[0];
    if (!span || front.code.slice(span[0], span[1]).trim() !== parameter || ownerAt(front, call.at) !== node) continue;
    if (invokeSites.has(call.open)) return true;
    if (call.member ? isForwarderName(env, call.name, depth - 1) :
      forwardsIn(env, front.file, call.name, depth - 1) || importedForwarder(env, scan, call.name, depth - 1)) return true;
  }
  return false;
}

/** A wrapper's callers can be in a file with no Tauri imports or bindings. */
function forwarderCalls(env: TauriEnv, prepared: TauriFront): Array<NamedCall & { command: string }> {
  const { scan, stringConstants } = prepared;
  const { front } = scan;
  type CommandCall = NamedCall & { command: string };
  const byForwarder = new Map<string, { bare: CommandCall[]; member: CommandCall[] }>();
  for (const call of namedCalls(front.code)) {
    const at = skipSpace(front.text, call.open + 1);
    const first = front.text[at];
    if (first !== '"' && first !== "'" && first !== '`') {
      if (stringConstants.size === 0) continue;
      let end = at;
      while (end < front.text.length && /[\w$]/.test(front.text[end]!)) end++;
      if (!stringConstants.has(front.text.slice(at, end))) continue;
    }
    const command = jsStringAt(front, argumentSpans(front.code, call.open)[0]);
    if (command === null) continue;
    const { name } = call;
    let forwarder: string;
    if (call.member) {
      if (!isForwarderName(env, name, FORWARDER_DEPTH)) continue;
      forwarder = name;
    } else if (forwardsIn(env, front.file, name, FORWARDER_DEPTH)) forwarder = name;
    else {
      const imported = importedForwarder(env, scan, name, FORWARDER_DEPTH);
      if (!imported) continue;
      forwarder = imported.exportedName;
    }
    let group = byForwarder.get(forwarder);
    if (!group) byForwarder.set(forwarder, (group = { bare: [], member: [] }));
    (call.member ? group.member : group.bare).push({ ...call, command });
  }
  return [...byForwarder.values()].flatMap(({ bare, member }) => bare.concat(member));
}

/** Scan each category of frontend site in the order the pass emits it. */
function tauriFrontendSites(env: TauriEnv, prepared: TauriFront): TauriSite[] {
  const { scan, gated } = prepared;
  const { front, imports, language, bindings: b } = scan;
  const { ctx } = env;
  const out: TauriSite[] = [];
  const base = (gated ? 2 : 3) * SITE_GROUP;
  const position = (key: string): ChannelSite => ({ file: front.file, offset: base + out.length, key });

  /** A local or parameter that hides `binding` where the call is. */
  const hidden = (binding: string | null, at: { owner: Node; line: number; column: number }): boolean =>
    binding !== null && !b.dynamic.has(binding) && shadowed(binding, at.owner, front, at.line, at.column, ctx);
  const site = (call: CallSite): { owner: Node; line: number; column: number } | null => {
    const line = front.lineAt(call.at);
    const column = columnAt(front.text, call.at);
    const owner = ownerOf(front.nodes, line, column);
    return owner ? { owner, line, column } : null;
  };
  const invokeCall = (call: CallSite, binding: string | null, callee: string,
    command = jsStringAt(front, argumentSpans(front.code, call.open)[0])): void => {
    if (command === null) return;
    const at = site(call);
    if (!at || hidden(binding, at)) return;
    out.push({ ...position(`command:${command}`), kind: 'call', ...at, command, callee });
  };

  if (gated) {
    for (const name of b.invoke) {
      for (const call of callsOf(front, bareCallee(name))) invokeCall(call, name, name);
    }
    for (const holder of b.invokeHolders) {
      for (const call of callsOf(front, invokeHolder(holder))) invokeCall(call, holder, `${holder}.invoke`);
    }
    for (const call of callsOf(front, GLOBAL_INVOKE)) invokeCall(call, null, 'invoke');
  }
  for (const call of forwarderCalls(env, prepared)) invokeCall(call, call.member ? null : call.name, call.name, call.command);
  if (!gated) return out;

  // `commands.saveFile()` with no bindings file to walk through.
  for (const holder of b.typedCommands) {
    const pattern = new RegExp(`(?<![\\w$.])${escapeRe(holder)}\\s*\\.\\s*([A-Za-z_$][\\w$]*)`, 'g');
    pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(front.code)) !== null) {
      const command = words(m[1]!).join('_').toLowerCase();
      const open = skipTypeArguments(front.code, skipSpace(front.code, m.index + m[0].length));
      if (!command || front.code[open] !== '(') continue;
      const at = site({ at: m.index, open });
      if (!at || shadowed(holder, at.owner, front, at.line, at.column, ctx)) continue;
      out.push({ ...position(`command:${command}`), kind: 'call', ...at, command, callee: `${holder}.${m[1]!}` });
    }
  }

  const listenCall = (call: CallSite, binding: string | null, event: string | null, handlerIndex: number): void => {
    const spans = argumentSpans(front.code, call.open);
    const name = event ?? jsStringAt(front, spans[0]);
    if (name === null || name.startsWith('tauri://')) return;
    const at = site(call);
    if (!at || hidden(binding, at)) return;
    const end: Endpoint = {
      node: handlerOf(front, spans[handlerIndex], imports, language, at.owner, ctx),
      event: name, file: front.file, line: at.line, column: at.column, rust: false, scope: scopeOf(env, front.file),
    };
    out.push({ ...position(`event:${name}`), kind: 'listen', end, subscriber: at });
  };
  const emitCall = (call: CallSite, binding: string | null, event: string | null, eventIndex: number): void => {
    const name = event ?? jsStringAt(front, argumentSpans(front.code, call.open)[eventIndex]);
    if (name === null) return;
    const at = site(call);
    if (!at || hidden(binding, at)) return;
    out.push({
      ...position(`event:${name}`), kind: 'emit',
      end: { node: at.owner, event: name, file: front.file, line: at.line, column: at.column, rust: false, scope: scopeOf(env, front.file) },
    });
  };

  for (const name of b.listen) {
    for (const call of callsOf(front, bareCallee(name))) listenCall(call, name, null, 1);
  }
  for (const name of b.emit) {
    for (const call of callsOf(front, bareCallee(name))) emitCall(call, name, null, b.emitTo.has(name) ? 1 : 0);
  }
  for (const holder of b.eventHolders) {
    for (const call of callsOf(front, new RegExp(`(?<![\\w$.])${escapeRe(holder)}\\s*\\.\\s*(?:listen|once)(?![\\w$])`, 'g'))) listenCall(call, holder, null, 1);
    for (const call of callsOf(front, new RegExp(`(?<![\\w$.])${escapeRe(holder)}\\s*\\.\\s*emit(?![\\w$])`, 'g'))) emitCall(call, holder, null, 0);
  }
  if (b.handles) {
    // A window or webview handle has the same three, and is often a call away.
    for (const call of callsOf(front, /\.\s*(?:listen|once)(?![\w$])/g)) listenCall(call, null, null, 1);
    for (const call of callsOf(front, /\.\s*emit(?![\w$])/g)) emitCall(call, null, null, 0);
  }
  for (const holder of b.typedEvents) {
    // `events.fileSaved.listen(fn)`, `events.fileSaved(appWindow).once(fn)`.
    const pattern = new RegExp(`(?<![\\w$.])${escapeRe(holder)}\\s*\\.\\s*([A-Za-z_$][\\w$]*)`, 'g');
    pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(front.code)) !== null) {
      let end = skipSpace(front.code, m.index + m[0].length);
      if (front.code[end] === '(') {
        const close = closeBracket(front.code, end);
        if (close < 0) continue;
        end = skipSpace(front.code, close + 1);
      }
      const member = /^\.\s*(listen|once|emit)(?![\w$])/.exec(front.code.slice(end, end + 32));
      if (!member) continue;
      const open = skipSpace(front.code, end + member[0].length);
      if (front.code[open] !== '(') continue;
      const struct = structInScope(structsByCamel(env, m[1]!), scopeOf(env, front.file));
      if (!struct) continue;
      if (member[1] === 'emit') emitCall({ at: m.index, open }, holder, struct.event, 0);
      else listenCall({ at: m.index, open }, holder, struct.event, 0);
    }
  }
  return out;
}

function languageOf(file: string): Language {
  if (file.endsWith('.svelte')) return 'svelte';
  if (file.endsWith('.vue')) return 'vue';
  return 'typescript';
}

function distinctNodes(ends: readonly Endpoint[]): number {
  return new Set(ends.map((e) => e.node.id)).size;
}

/**
 * Whether this project has a Tauri core at all, from two indexed lookups: a
 * Rust `use tauri…` is an import node, and a `#[tauri::command]` is a decorator.
 * A Rust + TypeScript project that has neither pays for nothing else here.
 */
export function hasTauriCore(queries: QueryBuilder, ctx: ResolutionContext): boolean {
  return ['tauri', 'tauri_specta'].some((name) => ctx.getNodesByName(name).some((n) => n.kind === 'import' && n.language === 'rust')) ||
    queries.hasDecoratedFunction('rust', 'tauri::command');
}

export function tauriDomainFiles(ctx: ResolutionContext): readonly string[] {
  return ctx.getAllFiles().filter((file) => TAURI_FILE.test(file) && !isTestPath(file));
}

export function tauriFileSites(env: TauriEnv, file: string): readonly TauriSite[] {
  if (!file.endsWith('.rs')) {
    const prepared = frontScan(env, file);
    return prepared ? tauriFrontendSites(env, prepared) : [];
  }
  const rust = gatedRust(env, file);
  if (!rust) return [];
  const sites: TauriSite[] = [];
  const position = (key: string, group: number): ChannelSite => ({ file, key, offset: group * SITE_GROUP + sites.length });
  readEmitters(rust, env, (end) => sites.push({ ...position(`event:${end.event}`, 0), kind: 'emit', end }));
  readListeners(rust, env, (end) => sites.push({ ...position(`event:${end.event}`, 1), kind: 'listen', end, subscriber: null }));
  for (const struct of structsOfFile(env, file)) {
    sites.push({ ...position(`event:${struct.event}`, 4), kind: 'struct', struct });
  }
  for (const { entries, plugin } of handlerLists(env, file)) {
    for (const entry of entries) {
      const name = entry.segments[entry.segments.length - 1]!;
      const key = plugin ? `command:plugin:${plugin}|${name}` : `command:${name}`;
      sites.push({ ...position(key, 5), kind: 'register', entry, plugin });
    }
  }
  return sites;
}

export function* tauriConstantCandidates(env: TauriEnv, changedFiles: readonly string[]): IterableIterator<string> {
  for (const file of changedFiles) {
    if (!file.endsWith('.rs') || isTestPath(file)) continue;
    const text = env.ctx.readFile(file);
    if (!text) continue;
    for (const m of stripCommentsForRegex(text, 'rust').matchAll(STR_CONST)) yield `event:${m[2]!}`;
  }
}

export function tauriOrder(a: Pick<ChannelEdge, 'file' | 'offset'>, b: Pick<ChannelEdge, 'file' | 'offset'>): number {
  return Math.floor(a.offset / SITE_GROUP) - Math.floor(b.offset / SITE_GROUP) ||
    compareSynthesisPaths(a.file, b.file) || a.offset - b.offset;
}

function atSite(edge: Edge, site: TauriSite, phase: number): ChannelEdge {
  return { edge, file: site.file, offset: phase * EDGE_PHASE + site.offset };
}

function addOpenCommands(env: TauriEnv, name: string, appAt: (root: string) => TauriApp): void {
  const roots = new Map<string, TauriApp>();
  const files = [...contentClassMembers(env.ctx, TAURI_OPEN_LISTS)].sort(compareSynthesisPaths);
  for (const file of files) {
    for (const list of handlerLists(env, file)) {
      if (!list.opaque) continue;
      const root = conventionalRoot(file) ?? crateRoot(env, file);
      const app = appAt(root);
      app.openList = `${list.file}:${list.line}`;
      roots.set(root, app);
    }
  }
  if (!roots.size) return;
  const openRoots = [...roots.keys()];
  const declared = env.ctx.getNodesByName(name).filter((node) => node.language === 'rust' && node.kind === 'function' &&
    openRoots.some((root) => isWithin(node.filePath, root)) && gatedRust(env, node.filePath) && isDeclaredCommand(node, env.ctx))
    .sort((a, b) => compareSynthesisPaths(a.filePath, b.filePath) || a.startLine - b.startLine);
  for (const app of roots.values()) {
    const nodes = declared.filter((node) => isWithin(node.filePath, app.root));
    if (nodes.length > 0 && nodes.length <= MAX_VARIANTS) addCommand(app.commands, name, { nodes, registeredAt: app.openList! });
  }
}

function commandForFile(env: TauriEnv, name: string, apps: ReadonlyMap<string, TauriApp>, file: string): Command | null {
  for (let dir = parentDir(file); dir; dir = parentDir(dir)) {
    const app = apps.get(dir);
    if (app || hasSrcTauri(env, dir)) return app?.commands.get(name) ?? null;
  }
  const root = apps.get('')?.commands.get(name);
  if (root !== undefined) return root;
  const merged: CommandTable = new Map();
  for (const app of [...apps.values()].sort((a, b) => b.root.length - a.root.length || compareSynthesisPaths(a.root, b.root))) {
    const command = app.commands.get(name);
    if (command === null) merged.set(name, null);
    else if (command) addCommand(merged, name, command);
  }
  return merged.get(name) ?? null;
}

function commandEdges(env: TauriEnv, name: string, sites: readonly TauriSite[]): ChannelEdge[] {
  const calls = sites.filter((site) => site.kind === 'call');
  if (!calls.length) return [];
  const plugins: CommandTable = new Map();
  const apps = new Map<string, TauriApp>();
  const appAt = (root: string): TauriApp => {
    let app = apps.get(root);
    if (!app) apps.set(root, (app = { root, commands: new Map(), openList: null }));
    return app;
  };
  for (const site of sites) {
    if (site.kind !== 'register') continue;
    const app = appAt(conventionalRoot(site.file) ?? crateRoot(env, site.file));
    const nodes = commandsFor(env, site.entry, site.file);
    if (nodes.length > 0) addCommand(site.plugin ? plugins : app.commands, name, { nodes, registeredAt: `${site.file}:${site.entry.line}` });
  }
  const plugin = name.startsWith('plugin:');
  if (!plugin) addOpenCommands(env, name, appAt);

  const out: ChannelEdge[] = [];
  const seen = new Set<string>();
  const commandsByFile = new Map<string, Command | null>();
  for (const call of calls) {
    const command = plugin ? plugins.get(name) : memoValue(commandsByFile, call.file, () => commandForFile(env, name, apps, call.file));
    if (!command) continue;
    for (const node of command.nodes) {
      const pair = `${call.owner.id}>${node.id}`;
      if (seen.has(pair)) continue;
      seen.add(pair);
      out.push(atSite(commandEdge(call, command, node), call, 0));
    }
  }
  return out;
}

function eventEdges(sites: readonly TauriSite[]): ChannelEdge[] {
  const emitters = sites.filter((site) => site.kind === 'emit');
  const listeners = sites.filter((site) => site.kind === 'listen');
  if (!listeners.length) return [];
  const structs = sites.flatMap((site) => site.kind === 'struct' ? [site.struct] : []);
  const out: ChannelEdge[] = [];
  if (distinctNodes(emitters.map((site) => site.end)) <= EVENT_FANOUT_CAP &&
      distinctNodes(listeners.map((site) => site.end)) <= EVENT_FANOUT_CAP) {
    const seen = new Set<string>();
    for (const emitter of emitters) {
      const e = emitter.end;
      for (const { end: l } of listeners) {
        if (e.node.id === l.node.id || !sameScope(e.scope, l.scope)) continue;
        const pair = `${e.node.id}>${l.node.id}`;
        if (seen.has(pair)) continue;
        seen.add(pair);
        const tier = e.rust === l.rust ? undefined : e.rust ? TIER_SERVER_TO_CLIENT : TIER_CLIENT_TO_SERVER;
        out.push(atSite({
          source: e.node.id,
          target: l.node.id,
          kind: 'calls',
          line: e.line,
          column: e.column,
          provenance: 'heuristic',
          metadata: {
            synthesizedBy: 'tauri-event', channel: 'event', ...(tier ? { tier } : {}),
            event: e.event, registeredAt: `${l.file}:${l.line}`,
          },
        }, emitter, 1));
      }
    }
  }
  const seen = new Set<string>();
  for (const listener of listeners) {
    if (!listener.subscriber) continue;
    const struct = structInScope(structs, listener.end.scope);
    if (!struct) continue;
    const { owner, line, column } = listener.subscriber;
    const pair = `${owner.id}>${struct.node.id}`;
    if (seen.has(pair)) continue;
    seen.add(pair);
    out.push(atSite({
      source: owner.id,
      target: struct.node.id,
      kind: 'references',
      line,
      column,
      provenance: 'heuristic',
      metadata: {
        synthesizedBy: 'tauri-event', channel: 'event', event: struct.event,
        registeredAt: `${struct.node.filePath}:${struct.node.startLine}`,
      },
    }, listener, 2));
  }
  return out;
}

export function tauriChannelEdges(key: string, files: readonly string[], env: TauriEnv, sitesOf: ChannelSitesOf<TauriSite>): ChannelEdge[] {
  const sites = files.flatMap((file) => sitesOf(file, key)).sort(tauriOrder);
  return key.startsWith('command:') ? commandEdges(env, key.slice('command:'.length), sites) : eventEdges(sites);
}

export interface TauriDomain {
  readonly keys: readonly string[];
  readonly env: TauriEnv;
  filesOf(key: string): readonly string[];
  sitesIn(file: string, key: string): readonly TauriSite[];
}

export async function tauriDomain(queries: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield): Promise<TauriDomain> {
  const env = tauriEnv(ctx);
  const byKey = new Map<string, Map<string, TauriSite[]>>();
  if (hasTauriCore(queries, ctx)) {
    let scanned = 0;
    for (const file of tauriDomainFiles(ctx)) {
      if ((++scanned & 63) === 0) await onYield();
      for (const site of tauriFileSites(env, file)) {
        let files = byKey.get(site.key);
        if (!files) byKey.set(site.key, (files = new Map()));
        const sites = files.get(file);
        if (sites) sites.push(site);
        else files.set(file, [site]);
      }
    }
  }
  return {
    keys: [...byKey.keys()], env,
    filesOf: (key) => [...(byKey.get(key)?.keys() ?? [])],
    sitesIn: (file, key) => byKey.get(key)?.get(file) ?? [],
  };
}

export function tauriKeyEdges(key: string, files: readonly string[], domain: TauriDomain): ChannelEdge[] {
  return tauriChannelEdges(key, files, domain.env, domain.sitesIn);
}

export async function tauriEdges(queries: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  const domain = await tauriDomain(queries, ctx, onYield);
  const found: ChannelEdge[] = [];
  let done = 0;
  for (const key of domain.keys) {
    if ((++done & 63) === 0) await onYield();
    for (const item of tauriKeyEdges(key, domain.filesOf(key), domain)) found.push(item);
  }
  const seen = new Set<string>();
  const edges: Edge[] = [];
  for (const { edge, offset } of found.sort(tauriOrder)) {
    if (offset < 2 * EDGE_PHASE) {
      const pair = `${edge.source}>${edge.target}`;
      if (seen.has(pair)) continue;
      seen.add(pair);
    }
    edges.push(edge);
  }
  return edges;
}

/** Files this pass reads as input; a sync that changes one draws the links again. */
export function hasTauriPattern(filePath: string, content: string): boolean {
  if (filePath.endsWith('.rs')) return /\btauri|generate_handler|collect_commands|\.\s*(?:emit|listen|once)\w*\s*\(/.test(content);
  if (!FRONTEND_FILE.test(filePath)) return false;
  return /@tauri-apps\/|__TAURI|[iI]nvoke\w*\s*[<(]|\b(?:commands|events)\s*\.\s*\w/.test(content);
}
