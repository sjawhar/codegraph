/**
 * The 15 edit shapes of ruling 136's fixture matrix (INFRA-6812, R9), ported
 * from the 02:47Z driver's `fixture-shapes.mjs` without change to sources,
 * edits or witnesses, and two shapes from the R9 review's findings B1 and B2
 * (`called-function-body-edit`, `post-fallback-return`; repair plan 1.1,
 * reviewer V2 condition 4), and shapes for guards no other shape could turn
 * red (`two-winner-reference`, `withdrawn-contributor-batch-boundary`).
 * `shared-scoped-sync-matrix.test.ts` runs each shape from a clean base and
 * from an existing overlay, through a first edit, a second edit, and both
 * reverts.
 *
 * A shape gives its initial files, two edits (null deletes a file), the files
 * the edits must leave alone, and two witnesses with their expected value at
 * versions 0, 1 and 2: `raw` reads the raw extraction snapshot and `graph` the
 * final graph. The witnesses check that the fixture exercises the shape.
 */

export type Row = Record<string, unknown>;

export interface WitnessDb {
  prepare(sql: string): { all(...parameters: unknown[]): Row[]; get(...parameters: unknown[]): Row | undefined };
}

export interface MatrixShape {
  id: string;
  initial: Record<string, string>;
  edits: Record<string, string | null>[];
  unchanged?: string[];
  /** The edit changes only files the graph does not index. */
  noGraphInput?: boolean;
  raw: (db: WitnessDb) => unknown;
  rawExpected: unknown[];
  graph: (db: WitnessDb) => unknown;
  graphExpected: unknown[];
  /** The synthesized edge whose winning metadata changes; its endpoints must stay fixed. */
  winner?: (db: WitnessDb) => Row[];
  /**
   * Files the overlay predecessor's setup sync writes besides `overlay_anchor.py`.
   * They stay through every step, so the edits meet links the prior overlay owns.
   */
  overlay?: Record<string, string>;
  /**
   * Damage to the predecessor overlay, made before the first step whose
   * predecessor overlay holds the damaged record. That step must take the
   * ruling 136 section 5 rebuild for a damaged predecessor, with `route` and a
   * reason matching `reason`; every later step must be keyed again.
   */
  damage?: PredecessorDamage;
}

export interface PredecessorDamage {
  /** The predecessor table whose column is dropped. */
  table: string;
  /** The dropped column. */
  column: string;
  route: string;
  reason: RegExp;
}

export const bus = `type Handler = (p: unknown) => void;
class EventBus {
  private listeners: Record<string, Handler[]> = {};
  on(event: string, fn: Handler) { (this.listeners[event] ??= []).push(fn); }
  emit(event: string, payload: unknown) { for (const fn of this.listeners[event] ?? []) fn(payload); }
}
export const bus = new EventBus();
`;

export const providerPath = 'changing_provider.py';
export const provider = 'def existing_action():\n    return 1\n';
export const action = 'def new_action():\n    return 2\n';
export const callName = 'changing_provider.new_action';
export const reader = 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action()\n';

const def = (name: string) => `def ${name}():\n    return 1\n`;
const body = (actions: string[]) => `def invoke():\n${actions.map(value => `    ${value}`).join('\n')}\n`;
const callBody = (names: string[]) => body(names.map(name => `${name}()`));
const a = 'alpha_target', b = 'bravo_target', c = 'charlie_target';
const defs = `${def(a)}\n${def(b)}\n${def(c)}\n`;
/**
 * Reference order for a witness: logical order (ruling 136 item 6), with the
 * keys of part a's rows check. A published overlay has the temp view and a
 * phase snapshot the table `logical_reference_order`; a fresh index has
 * neither, and its native ID order is its logical order.
 */
