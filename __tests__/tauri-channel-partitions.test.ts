/**
 * tauriEdges split by key (INFRA-6812 R9, D6, PR c4): each command and each event
 * is a partition whose edges come from its own sites, and the pass is the keys'
 * edges put back in the pass's order. The fixture writes two commands' calls
 * interleaved, through `invoke` and through a project wrapper, and four events
 * (a literal, a constant, a tauri-specta struct, a frontend emit onto Rust), so
 * an order by key is not the pass's order.
 */
import { afterEach, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph, getDatabasePath } from '../src';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { ReferenceResolver } from '../src/resolution';
import { tauriDomain, tauriEdges, tauriKeyEdges } from '../src/resolution/tauri-synthesizer';
import type { Edge } from '../src/types';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const FILES: Record<string, string> = {
  'src-tauri/src/lib.rs': [
    'use tauri::{Emitter, Listener};',
    'use tauri_specta::Event;',
    'const CHANGED: &str = "theme-changed";',
    '#[derive(Clone, serde::Serialize, specta::Type, Event)]',
    'pub struct FileSaved { pub path: String }',
    '#[tauri::command]',
    'fn greet() {}',
    '#[tauri::command]',
    'fn save_file() {}',
    'fn notify(app: tauri::AppHandle) { app.emit("new_text", ()).unwrap(); }',
    'fn themed(app: tauri::AppHandle) { app.emit(CHANGED, ()).unwrap(); }',
    'fn saved(app: &tauri::AppHandle) { let _ = FileSaved { path: String::new() }.emit(app); }',
    'fn wire(app: tauri::AppHandle) { app.listen("ping", |_e| {}); }',
    'fn run() { tauri::Builder::default().invoke_handler(tauri::generate_handler![greet, save_file]).run(); }',
  ].join('\n'),
  'src/a.ts': [
    'import { invoke } from "@tauri-apps/api/core";',
    'import { emit, listen } from "@tauri-apps/api/event";',
    'import { events } from "#lib/bindings.js";',
    'function onText(e: unknown) { return e; }',
    'export function both() { invoke("save_file"); invoke("greet"); }',
    'export function first() { invoke("greet"); }',
    'export function named() { listen("new_text", onText); }',
    'export function onTheme() { void listen("theme-changed", (e) => e); }',
    'export async function ping() { await emit("ping", {}); }',
    'export function onSaved() { return events.fileSaved.listen((e) => e); }',
  ].join('\n'),
  'src/b.ts': [
    'import { safeInvoke } from "./ipc";',
    'export function click() { return safeInvoke("save_file"); }',
    'export function press() { return safeInvoke("greet"); }',
  ].join('\n'),
  'src/ipc.ts': [
    'import { invoke as tauriInvoke } from "@tauri-apps/api/core";',
    'export async function safeInvoke<T>(command: string, args?: unknown): Promise<T> {',
    '  return await tauriInvoke<T>(command, args as never);',
    '}',
  ].join('\n'),
};

/** The partition an edge of the pass belongs to, from what the edge says. */
function keyOf(edge: Edge): string {
  const command = edge.metadata?.command;
  return typeof command === 'string' ? `command:${command}` : `event:${String(edge.metadata?.event)}`;
}

it('draws each key from its own files, and the pass is the keys in the pass\'s order', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-tauri-keys-'));
  roots.push(dir);
  for (const [file, text] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  const graph = await CodeGraph.init(dir, { silent: true });
  try { expect((await graph.indexAll()).success).toBe(true); } finally { graph.close(); }

  const db = DatabaseConnection.open(getDatabasePath(dir), { readOnly: true });
  try {
    const queries = new QueryBuilder(db.getDb());
    const ctx = new ReferenceResolver(dir, queries).getResolutionContext();
    const name = (id: string): string => queries.getNodeById(id)?.name ?? id;
    const pass = await tauriEdges(queries, ctx, () => undefined);
    expect(pass.map((e) => `${name(e.source)} > ${name(e.target)}`)).toEqual([
      'both > save_file', 'both > greet', 'first > greet', 'click > save_file', 'press > greet',
      'notify > onText', 'themed > onTheme', 'saved > onSaved', 'ping > wire',
      'onSaved > FileSaved',
    ]);

    const domain = await tauriDomain(queries, ctx, () => undefined);
    expect([...domain.keys].sort()).toEqual([
      'command:greet', 'command:save_file', 'event:file-saved', 'event:new_text', 'event:ping', 'event:theme-changed',
    ]);
    const every = ctx.getAllFiles();
    let drawn = 0;
    for (const key of domain.keys) {
      const own = tauriKeyEdges(key, domain.filesOf(key), domain).map((e) => e.edge);
      // Its files hold every site of the key: all files draw no more.
      expect(tauriKeyEdges(key, every, domain).map((e) => e.edge), key).toEqual(own);
      // The key's edges are the pass's edges of that key, in the pass's order.
      expect(own, key).toEqual(pass.filter((e) => keyOf(e) === key));
      drawn += own.length;
    }
    expect(drawn).toBe(pass.length);
  } finally {
    db.close();
  }
});
