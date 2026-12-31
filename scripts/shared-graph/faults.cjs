// Activate only in a child used by check-repair.mjs.
const fs = require('node:fs');
const plan = JSON.parse(process.env.CODEGRAPH_HARNESS_FAULT || 'null');
if (plan) {
  globalThis[Symbol.for('codegraph.shared.verification-window')] = ({ window, edge, route }) => {
    if (window !== plan.window || edge !== 'start' || (plan.route && route !== plan.route)) return;
    fs.writeFileSync(plan.reached, `${route}/${window}\n`, { flag: 'wx' });
    if (plan.kind === 'kill') process.kill(process.pid, 'SIGKILL');
    if (plan.kind === 'throw') throw Object.assign(new Error('planted verification failure'), { code: 'EIO' });
  };
}