export function referenceOrder(db: WitnessDb, alias: string): { join: string; order: string } {
  const ordered = db.prepare(`SELECT 1 AS present FROM sqlite_temp_schema WHERE name = 'logical_reference_order'
    UNION ALL SELECT 1 FROM sqlite_schema WHERE name = 'logical_reference_order'`).get();
  return ordered
    ? { join: `LEFT JOIN logical_reference_order ${alias}_order ON ${alias}_order.id = ${alias}.id`, order: `${alias}_order.ordinal, ${alias}.id DESC` }
    : { join: '', order: `abs(${alias}.id), ${alias}.id DESC` };
}
const occurrences = (db: WitnessDb, file: string, kinds: string[], names?: string[]) => {
  const { join, order } = referenceOrder(db, 'r');
  return db.prepare(`SELECT r.reference_kind AS kind, r.reference_name AS name
    FROM unresolved_refs r ${join} WHERE r.file_path = ? ORDER BY ${order}`).all(file)
    .filter(r => kinds.includes(String(r.kind)) && (!names || names.includes(String(r.name)))).map(r => r.name);
};
const callOrder = (db: WitnessDb, name: string) => db.prepare(`SELECT t.name FROM edges e JOIN nodes s ON s.id=e.source
  JOIN nodes t ON t.id=e.target WHERE s.name=? AND e.kind='calls' ORDER BY abs(e.id),e.id DESC`).all(name).map(r => r.name);
const files = (db: WitnessDb, file: string) => db.prepare('SELECT path FROM files WHERE path=?').all(file).map(r => r.path);
const functions = (db: WitnessDb, file: string) => db.prepare(`SELECT name FROM nodes WHERE file_path=? AND kind='function' ORDER BY name`).all(file).map(r => r.name);
const keyed = (raw: MatrixShape['raw'], rawExpected: unknown[], graph: MatrixShape['graph'], graphExpected: unknown[]) =>
  ({ raw, rawExpected, graph, graphExpected });
const calls = (id: string, variants: string[][]): MatrixShape => ({
  id, initial: { 'calls.py': defs + callBody(variants[0]!) },
  edits: variants.slice(1).map(names => ({ 'calls.py': defs + callBody(names) })),
  ...keyed(db => occurrences(db, 'calls.py', ['calls'], [a, b, c]), variants, db => callOrder(db, 'invoke'), variants),
});

function definitions(id: string, names: string[][]): MatrixShape {
  const driver = 'def uses_definition():\n    return evolving_def()\n';
  return {
    id, initial: { 'definitions.py': names[0]!.map(def).join('\n'), 'definition_reader.py': driver },
    edits: names.slice(1).map(values => ({ 'definitions.py': values.map(def).join('\n') })),
    ...keyed(db => functions(db, 'definitions.py'), names,
      db => callOrder(db, 'uses_definition').filter(n => n === 'evolving_def'),
      names.map(values => values.filter(n => n === 'evolving_def'))),
  };
}

export function disposition(db: WitnessDb, file: string) {
  return {
    calls: db.prepare(`SELECT t.file_path AS file, t.name AS name FROM edges e
      JOIN nodes s ON s.id=e.source JOIN nodes t ON t.id=e.target
      WHERE s.file_path=? AND e.kind='calls' AND json_extract(e.metadata,'$.refName')=? ORDER BY t.id`).all(file, callName).map(r => ({ ...r })),
    failures: db.prepare(`SELECT status FROM unresolved_refs WHERE file_path=? AND reference_kind='calls'
      AND reference_name=? ORDER BY abs(id)`).all(file, callName).map(r => r.status),
  };
}
export const miss = { calls: [], failures: ['failed'] };
export const hit = { calls: [{ file: providerPath, name: 'new_action' }], failures: [] };

