type VerificationWindow = 'initial-verification' | 'late-revalidation' | 'publication';

export function reportWindow(route: 'attachment' | 'base', window: VerificationWindow, edge: 'start' | 'end'): void {
  if (!process.env.CODEGRAPH_HARNESS_FAULT) return;
  const hook = (globalThis as Record<symbol, unknown>)[Symbol.for('codegraph.shared.verification-window')];
  if (typeof hook === 'function') hook({ pid: process.pid, window, route, edge });
}
