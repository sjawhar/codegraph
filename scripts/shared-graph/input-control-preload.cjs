const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const { resolve } = require('node:path');
const { isMainThread, threadId } = require('node:worker_threads');

if (!isMainThread && process.env.CODEGRAPH_INPUT_CONTROL_WORKER_READ) {
  fs.readFileSync(process.env.CODEGRAPH_INPUT_CONTROL_WORKER_READ);
}

if (process.env.CODEGRAPH_INPUT_CONTROL_ORDER) {
  const { directory, order, receipt } = JSON.parse(process.env.CODEGRAPH_INPUT_CONTROL_ORDER);
  const readdir = fs.readdirSync;
  const append = fs.appendFileSync;

  fs.readdirSync = function (...args) {
    const entries = Reflect.apply(readdir, this, args);
    if (typeof args[0] !== 'string' || resolve(args[0]) !== directory) return entries;
    const name = (entry) => typeof entry === 'string' ? entry : entry.name;
    const positions = order.map((file) => entries.findIndex((entry) => name(entry) === file));
    if (positions.includes(-1)) return entries;
    const sortedPositions = [...positions].sort((a, b) => a - b);
    const returned = [...entries];
    for (let index = 0; index < positions.length; index++) returned[sortedPositions[index]] = entries[positions[index]];
    append(receipt, JSON.stringify({ pid: process.pid, threadId, directory, names: sortedPositions.map((index) => name(returned[index])) }) + '\n');
    return returned;
  };
  syncBuiltinESMExports();
}