function importTargets(db: WitnessDb, file: string) {
  return db.prepare(`SELECT DISTINCT t.file_path AS path FROM edges e JOIN nodes s ON s.id=e.source JOIN nodes t ON t.id=e.target
    WHERE s.file_path=? AND e.kind='imports' AND t.kind='file' ORDER BY t.file_path`).all(file).map(r => r.path);
}
const imported = (name: string) => `import ${name}\n\ndef choose_import():\n    return ${name}.pick()\n`;
const importProviders = Object.fromEntries(['choose_first', 'choose_second', 'choose_third'].map(name => [`${name}.py`, def('pick')]));
const crossPhase = [
  `import choose_first\n\n${def(a)}\n${callBody([a])}`,
  `${def(a)}\n${callBody([a])}\nimport choose_first\n`,
  `${def(a)}\n${callBody([a])}\nimport choose_second\n`,
];

const winnerEvents = ['winner.alpha', 'winner.bravo', 'winner.charlie'];
const emit = (names: string[]) => `import { bus } from './bus';\nexport function dispatchWinner(payload: unknown) {\n${names.map(name => `  bus.emit('${name}', payload);`).join('\n')}\n}\n`;
const register = `import { bus } from './bus';\nexport function handleWinner(payload: unknown) { return payload; }\n${winnerEvents.map(name => `bus.on('${name}', handleWinner);`).join('\n')}\n`;
const winner = (db: WitnessDb): Row[] => db.prepare(`SELECT s.id AS source,t.id AS target, e.line AS line, e.provenance AS provenance,
  json_extract(e.metadata,'$.event') AS event, json_extract(e.metadata,'$.registeredAt') AS registered
  FROM edges e JOIN nodes s ON s.id=e.source JOIN nodes t ON t.id=e.target
  WHERE s.name='dispatchWinner' AND t.name='handleWinner' AND json_extract(e.metadata,'$.synthesizedBy')='event-emitter'`)
  .all().map(r => ({ ...r }));

// The CodeIgniter include asks for an edge that depends on the hierarchy
// visible at the start of its prerequisite batch.
const hierarchy = 'application/controllers/Boundary.php';
const parent = 'zz-VisibilityParent.php';
const route = 'application/config/routes.php';
const routeReader = 'z-reader.php';
const routeRef = 'ci:route:|boundary/inherited:inherited';
const prefix = '01-shift.php';
const prefixText = (n: number) => '<?php\n// Earlier prerequisites.\n' +
  Array.from({ length: n }, (_, i) => `class Earlier${i} extends VisibilityPadBase {}\n`).join('');
const boundaryFiles = (pads: number): Record<string, string> => {
  const files: Record<string, string> = {
    [hierarchy]: '<?php\nclass Boundary extends VisibilityParent {}\n',
    [parent]: '<?php\nclass VisibilityParent {\n    public function inherited() { return 1; }\n}\nclass VisibilityPadBase {}\n',
    [routeReader]: `<?php\ninclude '${routeRef}';\n`,
    [route]: "<?php\n$route['default_controller'] = 'boundary/inherited';\n",
    [prefix]: prefixText(0),
  };
  for (let start = 0; start < pads; start += 200) {
    const classes = Array.from({ length: Math.min(200, pads - start) }, (_, i) => `class VisibilityPad${start + i} extends VisibilityPadBase {}`);
    files[`00-pads-${String(start).padStart(4, '0')}.php`] = `<?php\n${classes.join('\n')}\n`;
  }
  return files;
};
const boundary = boundaryFiles(4998);
// Each row names its reference, so a boundary reference that changes places
// with the include it serves does not read as the same two ranks.
function batchPosition(db: WitnessDb) {
  const { join, order } = referenceOrder(db, 'r');
  return db.prepare(`SELECT reference_kind AS ref, rank FROM (SELECT r.file_path,r.reference_kind,r.reference_name,
      row_number() OVER (ORDER BY ${order}) AS rank FROM unresolved_refs r ${join} WHERE r.reference_kind IN ('imports','extends','implements'))
    WHERE (file_path=? AND reference_kind='extends' AND reference_name='VisibilityParent')
       OR (file_path=? AND reference_kind='imports' AND reference_name=?) ORDER BY rank`)
    .all(hierarchy, routeReader, routeRef).map(r => ({ ref: r.ref, rank: r.rank, batch: Math.floor((Number(r.rank) - 1) / 5000) }));
}
function boundaryDisposition(db: WitnessDb) {
  return {
    hierarchy: db.prepare(`SELECT t.name FROM edges e JOIN nodes s ON s.id=e.source JOIN nodes t ON t.id=e.target
      WHERE e.kind='extends' AND s.file_path=? AND s.name='Boundary'`).all(hierarchy).map(row => row.name),
    targets: db.prepare(`SELECT t.name FROM edges e JOIN nodes s ON s.id=e.source JOIN nodes t ON t.id=e.target
      WHERE e.kind='imports' AND s.file_path=? AND json_extract(e.metadata,'$.refName')=?`).all(routeReader, routeRef).map(row => row.name),
    failures: db.prepare(`SELECT status FROM unresolved_refs
      WHERE file_path=? AND reference_kind='imports' AND reference_name=?`).all(routeReader, routeRef).map(row => row.status),
  };
}
const boundaryStates = (states: string[]) => states.map(state => ({
  hierarchy: ['VisibilityParent'], targets: state === 'hit' ? ['Boundary'] : [], failures: state === 'miss' ? ['failed'] : [],
}));
const boundaryResult = boundaryStates(['hit', 'miss', 'hit']);

