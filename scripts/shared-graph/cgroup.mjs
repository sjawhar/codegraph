import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmdirSync, statfsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const cgroup2Magic = 0x63677270;

function unknown(message) {
  return new Error(`UNKNOWN: c-r3 cgroup I/O measurement: ${message}`);
}

function snapshot(group) {
  const events = readFileSync(join(group, 'cgroup.events'), 'utf8');
  if (!/^populated 0$/m.test(events)) throw unknown(`${group} still has a running process`);
  const text = readFileSync(join(group, 'io.stat'), 'utf8');
  const bytes = new Map();
  for (const line of text.split('\n').map((row) => row.trim()).filter(Boolean)) {
    const match = /^(\d+:\d+)(?:\s+(.+))?$/.exec(line);
    if (!match || bytes.has(match[1])) throw unknown(`malformed io.stat in ${group}: ${line}`);
    const [, device, stats] = match;
    const writes = stats === undefined ? '0' : /(?:^|\s)wbytes=(\d+)(?:\s|$)/.exec(stats)?.[1];
    if (writes === undefined) throw unknown(`missing wbytes in ${group}: ${line}`);
    bytes.set(device, BigInt(writes));
  }
  return { text, bytes };
}

export function ioMeasurement(parent, scratch, run, options) {
  let root;
  let device;
  try {
    if (process.platform !== 'linux') throw new Error('Linux cgroup v2 is required');
    root = realpathSync(parent);
    if (statfsSync(root).type !== cgroup2Magic) throw new Error(`${root} is not a cgroup v2 filesystem`);
    const enabled = readFileSync(join(root, 'cgroup.subtree_control'), 'utf8').trim().split(/\s+/);
    if (!enabled.includes('io')) throw new Error(`${root} does not delegate the io controller to children`);
    // Count the mounted device, not both it and its underlying RAID members.
    device = run('findmnt', ['-n', '-o', 'MAJ:MIN', '-T', scratch], options).stdout.toString().trim();
    if (!/^\d+:\d+$/.test(device)) throw new Error(`cannot identify the block device for ${scratch}`);
  } catch (error) {
    throw unknown(error.message);
  }

  return (label, cli, args, options) => {
    let group;
    try {
      group = mkdtempSync(join(root, `codegraph-${label}-`));
      const before = snapshot(group);
      if ([...before.bytes.values()].some((bytes) => bytes !== 0n)) throw unknown(`${group} was not fresh`);
      const result = run('sh', [
        '-c', 'printf "%s\\n" "$$" > "$1/cgroup.procs" || exit 125; shift; exec "$@"',
        'join-codegraph-cgroup', group, cli, ...args,
      ], options, { permitFailure: true });
      if (result.status === 125) throw unknown(`cannot move the init process to ${group}: ${result.stderr}`);
      if (result.status !== 0) throw new Error(`${label} init exited ${result.status ?? result.signal}: ${result.stderr}`);
      // Keep writeback attributed to the live measurement group without
      // flushing the whole shared filesystem with syncfs.
      const state = join(options.cwd, options.env.CODEGRAPH_DIR);
      const files = readdirSync(state, { withFileTypes: true }).filter(entry => entry.isFile());
      if (!files.some(entry => entry.name.endsWith('.db'))) throw unknown(`no database files in ${state}`);
      const flush = run('sync', ['--', state, ...files.map(entry => join(state, entry.name)), options.env.CODEGRAPH_TRACE_PARSE],
        options, { permitFailure: true });
      if (flush.status !== 0) throw unknown(`sync of init outputs failed: ${flush.stderr}`);
      const after = snapshot(group);
      writeFileSync(join(scratch, `${label}.io.stat.before`), before.text);
      writeFileSync(join(scratch, `${label}.io.stat.after`), after.text);
      return { ...result, device, writes: after.bytes.get(device) ?? 0n };
    } catch (error) {
      if (error.code) throw unknown(error.message);
      throw error;
    } finally {
      if (group) {
        try {
          rmdirSync(group);
        } catch (error) {
          // Do not kill unknown processes or mask the failure that left the group populated.
          console.error(`Could not remove measurement cgroup ${group}: ${error.message}`);
        }
      }
    }
  };
}
