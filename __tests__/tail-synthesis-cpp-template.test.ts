/**
 * Capture tests for the cppTemplateEdges evaluator (INFRA-6812 R9, D6, PR c4;
 * wave B tests 1a-1d, tail-synthesis-harness.ts). The fixture's meeting edit
 * changes the argument of an existing template, so it creates no key: the
 * creating edit adds a second template and instantiates it.
 */
import { describeTailPassCapture } from './tail-synthesis-harness';

const lines = (...text: string[]): string => `${text.join('\n')}\n`;

describeTailPassCapture('cppTemplateEdges', {
  creatingEdit: {
    'holder.h': lines(
      '#include "txn.h"',
      'template <typename Store>',
      'class Holder : public Store {',
      ' public:',
      '  void Keep(int k) { Store::Put(k); }',
      '};',
    ),
    'keep.cc': lines(
      '#include "holder.h"',
      'void Keep() { auto* h = new Holder<FancyTxn>(); h->Keep(2); }',
    ),
  },
});