// A withdrawn contributor (the controls C-V and C-V2 make the hierarchy
// visibility plan select no reader). Each edit rewrites Boundary.php without
// changing a node fact or its extends clause (spaces after `<?php`), so its
// producer is withdrawn and selects no reader of its hierarchy
// (dependency-selection.ts), and moves it across the batch boundary with
// static includes in 01-shift.php, which add no class. The include stays in
// batch 1, so only the visibility plan can re-run it: on the first edit for
// the withdrawn contribution that it saw, on the revert for the staged one.
const shiftText = (n: number) => '<?php\n// Earlier prerequisites.\n' +
  Array.from({ length: n }, (_, i) => `include 'shift-${i + 1}.php';\n`).join('');
const withdrawnHierarchy = (spaces: number) => `<?php${' '.repeat(spaces)}\nclass Boundary extends VisibilityParent {}\n`;
const withdrawnContributor: MatrixShape = {
  id: 'withdrawn-contributor-batch-boundary', initial: boundaryFiles(4999),
  edits: [1, 2].map(n => ({ [prefix]: shiftText(n), [hierarchy]: withdrawnHierarchy(n) })),
  unchanged: [parent, route, routeReader],
  // 4,999 pads and n includes precede the boundary reference; the include follows it.
  ...keyed(batchPosition, [0, 1, 2].map(n => ([['extends', 5000 + n], ['imports', 5001 + n]] as const)
    .map(([ref, rank]) => ({ ref, rank, batch: Math.floor((rank - 1) / 5000) }))),
    boundaryDisposition, boundaryStates(['miss', 'hit', 'hit'])),
};

// Background for the two review shapes, as the R9 review controls build it
// (`fixture` in shared-r9-review-controls.test.ts): unrelated Go calls that no
// edit reaches. The overlay predecessor resolves them in its setup sync, as
// the controls' established predecessor does.
const goBackground: Record<string, string> = { 'go.mod': 'module example.com/background\n\ngo 1.22\n' };
const goEstablished: Record<string, string> = {};
for (let i = 0; i < 4; i++) {
  goBackground[`background${i}.go`] = `package background\nfunc background${i}() { unrelatedTarget${i}() }\n`;
  goEstablished[`established${i}.go`] = `package background\nfunc unrelatedTarget${i}() {}\n`;
}

