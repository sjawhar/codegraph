'use strict';

const fs = require('node:fs');
const { CodeGraph } = require('../dist/index.js');

const [root, probeFile] = process.argv.slice(2);
const probes = JSON.parse(fs.readFileSync(probeFile, 'utf8'));
if (!Array.isArray(probes) || probes.length === 0) throw new Error('no reopening probes');
const graph = CodeGraph.openSync(root, { readOnly: true });
try {
  const reads = [];
  let namedWitnesses = 0;
  let callerWitnesses = 0;
  let searchWitnesses = 0;
  const stableNode = ({ updatedAt, ...node }) => node;
  for (const { id, path, name, requirePresent } of probes) {
    const nodes = graph.getNodesByName(name).filter(node => node.filePath === path);
    const symbols = nodes.map(node => ({
      node: stableNode(node),
      callers: graph.getCallers(node.id).map(hit => ({ ...hit, node: stableNode(hit.node) })),
      outgoing: graph.getOutgoingEdges(node.id),
      incoming: graph.getIncomingEdges(node.id),
    }));
    const search = graph.searchNodes(name, { limit: 16 }).map(hit => ({ ...hit, node: stableNode(hit.node) }));
    if (requirePresent && symbols.length) namedWitnesses++;
    if (requirePresent && symbols.some(hit => hit.callers.length)) callerWitnesses++;
    if (requirePresent && search.some(hit => hit.node.filePath === path && hit.node.name === name)) searchWitnesses++;
    reads.push({ id, output: { symbols, search } });
  }
  process.stdout.write(JSON.stringify({
    version: 1, complete: true, reads, witnesses: { namedWitnesses, callerWitnesses, searchWitnesses },
  }));
} finally {
  graph.close();
}
