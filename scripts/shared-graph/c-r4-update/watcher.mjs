// c-r4-update receipt watcher (plan t3s; architect decision 99 with its start events).
//
// While `codegraph base update` runs, the watcher reads two traces as they grow:
//  - the shared phase trace (CODEGRAPH_TRACE_SHARED_PHASES): each line becomes a numbered start or completion
//    receipt, uploaded in order as the event happens;
//  - the resolve trace (CODEGRAPH_TRACE_RESOLVE): at the first line that equals the named path exactly, it
//    uploads a violation record at once, without waiting for resolution, for a pending receipt upload or for
//    the update to end. The record holds the named path, the Job name, the pod UID, the arm's commit, the
//    line's number in the trace, a clock timestamp read at that moment and the seconds since the update
//    started. It is its own object, created without overwriting; a failed upload calls onFatal, which stops
//    the update, and the watcher's state becomes UNKNOWN.
// The watcher runs in the pod's driver process, not in the update's process, so a killed update leaves the
// record that was already uploaded.
import { closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, readSync, writeSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const NEWLINE = 0x0a;

// Reads the complete lines appended to one file since the last call.
class LineTail {
  constructor(path) {
    this.path = path;
    this.fd = undefined;
    this.position = 0;
    this.pending = Buffer.alloc(0);
    this.lines = 0;
  }

  read() {
    if (this.fd === undefined) {
      if (!existsSync(this.path)) return [];
      this.fd = openSync(this.path, 'r');
    }
    const chunks = [this.pending];
    const buffer = Buffer.allocUnsafe(1 << 16);
    for (;;) {
      const count = readSync(this.fd, buffer, 0, buffer.length, this.position);
      if (count === 0) break;
      this.position += count;
      chunks.push(Buffer.from(buffer.subarray(0, count)));
    }
    const data = Buffer.concat(chunks);
    const lines = [];
    let start = 0;
    for (let index = data.indexOf(NEWLINE); index !== -1; index = data.indexOf(NEWLINE, start)) {
      lines.push(data.subarray(start, index).toString('utf8'));
      start = index + 1;
    }
    this.pending = Buffer.from(data.subarray(start));
    this.lines += lines.length;
    return lines;
  }

  close() {
    if (this.fd !== undefined) closeSync(this.fd);
    this.fd = undefined;
  }
}

function numericCounts(entry) {
  const counts = {};
  for (const [key, value] of Object.entries(entry)) {
    if (key !== 'phase' && key !== 'event' && key !== 'wallMs' && typeof value === 'number') counts[key] = value;
  }
  return counts;
}

export class Watcher {
  constructor({ phaseTrace, resolveTrace, named, identity, store, updateStartedAt, pollMs = 200, onFatal, clock = () => new Date() }) {
    if (typeof named !== 'string' || named.length === 0 || /[\r\n]/.test(named)) throw new Error('the named path is one non-empty line');
    this.phases = new LineTail(phaseTrace);
    this.resolved = new LineTail(resolveTrace);
    this.named = named;
    this.identity = identity;
    this.store = store;
    this.updateStartedAt = updateStartedAt;
    this.pollMs = pollMs;
    this.onFatal = onFatal;
    this.clock = clock;
    this.state = 'running';
    this.sequence = 0;
    this.receiptChain = Promise.resolve();
    this.violationUpload = undefined;
    this.violation = undefined;
    this.timer = undefined;
    this.malformedPhaseLines = 0;
    this.completeLine = undefined;
    this.phaseEvents = [];
  }

  // How far the update got, by the plan's rule: its completed phases in order, and its last started phase, the
  // latest start that no completion of the same phase follows (a lower bound, never the phase at a stop).
  reached() {
    const completedPhases = [];
    let lastStartedPhase = null;
    this.phaseEvents.forEach(({ phase, event }, index) => {
      if (event === 'complete') completedPhases.push(phase);
      else if (!this.phaseEvents.slice(index + 1).some((later) => later.phase === phase && later.event === 'complete')) lastStartedPhase = phase;
    });
    return { completedPhases, lastStartedPhase };
  }

  start() {
    const tick = () => {
      try { this.poll(); } catch (error) { this.fatal(`watcher read failed: ${error.message}`); }
      if (this.timer !== undefined) this.timer = setTimeout(tick, this.pollMs);
    };
    this.timer = setTimeout(tick, 0);
  }

  poll() {
    for (const line of this.resolved.read()) {
      const number = this.resolved.lines - (this.resolvedBacklog ?? 0);
      this.resolvedBacklog = (this.resolvedBacklog ?? 0);
      if (line.startsWith('#complete ')) this.completeLine = { line: number, text: line };
      if (this.violationUpload === undefined && line === this.named) this.recordViolation(number);
    }
    for (const line of this.phases.read()) this.recordPhase(line);
  }

  // Line numbers are counted per line as read; resolvedBacklog stays 0 and keeps the formula explicit.
  recordViolation(traceLine) {
    const at = this.clock();
    const record = {
      kind: 'c-r4-update violation',
      path: this.named,
      job: this.identity.job,
      podUid: this.identity.podUid,
      commit: this.identity.commit,
      traceLine,
      timestamp: at.toISOString(),
      secondsSinceUpdateStart: (at.getTime() - this.updateStartedAt) / 1000,
    };
    this.violationUpload = Promise.resolve()
      .then(() => this.store.putViolation(record))
      .then((stored) => { this.violation = { ...record, stored }; },
        (error) => { this.fatal(`violation record upload failed: ${error?.message ?? error}`); });
  }

  recordPhase(line) {
    let entry;
    try { entry = JSON.parse(line); } catch { this.malformedPhaseLines += 1; return; }
    if (!entry || typeof entry.phase !== 'string' || (entry.event !== 'start' && entry.event !== 'complete')) {
      this.malformedPhaseLines += 1;
      return;
    }
    const sequence = ++this.sequence;
    this.phaseEvents.push({ phase: entry.phase, event: entry.event });
    const receipt = {
      sequence,
      event: entry.event,
      phase: entry.phase,
      timestamp: this.clock().toISOString(),
      wallSeconds: entry.event === 'start' ? 0 : Number(entry.wallMs ?? 0) / 1000,
      counts: numericCounts(entry),
      job: this.identity.job,
      podUid: this.identity.podUid,
      commit: this.identity.commit,
    };
    this.receiptChain = this.receiptChain.then(async () => {
      let failure;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try { await this.store.putReceipt(sequence, receipt); return; } catch (error) { failure = error; }
        await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
      }
      this.fatal(`phase receipt ${sequence} upload failed: ${failure?.message ?? failure}`);
    });
  }

  fatal(reason) {
    if (this.state === 'UNKNOWN') return;
    this.state = 'UNKNOWN';
    this.fatalReason = reason;
    try { this.onFatal?.(reason); } catch { /* the caller's stop path is best effort */ }
  }

  async stop() {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    try { this.poll(); } catch (error) { this.fatal(`watcher read failed: ${error.message}`); }
    await this.violationUpload;
    await this.receiptChain;
    this.resolved.close();
    this.phases.close();
    if (this.state === 'running') this.state = 'stopped';
    return {
      state: this.state,
      fatalReason: this.fatalReason,
      violation: this.violation,
      receipts: this.sequence,
      resolveLines: this.resolved.lines,
      completeLine: this.completeLine,
      malformedPhaseLines: this.malformedPhaseLines,
    };
  }
}

