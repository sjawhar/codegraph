/**
 * Shared types and the c3/c4 split for the synthesis pass table (INFRA-6812 R9,
 * PRs c3 and c4, D6). c4 adds its fixtures in
 * `__tests__/shared-synthesis-pass-fixtures-tail.ts` (`TAIL_PASS_FIXTURES`).
 *
 * The split is computed from the registry at run time, never kept by hand: c3
 * owns every `SYNTH_PASSES` entry whose gate holds when only the languages of
 * the Legion repositories are present (ALWAYS-gated passes included), and c4
 * owns the rest.
 */
import { SYNTH_PASSES, type SynthPassDef } from '../src/resolution/callback-synthesizer';

export interface PassFixture {
  files: Record<string, string>;                       // project tree at base build
  edge: { source: string; target: string; kind?: string; synthesizedBy?: string }; // node names; synthesizedBy = edge.metadata.synthesizedBy
  meetingEdit: Record<string, string | null>;          // arm (ii): edit meeting the pass's reads; null deletes
  unrelatedEdit?: Record<string, string | null>;       // arm (i) override; default edits only zz_unrelated/other.py, which the table adds to every fixture
}

/** The languages of the Legion repositories (the split C3Lead and C4Lead agreed, 2026-12-31T20:38:07Z). */
export const LEGION_LANGUAGES: ReadonlySet<string> = new Set(['go', 'typescript', 'tsx', 'javascript', 'jsx', 'c', 'python']);

/**
 * The pass names each PR owns, in registry order: c3 when the pass's gate holds
 * with `has(...ls) = ls.some(l => LEGION_LANGUAGES.has(l))` (the same `has` shape
 * `synthesizeCallbackEdges` builds from the indexed languages), else c4.
 * `passes` is the registry; a test passes another list to check the rule itself.
 */
export function synthPassSplit(passes: readonly Pick<SynthPassDef, 'name' | 'gate'>[] = SYNTH_PASSES): { c3: string[]; c4: string[] } {
  const has = (...ls: string[]): boolean => ls.some(l => LEGION_LANGUAGES.has(l));
  const split = { c3: [] as string[], c4: [] as string[] };
  for (const pass of passes) (pass.gate(has) ? split.c3 : split.c4).push(pass.name);
  return split;
}
