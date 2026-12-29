const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const { basename, dirname, join, resolve } = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { isMainThread, threadId } = require('node:worker_threads');

const fixtureRepo = 'example.invalid/codegraph/class-checks';
const stageSetting = process.env.CODEGRAPH_INPUT_CONTROL_STAGE;

function isPrivateSource(root, fixture) {
  return typeof root === 'string' && basename(root) === 'source' &&
    dirname(dirname(root)) === join(fixture, 'store', fixtureRepo, 'bases') &&
    /^\.building-[a-zA-Z0-9]{6}$/.test(basename(dirname(root)));
}

async function seedStage(root, stage) {
  assert(isPrivateSource(root, stage.fixture) && fs.realpathSync(root) === root, 'wrong private fixture source');
  const git = (...args) => childProcess.execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  assert.equal(git('rev-parse', '--show-toplevel', 'HEAD'), `${root}\n${stage.commit}\n`);
  const files = Object.entries(stage.files);
  if (files.length) {
    for (const [file] of files) {
      assert(file.split('/').every(part => /^[\w.-]+$/.test(part) && !['.', '..', '.git'].includes(part)),
        `invalid fixture seed path: ${file}`);
    }
    const exclude = join(root, '.git', 'info', 'exclude');
    fs.mkdirSync(dirname(exclude), { recursive: true });
    fs.appendFileSync(exclude, files.map(([file]) => `\n/${file}\n`).join(''));
    for (const [file, contents] of files) {
      assert.equal(git('check-ignore', '--', file), `${file}\n`);
      const path = join(root, file);
      assert.equal(fs.realpathSync(dirname(path)), dirname(path));
      fs.writeFileSync(path, contents, { flag: 'wx' });
    }
  }
  assert.equal(git('status', '--porcelain=v1', '--untracked-files=all'), '', 'seeding changed the Git population');
  if (stage.snapshot) {
    assert.equal(stage.snapshot, join(stage.fixture, 'snapshot.json'));
    const { writeSnapshot } = await import('./audit-reads.mjs');
    writeSnapshot(root, stage.snapshot);
    const captured = JSON.parse(fs.readFileSync(stage.snapshot, 'utf8'));
    captured.gitInfoExcludeSha256 = createHash('sha256')
      .update(fs.readFileSync(join(root, '.git', 'info', 'exclude'))).digest('hex');
    fs.writeFileSync(stage.snapshot, `${JSON.stringify(captured, null, 2)}\n`);
  }
}

function observeStage(stage) {
  assert.equal(stage.receipt, join(stage.fixture, 'base-stage.jsonl'));
  const checkout = [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.attributesFile=/dev/null',
    'checkout', '--quiet', '--detach', stage.commit,
  ];
  let root;
  const exec = childProcess.execFileSync;
  childProcess.execFileSync = function (command, args, options) {
    const result = exec.call(this, command, args, options);
    if (command !== 'git' || args?.[0] !== '-C' || !isPrivateSource(args[1], stage.fixture) ||
        !isDeepStrictEqual(args.slice(2), checkout)) return result;
    assert(root === undefined, 'private fixture checked out twice');
    // Fixture setup and snapshot reads belong to a separate process, outside the builder inventory.
    exec(process.execPath, [__filename, args[1]], { env: { ...process.env, NODE_OPTIONS: '' } });
    root = args[1];
    if (stage.order) {
      const order = { ...stage.order, directory: join(root, 'src') };
      process.env.CODEGRAPH_INPUT_CONTROL_ORDER = JSON.stringify(order);
      installOrder(order);
    }
    if (stage.workerFile) {
      assert(Object.hasOwn(stage.files, stage.workerFile), 'worker probe must name a seeded file');
      process.env.CODEGRAPH_INPUT_CONTROL_WORKER_READ = join(root, stage.workerFile);
    }
    return result;
  };

  const mkdtemp = fs.mkdtempSync;
  fs.mkdtempSync = function (prefix, ...args) {
    const buildState = mkdtemp.call(this, prefix, ...args);
    if (root && prefix === join(root, '.codegraph-build-')) {
      fs.writeFileSync(stage.receipt, `${JSON.stringify({
        token: stage.token, commit: stage.commit, pid: process.pid, root, buildState,
      })}\n`, { flag: 'wx' });
    }
    return buildState;
  };
  syncBuiltinESMExports();
}

function installOrder({ directory, order, receipt }) {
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

if (require.main === module) {
  seedStage(process.argv[2], JSON.parse(stageSetting)).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
} else {
  if (isMainThread && stageSetting && isDeepStrictEqual(process.argv.slice(2), ['base', 'build', '--repo', fixtureRepo])) {
    observeStage(JSON.parse(stageSetting));
  }
  if (!isMainThread && process.env.CODEGRAPH_INPUT_CONTROL_WORKER_READ) {
    fs.readFileSync(process.env.CODEGRAPH_INPUT_CONTROL_WORKER_READ);
  }
  if (process.env.CODEGRAPH_INPUT_CONTROL_ORDER) {
    installOrder(JSON.parse(process.env.CODEGRAPH_INPUT_CONTROL_ORDER));
  }
}
