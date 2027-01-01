/** The overlay reference a replayed raw reference stands for (ReplayReferences.overlayInput). */
export interface OverlayReferenceInput {
  readonly path: string;
  readonly rawId: number;
  readonly local: boolean;
  readonly captureCarryProof?: boolean;
}
