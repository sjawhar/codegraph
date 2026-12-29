import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SharedCheckout } from './config';
import { atomicWrite, ownedDirectory } from './files';

export function registerOverlay(checkout: Pick<SharedCheckout, 'repoDir' | 'root'>, generation: string, engineHash: string): void {
  const root = fs.realpathSync(checkout.root);
  const key = createHash('sha256').update(root).digest('hex');
  const registry = path.join(checkout.repoDir, 'overlays');
  ownedDirectory(registry);
  atomicWrite(path.join(registry, `${key}.json`), JSON.stringify({
    checkout: root, generation, engine: engineHash, lastCommand: Date.now(),
  }));
}
