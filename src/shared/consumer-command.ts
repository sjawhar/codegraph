import { spawnSync } from 'node:child_process';

export function runConsumerCommand(...args: string[]): boolean {
  const result = spawnSync('codegraph-bases', args, {
    encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
  });
  if (result.status === 0) {
    if (args[0] === 'marks' && result.stderr?.trim()) console.error(result.stderr.trim());
    return true;
  }
  const detail = result.stderr?.trim() || result.error?.message || `exit ${result.status ?? result.signal}`;
  console.error(`codegraph-bases ${args[0]} failed: ${detail}`);
  return false;
}
