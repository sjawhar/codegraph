const { mkdirSync, writeFileSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');

function put(root, path, content) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content, { flag: 'wx' });
}

// The two source files are from the public "a sync that wires a function into
// a field" test (__tests__/go-func-field-dispatch.test.ts).
const refresh = `package refresh

import "context"

type Group struct{ Source string }

type Options struct {
  Mech     string
  Interval int
  RefreshF func(ctx context.Context) ([]*Group, error)
}

type Discovery struct {
  interval int
  refreshf func(ctx context.Context) ([]*Group, error)
}

func NewDiscovery(opts Options) *Discovery {
  return &Discovery{
    interval: opts.Interval,
    refreshf: opts.RefreshF,
  }
}

func (d *Discovery) Run(ctx context.Context) {
  d.refresh(ctx)
}

func (d *Discovery) refresh(ctx context.Context) ([]*Group, error) {
  tgs, err := d.refreshf(ctx)
  return tgs, err
}
`;

function gce(wired) {
  const options = wired ? 'Mech: "gce", RefreshF: refreshInstances' : 'Mech: "gce"';
  return `package gce

import (
  "context"

  "example.com/app/discovery/refresh"
)

func refreshInstances(ctx context.Context) ([]*refresh.Group, error) { return nil, nil }

func NewDiscovery() *refresh.Discovery {
  return refresh.NewDiscovery(refresh.Options{${options}})
}
`;
}

function prepare(scratch) {
  mkdirSync(scratch, { mode: 0o700 });
  put(scratch, 'body/paths.json', JSON.stringify(['discovery/gce/gce.go']));
  put(scratch, 'ownership/paths.json', JSON.stringify(['a_receiver.go']));
  for (const side of ['base', 'target']) {
    const body = join(scratch, 'body', side);
    put(body, 'go.mod', 'module example.com/app\n\ngo 1.22\n');
    put(body, 'discovery/refresh/refresh.go', refresh);
    put(body, 'discovery/gce/gce.go', gce(side === 'target'));

    const ownership = join(scratch, 'ownership', side);
    put(ownership, 'go.mod', 'module example.test/e1control\n\ngo 1.22\n');
    put(ownership, 'a_receiver.go', `//go:build linux\n\npackage control\n\ntype ${side === 'target' ? 'Service' : 'Unrelated'} struct{}\n\nfunc e1OwnershipAnchor() { e1OwnershipLeaf() }\nfunc e1OwnershipLeaf() {}\n`);
    put(ownership, 'z_receiver.go', '//go:build !linux\n\npackage control\n\ntype Service struct{}\n');
    put(ownership, 'method.go', 'package control\n\nfunc (Service) E1Scope() {}\n');
    put(ownership, 'iface.go', 'package control\n\ntype Contract interface{ E1Scope() }\n');
    put(ownership, 'permanent.go', 'package control\n\ntype Permanent struct{}\n');
    put(ownership, 'permanent_method.go', 'package control\n\nfunc (Permanent) E1Retained() {}\n');
  }
  return { body: 2, ownership: 2 };
}

function census(path, fixture) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare(`SELECT count(*) AS count
      FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
      WHERE e.kind = ? AND s.file_path = ? AND s.name = ? AND t.file_path = ? AND t.name = ?
        AND CASE WHEN json_valid(e.metadata) THEN json_extract(e.metadata, '$.synthesizedBy') END = ?`);
    const count = (...args) => rows.get(...args).count;
    if (fixture === 'body') return {
      funcField: count('calls', 'discovery/refresh/refresh.go', 'refresh', 'discovery/gce/gce.go', 'refreshInstances', 'go-func-field'),
    };
    return {
      oldOwner: count('contains', 'z_receiver.go', 'Service', 'method.go', 'E1Scope', 'go-method-contains'),
      newOwner: count('contains', 'a_receiver.go', 'Service', 'method.go', 'E1Scope', 'go-method-contains'),
      retained: count('contains', 'permanent.go', 'Permanent', 'permanent_method.go', 'E1Retained', 'go-method-contains'),
      oldConformance: count('implements', 'z_receiver.go', 'Service', 'iface.go', 'Contract', 'go-implements'),
      newConformance: count('implements', 'a_receiver.go', 'Service', 'iface.go', 'Contract', 'go-implements'),
      downstreamDispatch: count('calls', 'iface.go', 'E1Scope', 'method.go', 'E1Scope', 'interface-impl'),
    };
  } finally {
    db.close();
  }
}

function expected(fixture, edited) {
  const target = Number(edited);
  if (fixture === 'body') return { funcField: target };
  return {
    oldOwner: 1 - target, newOwner: target, retained: 1,
    oldConformance: 1 - target, newConformance: target, downstreamDispatch: 1,
  };
}

function check(fixture, direction, basePath, candidatePath, oraclePath) {
  const base = census(basePath, fixture);
  const candidate = census(candidatePath, fixture);
  const oracle = census(oraclePath, fixture);
  const forward = direction === 'forward';
  const before = expected(fixture, !forward);
  const after = expected(fixture, forward);
  const preconditions = Object.keys(before).every(key => base[key] === before[key] && oracle[key] === after[key]);
  const mismatches = Object.keys(after).filter(key => candidate[key] !== oracle[key]);
  console.log(JSON.stringify({ fixture, direction, preconditions, mismatches, base, candidate, oracle }));
  // 2 means the fresh builds did not exhibit the expected cause. 1 means the
  // candidate differed from a fixture that independently proved that cause.
  if (!preconditions) process.exitCode = 2;
  else if (mismatches.length) process.exitCode = 1;
}

const [command, ...args] = process.argv.slice(2);
try {
  if (command === 'prepare' && args.length === 1) {
    console.log(JSON.stringify(prepare(resolve(args[0]))));
  } else if (command === 'check' && args.length === 5 && ['body', 'ownership'].includes(args[0]) &&
      ['forward', 'reverse'].includes(args[1])) {
    check(...args);
  } else {
    console.error('usage: e1-synthesis-control.cjs prepare NEW_SCRATCH | check body|ownership forward|reverse BASE_DB CANDIDATE_DB ORACLE_DB');
    process.exitCode = 2;
  }
} catch {
  console.error('unreadable-synthesis-control');
  process.exitCode = 2;
}
