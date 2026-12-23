// Above this ceiling proximity cannot distinguish ubiquitous names reliably.
// Keep the setting in both the resolver and shared-generation compatibility.
const DEFAULT_AMBIGUOUS_NAME_CEILING = 500;

const userCeiling = Number.parseInt(process.env.CODEGRAPH_AMBIGUOUS_NAME_CEILING ?? '', 10);

export const AMBIGUOUS_NAME_CEILING = Number.isFinite(userCeiling) && userCeiling > 0
  ? userCeiling : DEFAULT_AMBIGUOUS_NAME_CEILING;
