import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { O_PATH, openPodPolicyAt, readPinnedPolicyBytes, readPodPolicyLink, sourceVersion } from './source-witness-linux';

interface PolicyLink {
  path: string;
  target: string;
  uid: number;
  version: string;
}

export interface PolicyFileReceipt {
  input: string;
  links: PolicyLink[];
  final?: { path: string; uid: number; mode: number; version: string; sha256: string };
}

export function policyDigest(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function podPolicyOwners(): Set<number> {
  const owners = new Set([0, process.geteuid!()]);
  const uidMap = fs.readFileSync('/proc/self/uid_map', 'utf8').trim().split(/\s+/);
  if (uidMap.join(' ') !== '0 0 4294967295') {
    // A user namespace reports every unmapped owner as overflowuid. The mode
    // checks along the path still disallow changes by other namespace users.
    const overflow = fs.readFileSync('/proc/sys/kernel/overflowuid', 'utf8').trim();
    if (!/^\d+$/.test(overflow) || Number(overflow) >= 2 ** 32 - 1) {
      throw new Error('Cannot identify the pod policy overflow owner');
    }
    owners.add(Number(overflow));
  }
  return owners;
}

function checkOwner(st: fs.BigIntStats, owners: Set<number>, name: string): void {
  // Linux ignores symlink mode bits. Its containing directory controls who
  // can replace it, and every resolved target gets its own permission check.
  if (!owners.has(Number(st.uid)) || (!st.isSymbolicLink() && (st.mode & 0o022n) !== 0n)) {
    throw new Error(`Unsafe ownership or permissions on pod Git policy ${name}`);
  }
}

function components(filename: string): string[] {
  if (/[\0\ufffd]/.test(filename)) throw new Error('Invalid pod Git policy path');
  const parts = filename.split('/').filter(Boolean);
  if (filename.endsWith('/')) parts.push('.');
  return parts;
}

/** Called only for a fixed pod input or an include from captured pod config. */
export function capturePodPolicy(input: string, checkout: string, checkoutFd: number, owners: Set<number>) {
  if (!path.isAbsolute(input)) throw new Error('Expected an absolute pod Git policy path');
  const held = fs.fstatSync(checkoutFd, { bigint: true });
  const receipt: PolicyFileReceipt = { input, links: [] };
  let pending = components(input);
  const dirs = [{ fd: fs.openSync('/', O_PATH | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW), name: '/' }];
  try {
    checkOwner(fs.fstatSync(dirs[0]!.fd, { bigint: true }), owners, '/');
    while (pending.length) {
      const component = pending.shift()!;
      if (component === '.') continue;
      if (component === '..') {
        if (dirs.length > 1) fs.closeSync(dirs.pop()!.fd);
        continue;
      }
      const parent = dirs.at(-1)!;
      const name = path.join(parent.name, component);
      if (name === checkout || name.startsWith(`${checkout}/`)) throw new Error('Pod Git policy enters the held checkout');
      let fd: number;
      try { fd = openPodPolicyAt(parent.fd, component); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { receipt, bytes: undefined };
        throw error;
      }
      let keepOpen = false;
      try {
        const st = fs.fstatSync(fd, { bigint: true });
        checkOwner(st, owners, name);
        if (st.isSymbolicLink()) {
          if (receipt.links.length === 8) throw new Error('Pod Git policy exceeds eight symbolic links');
          const version = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
          const target = readPodPolicyLink(fd);
          const current = fs.fstatSync(fd, { bigint: true });
          if (!target || current.size !== st.size || current.mtimeNs !== st.mtimeNs ||
              current.ctimeNs !== st.ctimeNs || current.uid !== st.uid) {
            throw new Error('Unqualified pod Git policy link');
          }
          receipt.links.push({ path: name, target, uid: Number(st.uid), version });
          if (path.isAbsolute(target)) {
            while (dirs.length > 1) fs.closeSync(dirs.pop()!.fd);
          }
          pending = [...components(target), ...pending];
        } else if (pending.length && st.isDirectory()) {
          if (st.dev === held.dev && st.ino === held.ino) throw new Error('Pod Git policy enters the held checkout');
          dirs.push({ fd, name });
          keepOpen = true;
        } else {
          const version = sourceVersion(fd);
          if (pending.length || !st.isFile() || !version) throw new Error('Unqualified pod Git policy file');
          const current = fs.fstatSync(fd, { bigint: true });
          checkOwner(current, owners, name);
          const bytes = readPinnedPolicyBytes(fd, version);
          receipt.final = {
            path: name, uid: Number(current.uid), mode: Number(current.mode & 0o7777n),
            version: version.key, sha256: policyDigest(bytes),
          };
          return { receipt, bytes };
        }
      } finally {
        if (!keepOpen) fs.closeSync(fd);
      }
    }
    throw new Error('Pod Git policy does not name a file');
  } finally {
    for (const { fd } of dirs) fs.closeSync(fd);
  }
}
