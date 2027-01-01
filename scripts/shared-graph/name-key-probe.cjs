'use strict';
// Diagnostic (INFRA-6812, R9 PR b2, L7HeapSel; not for landing): why a keyed selection selects the readers of
// `name`, `qualified` and `lower-name` keys. For each such touched key that the selection kept (its before and
// after candidate answers differ), it classifies the difference:
// - `location`: the two sides hold the same declarations (equal multisets of every compared fact except the
//   node ID and the four position fields); only IDs and positions moved, e.g. a line inserted above them;
// - `facts`: a declaration was added, removed, or changed a fact other than its ID or position.
// For each key it counts the live readers (not withdrawn), and the readers whose predecessor answer is a node
// the edit replaced (a base edge admitted for that reader targets an ID that is in the before answer and not in
// the after answer). Then it counts the selected producers that only location keys selected, and of those the
// ones with such an edge. Only counts, codegraph kind names and a 12-hex-digit SHA-256 prefix of each key go
// out; no key text, no path.
const crypto = require('node:crypto');

const POSITION = new Set(['id', 'start_line', 'end_line', 'start_column', 'end_column']);
const NAME_KINDS = new Set(['name', 'qualified', 'lower-name']);

function digest(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 12);
}

function analyzeNameKeys(views, postings, change, result, db) {
  const started = Date.now();
  const facts = change.nodeFields.filter(field => !POSITION.has(field));
  const tuple = row => JSON.stringify(facts.map(field => row[field] ?? null));
  const changedFiles = new Set(change.changedPaths);
  let targetReaders;
  let edgeLookupError = db ? null : 'no database captured';
  try {
    targetReaders = db && db.prepare(`SELECT a.raw_id AS p FROM base.edges e INDEXED BY idx_edges_target_kind
      JOIN base.resolution_edge_admission a ON a.edge_id = e.id WHERE e.target = ?`);
  } catch (error) {
    targetReaders = undefined;
    edgeLookupError = String(error && error.message).slice(0, 200);
  }
  const perKind = {};
  const keys = [];
  const locationKeys = new Set();
  const reachedByLocation = new Set();
  for (const address of result.touchedKeys) {
    const [kind, key] = address;
    if (!NAME_KINDS.has(kind)) continue;
    const lookup = { kind, key };
    const before = [...views.before.candidates(lookup)];
    const after = [...views.after.candidates(lookup)];
    const b = before.map(tuple).sort();
    const a = after.map(tuple).sort();
    const sameFacts = b.length === a.length && b.every((value, i) => value === a[i]);
    const afterIds = new Set(after.map(row => row.id));
    const beforeIds = new Set(before.map(row => row.id));
    const gone = before.filter(row => !afterIds.has(row.id));
    const added = after.filter(row => !beforeIds.has(row.id));
    const goneOutsideChanged = gone.filter(row => !changedFiles.has(row.file_path)).length;
    // Declarations (fact tuples) present on one side only.
    const count = list => { const m = new Map(); for (const v of list) m.set(v, (m.get(v) ?? 0) + 1); return m; };
    const bm = count(b);
    const am = count(a);
    let factsRemoved = 0;
    let factsAdded = 0;
    for (const [value, n] of bm) factsRemoved += Math.max(0, n - (am.get(value) ?? 0));
    for (const [value, n] of am) factsAdded += Math.max(0, n - (bm.get(value) ?? 0));
    const cls = sameFacts ? 'location' : 'facts';
    let readers = 0;
    let withdrawn = 0;
    const live = new Set();
    for (const producer of postings.readers(address)) {
      readers++;
      if (change.withdrawn.has(producer)) withdrawn++;
      else live.add(producer);
    }
    let reached = null;
    if (targetReaders) {
      const hit = new Set();
      for (const row of gone) {
        for (const { p } of targetReaders.iterate(row.id)) if (live.has(p)) hit.add(p);
      }
      reached = hit.size;
      if (cls === 'location') for (const p of hit) reachedByLocation.add(p);
    }
    if (cls === 'location') locationKeys.add(`${kind}\0${key}`);
    const entry = perKind[kind] ??= {
      keys: 0, location: 0, facts: 0, liveReaders: 0, locationLiveReaders: 0, factsLiveReaders: 0,
      locationReached: 0, factsReached: 0, goneOutsideChanged: 0,
    };
    entry.keys++;
    entry[cls]++;
    entry.liveReaders += live.size;
    entry[`${cls}LiveReaders`] += live.size;
    if (reached !== null) entry[`${cls}Reached`] += reached;
    entry.goneOutsideChanged += goneOutsideChanged;
    keys.push({
      kind, key: digest(key), cls, before: before.length, after: after.length, gone: gone.length, added: added.length,
      factsRemoved, factsAdded, goneOutsideChanged, readers, withdrawn, live: live.size, reached,
    });
  }
  // Producers that only location keys selected: every other touched key's readers are taken out.
  const other = new Set();
  for (const address of result.touchedKeys) {
    if (locationKeys.has(`${address[0]}\0${address[1]}`)) continue;
    for (const producer of postings.readers(address)) other.add(producer);
  }
  let onlyLocation = 0;
  let onlyLocationReached = 0;
  for (const producer of result.producers) {
    if (other.has(producer)) continue;
    onlyLocation++;
    if (reachedByLocation.has(producer)) onlyLocationReached++;
  }
  // The changed nodes of the replaced bundles: pairs by fact tuple (moved: same facts, another ID or position).
  let movedNodes = 0;
  let addedNodes = 0;
  let removedNodes = 0;
  let sameNodes = 0;
  for (const file of change.changedPaths) {
    const old = views.before.bundle(file).nodes;
    const next = views.after.bundle(file).nodes;
    const byTuple = new Map();
    for (const node of old) {
      const k = tuple(node);
      const list = byTuple.get(k);
      if (list) list.push(node); else byTuple.set(k, [node]);
    }
    for (const node of next) {
      const list = byTuple.get(tuple(node));
      const match = list && list.length ? list.shift() : undefined;
      if (!match) addedNodes++;
      else if (change.nodeFields.every(field => match[field] === node[field])) sameNodes++;
      else movedNodes++;
    }
    for (const list of byTuple.values()) removedNodes += list.length;
  }
  keys.sort((x, y) => y.live - x.live);
  return {
    ms: Date.now() - started, selected: result.producers.length, perKind,
    onlyLocation, onlyLocationReached, reachedByLocation: reachedByLocation.size,
    nodes: { moved: movedNodes, added: addedNodes, removed: removedNodes, same: sameNodes },
    edgeLookup: Boolean(targetReaders), edgeLookupError, top: keys.slice(0, 60),
    histogram: histogram(keys),
  };
}

function histogram(keys) {
  const buckets = {};
  for (const { cls, live } of keys) {
    const bucket = live === 0 ? '0' : live < 10 ? '1-9' : live < 100 ? '10-99' : live < 1000 ? '100-999'
      : live < 10000 ? '1k-9k' : live < 100000 ? '10k-99k' : '100k+';
    const entry = buckets[`${cls} ${bucket}`] ??= { keys: 0, live: 0 };
    entry.keys++;
    entry.live += live;
  }
  return buckets;
}

module.exports = { analyzeNameKeys };
