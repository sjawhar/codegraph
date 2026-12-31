import { expect, test } from 'vitest';
import {
  IncompatibleOrDamaged, RetryOrRefuse, requireIntact, requireStable,
  type IntactReason, type StableReason,
} from '../src/shared/replay-refusals';

// Ruling 136 §5: a shared sync may leave the keyed route only to rebuild or
// rebase (an incompatible or damaged base or overlay) or to retry or refuse
// without publishing (a concurrent change, a lock failure, an unreadable
// required input). Each class carries one reason from its own closed list.

function thrown(run: () => void): unknown {
  try { run(); } catch (error) { return error; }
  return undefined;
}

test('requireIntact passes a held condition and narrows it', () => {
  const value: string | undefined = 'sealed' as string | undefined;
  requireIntact(value, 'damaged-prior-dependency-receipt');
  // The assertion narrows: this line type-checks only if `value` is a string here.
  expect(value.length).toBe(6);
});

test('requireIntact raises IncompatibleOrDamaged with the reason it was given', () => {
  const error = thrown(() => requireIntact(false, 'damaged-prior-dependency-guard'));
  expect(error).toBeInstanceOf(IncompatibleOrDamaged);
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(RetryOrRefuse);
  const damage = error as IncompatibleOrDamaged;
  expect(damage.reason).toBe('damaged-prior-dependency-guard');
  expect(damage.message).toBe('damaged-prior-dependency-guard');
  expect(damage.name).toBe('IncompatibleOrDamaged');
});

test('requireStable raises RetryOrRefuse with the reason it was given', () => {
  const error = thrown(() => requireStable(0, 'checkout-changed-during-sync'));
  expect(error).toBeInstanceOf(RetryOrRefuse);
  expect(error).not.toBeInstanceOf(IncompatibleOrDamaged);
  const retry = error as RetryOrRefuse;
  expect(retry.reason).toBe('checkout-changed-during-sync');
  expect(retry.message).toBe('checkout-changed-during-sync');
  expect(retry.name).toBe('RetryOrRefuse');
});

test('each reason names the ruling 136 §5 condition of its own class', () => {
  const damage = thrown(() => requireIntact(null, 'unproved-predecessor-source-order')) as IncompatibleOrDamaged;
  expect(damage.condition).toBe('verified-corruption');
  const retry = thrown(() => requireStable(undefined, 'unreadable-required-input')) as RetryOrRefuse;
  expect(retry.condition).toBe('unreadable-input');
});

test('a reason of one class is not a reason of the other', () => {
  // Each line fails to compile if the two closed lists overlap or accept any string.
  // @ts-expect-error a RetryOrRefuse reason is not an IncompatibleOrDamaged reason
  const crossed: IntactReason = 'checkout-changed-during-sync';
  // @ts-expect-error an IncompatibleOrDamaged reason is not a RetryOrRefuse reason
  const crossedBack: StableReason = 'damaged-prior-dependency-receipt';
  // @ts-expect-error an unlisted reason is refused
  const unlisted: IntactReason = 'unselected-incident-edge';
  expect([crossed, crossedBack, unlisted]).toHaveLength(3);
});