// B1 (control `B1:`, review-controls-2): the edits change only the body of a
// function that other files call. The base has one caller; the overlay
// predecessor adds a second caller in its setup sync, so an edit meets an
// incident link from the base and one from the prior overlay. A body edit
// changes nothing a reader of the function sees: the witnesses show the
// function and both calls resolved at every version, and the fixture's
// source-delta check shows that the edit changed the file.
const calleePath = 'callee.py';
const calleeName = 'callee.called_target';
const callee = (value: number) => `def called_target():\n    return ${value}\n`;
const callers = (db: WitnessDb) => db.prepare(`SELECT s.name FROM edges e JOIN nodes s ON s.id=e.source
  JOIN nodes t ON t.id=e.target WHERE e.kind='calls' AND t.file_path=? AND t.name='called_target' AND s.file_path=?
  ORDER BY s.name`).all(calleePath, 'base_caller.py').map(r => r.name);
const calleeFailures = (db: WitnessDb) => db.prepare(`SELECT status FROM unresolved_refs
  WHERE reference_kind='calls' AND reference_name=? ORDER BY file_path`).all(calleeName).map(r => r.status);
const calledFunctionBodyEdit: MatrixShape = {
  id: 'called-function-body-edit',
  initial: { ...goBackground, [calleePath]: callee(1),
    'base_caller.py': 'import callee\n\ndef base_call():\n    return callee.called_target()\n' },
  overlay: { ...goEstablished, 'overlay_caller.py': 'import callee\n\ndef overlay_call():\n    return callee.called_target()\n' },
  edits: [{ [calleePath]: callee(2) }, { [calleePath]: callee(3) }],
  unchanged: ['base_caller.py'],
  ...keyed(db => ({ defined: functions(db, calleePath), calls: occurrences(db, 'base_caller.py', ['calls']) }),
    Array(3).fill({ defined: ['called_target'], calls: [calleeName] }),
    db => ({ callers: callers(db), failures: calleeFailures(db) }),
    Array(3).fill({ callers: ['base_call'], failures: [] })),
};

// B2 (control `B2:`, post-fallback-keyed): the predecessor overlay loses the
// record of its edge order, so one step must take the section 5 rebuild for a
// damaged predecessor. The edits after that step are ordinary definition
// edits that turn the reader's call into a hit and back into a miss; each must
// be keyed. The TypeScript callback files are the control's.
const postFallbackReturn: MatrixShape = {
  id: 'post-fallback-return',
  initial: { ...goBackground, [providerPath]: provider, 'reader.py': reader,
    'listener.ts': 'function register(cb: () => void): void {}\nexport class Listener { run(): void { register(this.missing); } }\n',
    'unrelated.ts': 'export class Noise { missing(): void {} }\n' },
  overlay: goEstablished,
  edits: [{ [providerPath]: `${provider}\n${action}` }, { [providerPath]: `${provider}\ndef alternate_action():\n    return 4\n` }],
  unchanged: ['reader.py'],
  ...keyed(db => functions(db, providerPath),
    [['existing_action'], ['existing_action', 'new_action'], ['alternate_action', 'existing_action']],
    db => disposition(db, 'reader.py'), [miss, hit, miss]),
  // The damage removes the predecessor's record of its edge order. Ruling 136
  // section 5 rebuilds from the base for a damaged predecessor, so the route
  // is the fallback and its reason names the edge order that can no longer be
  // proved; it is never an edit-shape exit.
  damage: { table: 'resolution_dependency_schedule_coverage', column: 'edge_order', route: 'fallback', reason: /edge-order/ },
};

// One producer with two winning edges (the control C-E2 reverses the attempt
// order of a producer's winners). A VB.NET read of a Shared field through its
// type's name is one `references` reference that links the field, then the
// type (`readThrough`, vbnet-receivers.ts; the resolver makes one edge per
// target). The edited reader is re-resolved at every step, so the reopened
// publication orders its two edges by their attempts.
const sessionFields = ['SessionId', 'UserName', 'Token'];
const sessionReader = (field: string) =>
  `Public Class SessionReader\n    Public Function Read() As String\n        Return AppSession.${field}\n    End Function\nEnd Class\n`;
