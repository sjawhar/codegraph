import { contextReads, evaluateDerived, type ContextReads, type DerivedAnswer, type DerivedInput, type InputReader } from '../src/resolution/input-reader';

type FileAnswers = Partial<Pick<ContextReads, 'readFile' | 'fileExists' | 'listDirectories'>>;

export function testContextReads(answers: FileAnswers = {}): ContextReads & { input: InputReader } {
  const input: InputReader = {
    readText: file => answers.readFile?.(file) ?? null,
    kind: file => answers.fileExists?.(file) ? 'file' : 'absent',
    stat: () => undefined,
    exists: file => answers.fileExists?.(file) ?? false,
    list(directory, options) {
      if (options.entries === 'file') return [];
      return (answers.listDirectories?.(directory) ?? []).filter(name =>
        (options.dot !== false || !name.startsWith('.')) && !options.skip?.includes(name));
    },
    listOrNull: (directory, options) => input.list(directory, options),
    listEntries: directory => (answers.listDirectories?.(directory) ?? []).map(name => ({ name, directory: true })),
    derived<N extends DerivedInput>(name: N, directory: string): DerivedAnswer[N] {
      return evaluateDerived(input, name, directory);
    },
  };
  return { input, ...contextReads(input) };
}
