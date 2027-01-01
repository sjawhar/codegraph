/**
 * The state behind each input reader (input-reader.ts), in a module that
 * loads no other. Framework detection's record (shared/framework-detection.ts)
 * wraps a reader with it, and the light entry point (src/index.ts) loads that
 * file, so it cannot load input-reader.ts, which loads the resolver.
 */
import type { InputReader, ReaderState } from './input-reader';

/** Each input reader's root, reads and workspace discovery, by reader. */
export const readerState = new WeakMap<InputReader, ReaderState>();

/**
 * `reader`, a wrapper of `input`, with `input`'s state, so a read through the
 * state (readResolverSource, readAbsoluteInputKind, lastWorkspaceDiscovery,
 * captureInputMemo) answers through the wrapper as it does through `input`.
 * `observePath` sees each path the state reads, as the wrapper's own
 * readText and kind see theirs.
 */
export function wrapInputReader(input: InputReader, reader: InputReader, observePath: (file: string) => void): InputReader {
  const state = readerState.get(input);
  if (!state) return reader;
  // The prototype keeps the discovery accessors, so a discovery made either way is seen both ways.
  const observed: ReaderState = Object.create(state);
  observed.read = (file, options) => { observePath(file); return state.read(file, options); };
  observed.kind = (file, options, checkoutAbsolute) => { observePath(file); return state.kind(file, options, checkoutAbsolute); };
  observed.realPath = file => { observePath(file); return state.realPath(file); };
  readerState.set(reader, observed);
  return reader;
}
