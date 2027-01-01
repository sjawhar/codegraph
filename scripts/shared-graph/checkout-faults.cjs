const fs = require('node:fs');
const cp = require('node:child_process');
const fault = JSON.parse(process.env.CODEGRAPH_HARNESS_FAULT ?? 'null');

if (fault?.edit) {
  globalThis[Symbol.for('codegraph.shared.verification-window')] = ({ route, window, edge }) => {
    if (route !== 'attachment' || window !== 'late-revalidation' || edge !== 'end') return;
    fs.appendFileSync(fault.edit, '\nexport function lateChange() { return 2; }\n');
    fs.writeFileSync(fault.receipt, `${route}/${window}/${edge}`);
  };
} else if (fault?.receipt) {
  const original = cp.execFileSync;
  cp.execFileSync = function (command, args, options) {
    const index = args?.indexOf('worktree') ?? -1;
    if (command === 'git' && index >= 0 && args[index + 1] === 'add') {
      original(command, [...args.slice(0, index + 2), '--no-checkout', ...args.slice(index + 2)], options);
      const source = args.at(-2);
      if (fault.lockInitializing) {
        original(command, [...args.slice(0, index), 'worktree', 'lock', '--reason', 'initializing', '--', source], options);
      }
      fs.writeFileSync(fault.receipt, source);
      process.kill(process.pid, 'SIGKILL');
    }
    return original(command, args, options);
  };
}
