/**
 * The c3/c4 split of `SYNTH_PASSES` (INFRA-6812 R9, D6) comes from each pass's
 * gate at run time: every registry pass is on exactly one side, and the rule
 * puts a pass by its gate, checked with planted passes run through the same
 * function.
 */
import { expect, test } from 'vitest';
import { SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import { synthPassSplit } from './shared-synthesis-pass-fixtures';

const NO_EDGES = async () => [];

test('every SYNTH_PASSES entry is on exactly one side of the c3/c4 split', ({ task }) => {
  const names = SYNTH_PASSES.map(pass => pass.name);
  if (!names.length) throw new Error('UNKNOWN: SYNTH_PASSES is empty');
  const split = synthPassSplit();
  (task.meta as Record<string, unknown>).synthPassSplit = { registry: names.length, c3: split.c3, c4: split.c4 };
  console.log(`C3_SYNTH_PASS_SPLIT ${JSON.stringify({ registry: names.length, c3: split.c3, c4: split.c4 })}`);
  expect(new Set(names).size, 'registry names are unique').toBe(names.length);
  expect(split.c3.length, 'c3 is not empty').toBeGreaterThan(0);
  expect(split.c4.length, 'c4 is not empty').toBeGreaterThan(0);
  expect(split.c3.filter(name => split.c4.includes(name)), 'no pass on both sides').toEqual([]);
  expect([...split.c3, ...split.c4].sort(), 'each registry pass on one side').toEqual([...names].sort());
});

test('the split puts a pass by its gate (planted passes)', () => {
  const planted = [
    { name: 'plantedNixOnly', gate: (has: (...ls: string[]) => boolean) => has('nix') },
    { name: 'plantedAlways', gate: () => true },
    { name: 'plantedNixOrGo', gate: (has: (...ls: string[]) => boolean) => has('nix', 'go') },
    { name: 'plantedSwiftAndGo', gate: (has: (...ls: string[]) => boolean) => has('swift') && has('go') },
  ].map(pass => ({ ...pass, run: NO_EDGES }));
  const split = synthPassSplit([...SYNTH_PASSES, ...planted]);
  const side = (name: string) => [split.c3.includes(name) && 'c3', split.c4.includes(name) && 'c4'].filter(Boolean);
  expect(Object.fromEntries(planted.map(pass => [pass.name, side(pass.name)]))).toEqual({
    plantedNixOnly: ['c4'], plantedAlways: ['c3'], plantedNixOrGo: ['c3'], plantedSwiftAndGo: ['c4'],
  });
  const registry = synthPassSplit();
  expect(split.c3.filter(name => !name.startsWith('planted')), 'planted passes move no registry pass').toEqual(registry.c3);
  expect(split.c4.filter(name => !name.startsWith('planted')), 'planted passes move no registry pass').toEqual(registry.c4);
});