const sessionReads = (db: WitnessDb) => db.prepare(`SELECT t.qualified_name AS target, json_extract(e.metadata,'$.refName') AS ref,
  e.line AS line FROM edges e JOIN nodes s ON s.id=e.source JOIN nodes t ON t.id=e.target
  WHERE e.kind='references' AND s.file_path='SessionReader.vb' AND s.name='Read'
    AND json_extract(e.metadata,'$.refName') LIKE 'AppSession.%' ORDER BY t.qualified_name`).all().map(r => ({ ...r }));
const twoWinnerReference: MatrixShape = {
  id: 'two-winner-reference',
  initial: {
    'AppSession.vb': `Public Class AppSession\n${sessionFields.map(field => `    Public Shared ${field} As String\n`).join('')}End Class\n`,
    'SessionReader.vb': sessionReader(sessionFields[0]!),
  },
  edits: sessionFields.slice(1).map(field => ({ 'SessionReader.vb': sessionReader(field) })),
  unchanged: ['AppSession.vb'],
  // Two edges with one reference name and one line: one producer's two winners.
  ...keyed(db => occurrences(db, 'SessionReader.vb', ['references'], sessionFields.map(field => `AppSession.${field}`)),
    sessionFields.map(field => [`AppSession.${field}`]),
    sessionReads, sessionFields.map(field => [
      { target: 'AppSession', ref: `AppSession.${field}`, line: 3 },
      { target: `AppSession::${field}`, ref: `AppSession.${field}`, line: 3 },
    ])),
};

