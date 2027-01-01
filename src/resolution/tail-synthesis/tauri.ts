import {
  hasTauriCore,
  TAURI_FILE,
  tauriChannelEdges,
  tauriConstantCandidates,
  tauriDomainFiles,
  tauriEnv,
  tauriFileSites,
  tauriOrder,
  type TauriEnv,
  type TauriSite,
} from '../tauri-synthesizer';
import { channelEvaluator, type PartitionedEvaluator } from './partitioned';

interface PreparedTauri {
  readonly active: boolean;
  readonly env: TauriEnv;
}

/** One partition per command or event wire. Rivals are ordered by their source site. */
const tauriEdges = channelEvaluator<TauriSite, PreparedTauri>({
  pass: 'tauriEdges',
  prefix: 'tauri:',
  fileRe: TAURI_FILE,
  order: tauriOrder,
  ordinal: (edge) => edge.offset,
  prepare: (view) => ({
    active: hasTauriCore(view.queries, view.ctx),
    env: tauriEnv(view.ctx, (cache, key, run) => view.reads.memo(cache, key, run)),
  }),
  files: (view, { active }) => active ? tauriDomainFiles(view.ctx) : [],
  scan: (file, _view, { active, env }) => active ? tauriFileSites(env, file) : [],
  channel: (key, files, _view, { env }, sitesOf) => tauriChannelEdges(key, files, env, sitesOf),
  candidates: (change, _view, { active, env }) => active ? tauriConstantCandidates(env, change.changedFiles) : [],
});

export const TAURI_EVALUATORS: Record<string, PartitionedEvaluator> = { tauriEdges };
