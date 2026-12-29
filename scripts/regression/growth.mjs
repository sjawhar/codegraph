import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';

// A case that prints nothing for this long is stopped so the remaining cases can run.
const CASE_LIMIT_SECONDS = 240;
const GROWTH_SIZES = ['0.3', '1.2'];
const GROWTH_TIMES = 8;
const GROWTH_FLOOR_SECONDS = 3;

const [small, big] = GROWTH_SIZES;
const exceeds = (took) => took[big] > GROWTH_FLOOR_SECONDS && took[big] > GROWTH_TIMES * Math.max(took[small], 0.2);
const timing = (took) => `${took[small].toFixed(1)} s at ${small} MB and ${took[big].toFixed(1)} s at ${big} MB`;

export async function checkGrowth({ benchmarkDir, dist, indexRuntimeFlags, kernelShapes, env, fail, report = console.log }) {
  const node = process.execPath;

  function watched(script, size, extra, cases, read) {
    return new Promise((done, failed) => {
      const child = spawn(node, [...indexRuntimeFlags, script, dist, size, ...extra], { env: { ...env, BENCH_CASES: cases.join(',') }, stdio: ['ignore', 'pipe', 'pipe'] });
      const finished = new Map();
      const invalid = new Map();
      let out = '';
      let err = '';
      let hung = false;
      let timer;
      const wait = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          hung = true;
          child.kill('SIGKILL');
        }, CASE_LIMIT_SECONDS * 1000);
      };
      wait();
      child.stdout.on('data', (chunk) => {
        out += chunk;
        const lastLine = out.lastIndexOf('\n') + 1;
        for (const line of out.slice(0, lastLine).split('\n')) {
          for (const [name, took] of read(line)) {
            const mark = line.match(/(?:FAILED:|NOT MEASURED:).*/)?.[0];
            if (mark) invalid.set(name, mark);
            else if (!finished.has(name)) finished.set(name, took);
          }
        }
        out = out.slice(lastLine);
        wait();
      });
      child.stderr.on('data', (chunk) => (err += chunk));
      child.on('error', failed);
      child.on('close', (code) => {
        clearTimeout(timer);
        if (hung) done({ finished, invalid, hung: cases.find((name) => !finished.has(name) && !invalid.has(name)) ?? null, timedOut: true });
        else if (code !== 0) failed(new Error(`${script} failed at ${size} MB:\n${err.slice(0, 2000)}`));
        else done({ finished, invalid, hung: null });
      });
    });
  }

  const seconds = {};
  const firstFailures = new Set();
  function failFirst(name, evidence) {
    firstFailures.add(name);
    fail('GROWTH', name, evidence);
  }
  const routes = new Map();
  const harnesses = [
    ['kernel-languages.mjs', ['', `${kernelShapes},minified`], (out) => [...out.matchAll(/^(\S+)\s+(\S+)\s+([\d.]+) s\s+\d+ symbols/gm)].map(([, language, shape, took]) => [`${language}/${shape}`, Number(took)])],
    ['other-languages.mjs', [], (out) => [...out.matchAll(/^(\S+)\s+([\d.]+) s\s+[\d.]+ MB/gm)].map(([, name, took]) => [name, Number(took)])],
  ];
  for (const [name, extra, read] of harnesses) {
    const script = join(benchmarkDir, name);
    const listed = spawnSync(node, [...indexRuntimeFlags, script, dist, GROWTH_SIZES[0], ...extra], {
      encoding: 'utf8', maxBuffer: 2 ** 30, env: { ...env, BENCH_LIST: '1' },
    });
    if (listed.status !== 0) throw new Error(`${name} could not list its cases:\n${listed.stderr}`);
    const cases = listed.stdout.split('\n').filter(Boolean);
    for (const each of cases) routes.set(each, { script, extra, read });
    for (const size of GROWTH_SIZES) {
      // What is left after a case that hung is run again, so one hang hides nothing after it.
      for (let left = cases; left.length > 0; ) {
        const { finished, invalid, hung } = await watched(script, size, extra, left, read);
        for (const [each, took] of finished) (seconds[each] ??= {})[size] = took;
        for (const [each, reason] of invalid) failFirst(each, `${reason} at ${size} MB`);
        if (hung === null) break;
        failFirst(hung, `printed nothing for ${CASE_LIMIT_SECONDS} s at ${size} MB and was stopped`);
        left = left.slice(left.indexOf(hung) + 1);
      }
    }
  }

  const measured = {};
  for (const name of [...routes.keys()].sort()) {
    const took = seconds[name] ?? {};
    const missingSizes = GROWTH_SIZES.filter((size) => took[size] === undefined);
    if (missingSizes.length < GROWTH_SIZES.length) measured[name] = true;
    if (missingSizes.length) {
      if (!firstFailures.has(name)) failFirst(name, `printed no time at ${missingSizes.join(' or ')} MB`);
      continue;
    }
    if (!exceeds(took)) continue;

    const { script, extra, read } = routes.get(name);
    const recheck = {};
    const missing = [];
    for (const size of GROWTH_SIZES) {
      try {
        const { finished, invalid, timedOut } = await watched(script, size, extra, [name], read);
        if (timedOut) missing.push(`timed out at ${size} MB`);
        else if (invalid.has(name)) missing.push(`${invalid.get(name)} at ${size} MB`);
        else if (!finished.has(name)) missing.push(`printed no time at ${size} MB`);
        else recheck[size] = finished.get(name);
      } catch (error) {
        missing.push(error.message);
      }
    }
    if (missing.length) {
      fail('GROWTH', name, `first ${timing(took)}; recheck ${missing.join(', ')}`);
      continue;
    }
    const evidence = `first ${timing(took)}; recheck ${timing(recheck)}`;
    if (exceeds(recheck)) fail('GROWTH', name, evidence);
    else report(`GROWTH ${name} recovered: ${evidence}`);
  }
  return measured;
}