export const shapes: MatrixShape[] = [
  calls('reference-insertion', [[a], [a, b], [a, b, c]]),
  calls('reference-removal', [[a, b, c], [a, c], [c]]),
  calls('within-phase-reorder', [[a, b, c], [b, a, c], [c, b, a]]),
  {
    id: 'cross-phase-reorder', initial: { ...importProviders, 'cross.py': crossPhase[0]! },
    edits: crossPhase.slice(1).map(text => ({ 'cross.py': text })),
    ...keyed(db => occurrences(db, 'cross.py', ['imports', 'calls'], ['choose_first', 'choose_second', a]),
      [['choose_first', a], [a, 'choose_first'], [a, 'choose_second']],
      db => ({ call: callOrder(db, 'invoke'), imports: importTargets(db, 'cross.py') }),
      ['choose_first', 'choose_first', 'choose_second'].map(name => ({ call: [a], imports: [`${name}.py`] }))),
  },
  definitions('definition-addition', [['stable_def'], ['evolving_def', 'stable_def'], ['evolving_def', 'stable_def', 'third_def']]),
  definitions('definition-removal', [['evolving_def', 'stable_def', 'third_def'], ['stable_def', 'third_def'], ['stable_def']]),
  definitions('definition-rename', [['evolving_def'], ['renamed_def'], ['second_name']]),
  {
    id: 'import-retarget', initial: { ...importProviders, 'importer.py': imported('choose_first') },
    edits: ['choose_second', 'choose_third'].map(name => ({ 'importer.py': imported(name) })),
    ...keyed(db => occurrences(db, 'importer.py', ['imports']), [['choose_first'], ['choose_second'], ['choose_third']],
      db => importTargets(db, 'importer.py'), [['choose_first.py'], ['choose_second.py'], ['choose_third.py']]),
  },
  {
    id: 'file-addition', initial: {}, edits: [{ 'added.py': def('file_first') }, { 'added.py': def('file_second') }],
    ...keyed(db => files(db, 'added.py'), [[], ['added.py'], ['added.py']], db => functions(db, 'added.py'), [[], ['file_first'], ['file_second']]),
  },
  {
    id: 'file-deletion', initial: { 'deleted.py': def('first_removed'), 'second_deleted.py': def('second_removed') },
    edits: [{ 'deleted.py': null }, { 'second_deleted.py': null }],
    ...keyed(db => ['deleted.py', 'second_deleted.py'].flatMap(f => files(db, f)),
      [['deleted.py', 'second_deleted.py'], ['second_deleted.py'], []],
      db => ['deleted.py', 'second_deleted.py'].flatMap(f => functions(db, f)), [['first_removed', 'second_removed'], ['second_removed'], []]),
  },
  {
    id: 'unchanged-third-file-miss-to-hit', initial: { [providerPath]: provider, 'reader.py': reader, 'unrelated.py': def('unrelated_fn') },
    edits: [{ [providerPath]: `${provider}\n${action}` }, { [providerPath]: `${provider}\n${action.replace('2', '3')}\n${def('another_fn')}` }],
    unchanged: ['reader.py', 'unrelated.py'],
    ...keyed(db => occurrences(db, 'reader.py', ['calls']), [[callName], [callName], [callName]],
      db => disposition(db, 'reader.py'), [miss, hit, hit]),
  },
  {
    id: 'shadowing-file', initial: { 'shadow.py': def('action'), 'shadow_reader.py': 'import shadow\n\ndef use_shadow():\n    return shadow.action()\n' },
    edits: [{ 'shadow/__init__.py': def('shadowing_action') }, { 'shadow/__init__.py': def('shadowing_action') + '\n' + def('action') }],
    unchanged: ['shadow_reader.py', 'shadow.py'],
    ...keyed(db => files(db, 'shadow/__init__.py'), [[], ['shadow/__init__.py'], ['shadow/__init__.py']],
      db => importTargets(db, 'shadow_reader.py'), [['shadow.py'], ['shadow/__init__.py'], ['shadow/__init__.py']]),
  },
  {
    id: 'prerequisite-batch-boundary', initial: boundary,
    edits: [{ [prefix]: prefixText(1) }, { [prefix]: prefixText(2) }], unchanged: [hierarchy, parent, route, routeReader],
    // 4,998 pads and i earlier classes precede the boundary reference; the include follows it.
    ...keyed(batchPosition, [0, 1, 2].map(i => ([['extends', 4999 + i], ['imports', 5000 + i]] as const)
      .map(([ref, rank]) => ({ ref, rank, batch: Math.floor((rank - 1) / 5000) }))),
      boundaryDisposition, boundaryResult),
  },
  {
    id: 'duplicate-edge-winning-metadata', initial: { 'bus.ts': bus, 'emit-winner.ts': emit(winnerEvents), 'register-winner.ts': register },
    edits: [[1, 0, 2], [2, 0, 1]].map(order => ({ 'emit-winner.ts': emit(order.map(i => winnerEvents[i]!)) })),
    unchanged: ['register-winner.ts'],
    ...keyed(db => occurrences(db, 'emit-winner.ts', ['calls'], ['bus.emit']), [Array(3).fill('bus.emit'), Array(3).fill('bus.emit'), Array(3).fill('bus.emit')],
      db => winner(db).map(({ event, registered, line, provenance }) => ({ event, registered, line, provenance })),
      winnerEvents.map((event, i) => [{ event, registered: `register-winner.ts:${3 + i}`, line: 3, provenance: 'heuristic' }])),
    winner,
  },
  {
    id: 'unindexed-manifest-edit', initial: { 'package.json': '{"name":"fixture-package","description":"zero"}\n' },
    edits: ['one', 'two'].map(description => ({ 'package.json': JSON.stringify({ name: 'fixture-package', description }) + '\n' })),
    noGraphInput: true,
    ...keyed(db => files(db, 'package.json'), [[], [], []], db => functions(db, 'package.json'), [[], [], []]),
  },
  calledFunctionBodyEdit,
  postFallbackReturn,
  twoWinnerReference,
  withdrawnContributor,
];
