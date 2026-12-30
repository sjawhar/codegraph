const DEFAULT_AMBIGUOUS_NAME_CEILING = 500;

export function resolveAmbiguousNameCeiling(raw: string | undefined): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_AMBIGUOUS_NAME_CEILING;
}

export function resolveValueRefsEnabled(raw: string | undefined): boolean {
  return raw !== '0';
}
