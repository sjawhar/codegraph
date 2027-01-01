export type SharedState = 'ready' | 'not-initialized' | 'base-missing' | 'needs-rebase' | 'incompatible';

export class SharedIndexError extends Error {
  constructor(readonly state: SharedState, readonly detail: string) {
    super(`${state}: ${detail}`);
  }
}
