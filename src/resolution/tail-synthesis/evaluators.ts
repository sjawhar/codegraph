/**
 * The evaluators of the synthesis passes outside the Legion language set (INFRA-6812
 * R9, PR c4). The evaluator registry takes each entry here in place of its default
 * evaluator for that pass; a pass named both here and by the registry's own
 * evaluators is a load-time error.
 */
import type { SynthPassEvaluator } from '../synthesis-pass-evaluators';
import { CHANNEL_EVALUATORS } from './channel';
import { CHANNEL_JVM_EVALUATORS } from './channel-jvm';
import { CPP_TEMPLATE_EVALUATORS } from './cpp-template';
import { FILE_EVALUATORS } from './file';
import { OWNER_EVALUATORS } from './owner';
import { SVELTEKIT_EVALUATORS } from './sveltekit';

export const TAIL_EVALUATORS: Record<string, SynthPassEvaluator> = {
  ...OWNER_EVALUATORS,
  ...FILE_EVALUATORS,
  ...SVELTEKIT_EVALUATORS,
  ...CHANNEL_JVM_EVALUATORS,
  ...CHANNEL_EVALUATORS,
  ...CPP_TEMPLATE_EVALUATORS,
};
