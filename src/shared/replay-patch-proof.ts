import { EditShapeRefusal } from './edit-shape-exit';

export class UnprovedOverlayPatch extends EditShapeRefusal {}

export function requirePatch(proven: unknown, reason: string): asserts proven {
  if (!proven) throw new UnprovedOverlayPatch(reason);
}
