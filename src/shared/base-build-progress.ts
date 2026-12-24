import { writeSync } from 'node:fs';

export type BaseBuildStage = 'capture-raw-facts' | 'callback-synthesis' | 'deferred-edge-indexes' |
  'deferred-conformance' | 'deferred-this-members' | 'parameter-flow' |
  'producer-seal' | 'group-seal' | 'raw-facts-seal' | 'maintenance';

export type BaseBuildProgress = (stage: BaseBuildStage) => () => void;

export function openBaseBuildProgress(): BaseBuildProgress | undefined {
  if (process.env.CODEGRAPH_TRACE_REFERENCE_WITNESS !== '1') return undefined;
  return (stage) => {
    const start = performance.now();
    // A stage can block the event loop before an asynchronous stderr write
    // drains. Emit the start marker directly before entering that stage.
    emit({ stage, event: 'start' });
    return () => emit({ stage, event: 'done', wallMs: performance.now() - start });
  };
}

function emit(entry: { stage: BaseBuildStage; event: 'start' | 'done'; wallMs?: number }): void {
  try {
    writeSync(2, `[base-build-progress] ${JSON.stringify(entry)}\n`);
  } catch { /* diagnostics must not fail an index if stderr closes */ }
}