// A create-only store in a local directory: the test double for the run's protected observations.
export class DirectoryStore {
  constructor(directory) { this.directory = directory; }

  async create(name, body) {
    mkdirSync(this.directory, { recursive: true });
    const fd = openSync(join(this.directory, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try { writeSync(fd, body); } finally { closeSync(fd); }
    return { name };
  }

  async putViolation(record) { return this.create('violation.json', JSON.stringify(record) + '\n'); }

  async putReceipt(sequence, receipt) {
    return this.create(`phase-${String(sequence).padStart(4, '0')}.json`, JSON.stringify(receipt) + '\n');
  }
}

// The pod's store: objects under gs://<bucket>/<prefix>/, each created with ifGenerationMatch=0. With a
// collector certificate, a private record is sealed with authenticated CMS (AES-256-GCM) before it leaves.
export class GcsStore {
  constructor({ bucket, prefix, collectorCert, tokenUrl = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token' }) {
    this.bucket = bucket;
    this.prefix = prefix.replace(/\/+$/, '');
    this.collectorCert = collectorCert;
    this.tokenUrl = tokenUrl;
    this.token = undefined;
  }

  async accessToken() {
    if (this.token && this.token.expires > Date.now() + 60_000) return this.token.value;
    const response = await fetch(this.tokenUrl, { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`metadata token: HTTP ${response.status}`);
    const body = await response.json();
    this.token = { value: body.access_token, expires: Date.now() + body.expires_in * 1000 };
    return this.token.value;
  }

  async create(name, bytes) {
    const object = `${this.prefix}/${name}`;
    const url = `https://storage.googleapis.com/upload/storage/v1/b/${this.bucket}/o?uploadType=media&ifGenerationMatch=0&name=${encodeURIComponent(object)}`;
    let failure;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = await fetch(url, {
          method: 'POST', body: bytes, signal: AbortSignal.timeout(60_000),
          headers: { Authorization: `Bearer ${await this.accessToken()}`, 'Content-Type': 'application/octet-stream' },
        });
        if (response.ok) {
          const stored = await response.json();
          if (stored.name !== object || Number(stored.size) !== bytes.length) throw new Error(`storage stored ${stored.name} ${stored.size}`);
          return { object, generation: stored.generation, timeCreated: stored.timeCreated, size: Number(stored.size) };
        }
        if (response.status === 412 && attempt > 0) {
          // An earlier attempt may have created it: accept only identical bytes.
          const existing = await this.read(object);
          if (existing.bytes.equals(bytes)) return { object, generation: existing.generation, timeCreated: existing.timeCreated, size: bytes.length };
        }
        throw new Error(`storage create ${object}: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
      } catch (error) {
        failure = error;
        if (/HTTP 4(0[0-9]|1[0-1]|1[3-9])/.test(String(error.message))) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
    }
    throw failure;
  }

  async read(object) {
    const headers = { Authorization: `Bearer ${await this.accessToken()}` };
    const base = `https://storage.googleapis.com/storage/v1/b/${this.bucket}/o/${encodeURIComponent(object)}`;
    const meta = await (await fetch(base, { headers })).json();
    const data = Buffer.from(await (await fetch(`${base}?alt=media&ifGenerationMatch=${meta.generation}`, { headers })).arrayBuffer());
    return { bytes: data, generation: meta.generation, timeCreated: meta.timeCreated };
  }

  seal(plain) {
    const result = spawnSync('openssl', ['cms', '-encrypt', '-binary', '-aes-256-gcm', '-outform', 'DER', this.collectorCert],
      { input: plain, maxBuffer: 1 << 30 });
    if (result.status !== 0) throw new Error(`openssl cms -encrypt failed: ${String(result.stderr).slice(0, 200)}`);
    return result.stdout;
  }

  async putViolation(record) {
    const plain = Buffer.from(JSON.stringify(record) + '\n');
    return this.collectorCert ? this.create('violation.p7m', this.seal(plain)) : this.create('violation.json', plain);
  }

  async putReceipt(sequence, receipt) {
    return this.create(`phase-${String(sequence).padStart(4, '0')}.json`, Buffer.from(JSON.stringify(receipt) + '\n'));
  }

  async putFile(name, path, { private: sealed = false } = {}) {
    const bytes = readFileSync(path);
    return sealed && this.collectorCert ? this.create(`${name}.p7m`, this.seal(bytes)) : this.create(name, bytes);
  }
}
