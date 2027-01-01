import { writeSync } from 'node:fs';
import { getHeapStatistics } from 'node:v8';

export type BaseBuildStage = 'capture-raw-facts' | 'callback-synthesis' | 'deferred-edge-indexes' |
  'deferred-conformance' | 'deferred-this-members' | 'parameter-flow' |
  'producer-seal' | 'group-seal' | 'raw-facts-seal' | 'maintenance' | 'read-statistics-seal' | 'content-classes-seal';

interface BaseBuildMeasurement {
  databasePageBytesAdded?: number;
}

export type BaseBuildProgress = (stage: BaseBuildStage) => (measurement?: BaseBuildMeasurement) => void;

export function openBaseBuildProgress(): BaseBuildProgress | undefined {
  if (process.env.CODEGRAPH_TRACE_REFERENCE_WITNESS !== '1') return undefined;
  return (stage) => {
    const start = performance.now();
    // A stage can block the event loop before an asynchronous stderr write
    // drains. Emit the start marker directly before entering that stage.
    emit({ stage, event: 'start' });
    return (measurement) => emit({ stage, event: 'done', wallMs: performance.now() - start, ...measurement });
  };
}

function emit(entry: BaseBuildMeasurement & { stage: BaseBuildStage; event: 'start' | 'done'; wallMs?: number }): void {
  try {
    writeSync(2, `[base-build-progress] ${JSON.stringify(entry)}\n`);
  } catch { /* diagnostics must not fail an index if stderr closes */ }
}

/** Sample the CLI heap through synchronous boundaries and event-loop yields. */
export function openBaseBuildMemory() {
  if (process.env.CODEGRAPH_TRACE_REFERENCE_WITNESS !== '1') return undefined;
  let samples = 0;
  let peakSampledHeapBytes = 0;
  const sample = () => {
    samples++;
    peakSampledHeapBytes = Math.max(peakSampledHeapBytes, getHeapStatistics().used_heap_size);
  };
  sample();
  const timer = setInterval(sample, 100).unref();
  return {
    sample,
    finish() {
      clearInterval(timer);
      sample();
      const receipt = {
        samples,
        peakSampledHeapBytes,
        heapLimitBytes: getHeapStatistics().heap_size_limit,
        maxRssBytes: process.resourceUsage().maxRSS * 1024,
        node: process.version,
        launcherFlags: process.execArgv.filter(flag =>
          flag === '--liftoff-only' || flag.startsWith('--max-semi-space-size=') ||
          flag.startsWith('--disable-warning=') || flag.startsWith('--max-old-space-size=')),
        nodeOptionsPresent: Object.hasOwn(process.env, 'NODE_OPTIONS'),
      };
      try {
        writeSync(2, `[base-build-memory] ${JSON.stringify(receipt)}\n`);
      } catch { /* diagnostics must not fail an index if stderr closes */ }
    },
  };
}
