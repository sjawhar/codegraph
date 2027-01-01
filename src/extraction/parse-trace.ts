import * as fs from 'node:fs';
import * as path from 'node:path';

// Opens the trace to append to it. Non-blocking: a named pipe with no reader
// fails at once (ENXIO) instead of waiting for one.
const APPEND = fs.constants.O_WRONLY | fs.constants.O_APPEND | (fs.constants.O_NONBLOCK ?? 0);
// Creates it as a new file: never through a link, never over a file already there.
const CREATE = APPEND | fs.constants.O_CREAT | fs.constants.O_EXCL;

/** A file as the file system knows it, whatever name reaches it. */
interface Identity {
  readonly dev: bigint;
  readonly ino: bigint;
}

function sameFile(a: Identity, b: Identity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** The file `file` names, following links, or undefined when it names none that can be read. */
function identityOf(file: string): fs.BigIntStats | undefined {
  try {
    return fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

/** Whether `realPath`, a path with every link resolved, is the folder `root` or inside it. */
function isWithin(root: Identity, realPath: string): boolean {
  for (let dir = realPath; ; dir = path.dirname(dir)) {
    const folder = identityOf(dir);
    if (folder && sameFile(folder, root)) return true;
    if (path.dirname(dir) === dir) return false;
  }
}

/** Whether the name `file` is the folder `root` or a name in it, with no link followed. */
function isNamedWithin(root: string, file: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(file));
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/**
 * The parse trace of one indexing run: CODEGRAPH_TRACE_PARSE, checked when the
 * run starts (ParseTrace.start), with nothing kept from an earlier run.
 *
 * The run writes the trace only to a regular file with one name, named outside
 * the project and outside it once every link is resolved. Indexing knows that
 * file by its device and inode, so every name that reaches it is the same
 * file, and never reads it (exclude): a name in the project that is a link to
 * it or to a folder above it is then refused too. A refused trace is reported
 * once as incomplete, and the run writes nothing to it and indexes as it would
 * without it. A trace file that does not exist yet is made as a new file by the
 * run's first line, never through a link, so a run that parses nothing leaves none.
 */
export class ParseTrace {
  private refused = false;
  /** Where the trace is written: the file with every link resolved, or where its first line makes it. */
  private target = '';
  /** The trace file, from its open descriptor, once the run has checked it or made it. */
  private identity: Identity | null = null;

  /** The trace of the run that indexes `projectRoot`, or null when CODEGRAPH_TRACE_PARSE is unset. */
  static start(projectRoot: string): ParseTrace | null {
    const trace = process.env.CODEGRAPH_TRACE_PARSE;
    return trace ? new ParseTrace(trace, projectRoot) : null;
  }

  private constructor(
    private readonly trace: string,
    private readonly projectRoot: string,
  ) {
    try {
      this.check();
    } catch (error) {
      this.refuse(reasonOf(trace, error));
    }
  }

  private check(): void {
    if (isNamedWithin(this.projectRoot, this.trace)) return this.refuse(this.inside());
    if (fs.statSync(this.trace, { throwIfNoEntry: false })) return this.adopt();
    if (fs.lstatSync(this.trace, { throwIfNoEntry: false })) {
      return this.refuse(`${this.trace} is a link to a file that does not exist`);
    }
    // Made by the first line, as a new file in the folder its name resolves to.
    const folder = fs.realpathSync.native(path.dirname(this.trace));
    if (isWithin(this.root(), folder)) return this.refuse(this.inside());
    this.target = path.join(folder, path.basename(this.trace));
  }

  /** Checks the trace file that exists, and takes its identity from the open file. */
  private adopt(): void {
    const real = fs.realpathSync.native(this.trace);
    if (isWithin(this.root(), real)) return this.refuse(this.inside());
    const fd = fs.openSync(real, APPEND);
    try {
      const stats = fs.fstatSync(fd, { bigint: true });
      this.verify(stats);
      this.identity = stats;
    } finally {
      fs.closeSync(fd);
    }
    this.target = real;
  }

  private root(): Identity {
    return fs.statSync(this.projectRoot, { bigint: true });
  }

  private inside(asFile?: string): string {
    const where = asFile === undefined ? '' : `, as ${asFile}`;
    return `${this.trace} is inside the project being indexed (${this.projectRoot})${where}; write the trace to a file outside it`;
  }

  /** Throws unless `stats`, of the open trace, is the file checked, a regular file with one name. */
  private verify(stats: fs.BigIntStats): void {
    if (this.identity && !sameFile(stats, this.identity)) {
      throw new Error(`${this.trace} was replaced by another file during indexing`);
    }
    if (!stats.isFile()) throw new Error(`${this.trace} is not a regular file`);
    if (stats.nlink !== 1n) {
      throw new Error(`${this.trace} has more than one name, and another could be a file of the project; write the trace to a file of its own`);
    }
  }

  private refuse(reason: string): void {
    if (this.refused) return;
    this.refused = true;
    process.stderr.write(`CODEGRAPH_TRACE_PARSE is incomplete: ${reason}\n`);
  }

  /**
   * `files`, the project-relative paths this run reads, without the trace
   * file under any name; when one of them is the trace file, it is refused.
   */
  async exclude(files: readonly string[]): Promise<string[]> {
    const identity = this.identity;
    if (this.refused || !identity) return [...files];
    const kept: string[] = [];
    let found: string | undefined;
    for (const [index, file] of files.entries()) {
      // The same cooperative yield as a sync's reconcile loop: this is a stat per file.
      if (index > 0 && index % 1000 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
      const stats = identityOf(path.join(this.projectRoot, file));
      if (stats && sameFile(stats, identity)) found ??= file;
      else kept.push(file);
    }
    if (found !== undefined) this.refuse(this.inside(found));
    return kept;
  }

  /** Opens the trace to add a line, making it when this is the run's first. */
  private open(): number {
    if (!this.identity) {
      try {
        return fs.openSync(this.target, CREATE, 0o666);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      // Made meanwhile, by another run: checked as a trace file that exists.
      this.adopt();
      if (this.refused) return -1;
    }
    return fs.openSync(this.target, APPEND);
  }

  /** Appends `filePath` to the trace. */
  readonly append = (filePath: string): void => {
    if (this.refused) return;
    try {
      const fd = this.open();
      if (fd < 0) return;
      try {
        const stats = fs.fstatSync(fd, { bigint: true });
        this.verify(stats);
        this.identity ??= stats;
        fs.writeSync(fd, `${filePath.replace(/[%\r\n]/g, encodeURIComponent)}\n`);
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      this.refuse(reasonOf(this.trace, error));
    }
  };

  /** What records a parse in this trace (createParseTraceOnce), or null once the trace is refused. */
  get recorder(): ((filePath: string) => void) | null {
    return this.refused ? null : this.append;
  }
}

function reasonOf(trace: string, error: unknown): string {
  // A named pipe, socket or device opened without blocking, with no reader.
  if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENXIO') return `${trace} is not a regular file`;
  return error instanceof Error ? error.message : String(error);
}

/**
 * A callback that records `filePath` with `record` the first time it is
 * called, or null without a trace (ParseTrace.recorder).
 */
export function createParseTraceOnce(filePath: string, record: ((filePath: string) => void) | null): (() => void) | null {
  if (!record) return null;
  let traced = false;
  return () => {
    if (traced) return;
    traced = true;
    record(filePath);
  };
}

let current: (() => void) | null = null;

/**
 * Run `extract`, one file's extraction, with `onParse` as the callback that
 * traceParserEntry calls until it returns.
 */
export function withParseTrace<T>(onParse: (() => void) | null, extract: () => T): T {
  const previous = current;
  current = onParse;
  try {
    return extract();
  } finally {
    current = previous;
  }
}

/**
 * Called where a parser starts on the text of the file being extracted: a
 * WebAssembly grammar, the native kernel, or a reader of a markup or form
 * format. A file whose parser is not available reaches none of them, so the
 * trace leaves it out.
 */
export function traceParserEntry(): void {
  current?.();
}
