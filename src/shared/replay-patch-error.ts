export class UnprovedOverlayPatch extends Error {}

export function requirePatch(proven: unknown, reason: string): asserts proven {
  if (!proven) throw new UnprovedOverlayPatch(reason);
}
