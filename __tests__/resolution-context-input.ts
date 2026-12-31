import { contextReads, evaluateDerived, type ContextReads, type DerivedAnswer, type DerivedInput, type InputReader, type ReadProfile } from '../src/resolution/input-reader';

type FileAnswers = Partial<Pick<ContextReads, 'readFile' | 'fileExists' | 'listDirectories'>>;

export function testContextReads(answers: FileAnswers = {}): ContextReads & { input: InputReader } {
  const input: InputReader = {
    readText: file => answers.readFile?.(file) ?? null,
    kind: file => answers.fileExists?.(file) ? 'file' : 'absent',
    exists: file => answers.fileExists?.(file) ?? false,
    list(directory, options) {
      if (options.entries === 'file') return [];
      return (answers.listDirectories?.(directory) ?? []).filter(name =>
        (options.dot !== false || !name.startsWith('.')) && !options.skip?.includes(name));
    },
    listEntries: directory => (answers.listDirectories?.(directory) ?? []).map(name => ({ name, directory: true })),
    derived<N extends DerivedInput>(name: N, directory: string, options?: { profile?: ReadProfile; packageName?: string }): DerivedAnswer[N] {
      return evaluateDerived(input, name, directory, options?.packageName);
    },
  };
  return { input, ...contextReads(input) };
}
