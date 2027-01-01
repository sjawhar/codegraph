/**
 * Capture tests for the c4 SvelteKit evaluators (INFRA-6812 R9, D6, PR c4; wave
 * B tests 1a-1d, tail-synthesis-harness.ts). A pass whose fixture's meeting edit
 * creates no key (it edits a loader, or an href inside an existing page) names a
 * creating edit for test 1d: a new page.
 */
import { describeTailPassCapture } from './tail-synthesis-harness';

describeTailPassCapture('svelteKitEdges', {
  creatingEdit: {
    'src/routes/about/+page.svelte': '<script>\n  export let data\n</script>\n<h1>{data.title}</h1>\n',
    'src/routes/about/+page.server.js': 'export function load() {\n  return { title: "About" };\n}\n',
  },
});

describeTailPassCapture('svelteKitPageEdges');

describeTailPassCapture('svelteKitLinkEdges', {
  creatingEdit: { 'src/routes/about/+page.svelte': '<h1>About</h1>\n<a href="/login">Sign in</a>\n' },
});
