export interface PriorInputDiscovery {
  paths: readonly string[];
  comparisons: number;
  branchesCompared?: number;
  nodesVisited?: number;
  priorRowsRead?: number;
}
