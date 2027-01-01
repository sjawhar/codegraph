/**
 * The Nuxt component map input of vueEdges (INFRA-6812 R9, D6, PR c4). A `.vue`
 * file's template tags are looked up in the Nuxt map (vueNuxtComponents), which
 * the pass builds from every component node in `#domain`: `components/media/Card.vue`
 * answers `<MediaCard>`. A file records by key only the basenames a component
 * answering the tag can carry (`name`) and the component it chose (`file-name`),
 * so a new component that answers an unchanged file's tag under a name none of
 * those forms is (a `.ts` component under `components/` with its own name)
 * meets no stored read. These rows stay red until the Nuxt map lookup lands (the
 * architect's ruling on a pattern-lookup posting kind); the PR that adds it names
 * its read kinds in NUXT_MAP_LOOKUP_KINDS and deletes the entries:
 * - growth: a new component whose Nuxt name no unrelated file's tag uses selects
 *   none of them (no re-run of every `.vue` file, ruling 191 item 1);
 * - parity: a new component that answers an unchanged file's Nuxt tag selects
 *   that file, and the published overlay equals a fresh index;
 * - control: a new component that takes a tag from the one an unchanged file
 *   chose, with the file's Nuxt lookup (the reads of NUXT_MAP_LOOKUP_KINDS)
 *   dropped from the base build and the sync, leaves the file unselected, so its
 *   stale edge is published and parity fails.
 */
import { expectedRedTableTest, expectedRedTest, type ExpectedRed, type ExpectedRedTable } from './expected-red';
import { TAIL_PASS_FIXTURES } from './shared-synthesis-pass-fixtures-tail';
import { fixtureFiles, type Files } from './shared-synthesis-pass-harness';
import { fileSynthesizedEdges, keyedWork, requireEdgeChange, rowScenario } from './shared-synthesis-route-table-rows';

const PASS = 'vueEdges';

/**
 * The read kinds of a file's Nuxt lookup: each basename a component answering
 * the tag can carry, and each name the tag resolves by (`name`), and the
 * component chosen (`file-name`). The PR that adds the Nuxt map lookup adds its
 * kinds; the control drops all of them from every read the pass records.
 */
const NUXT_MAP_LOOKUP_KINDS: readonly string[] = ['name', 'file-name'];

const template = (markup: string): string => `<template>\n  ${markup}\n</template>\n`;

/** An unchanged file whose `<MediaCard>` no component answers at base. */
const GRID = 'components/Grid.vue';
/** An unchanged file whose `<BookCover>` the Nuxt map gives to components/book/Cover.vue at base. */
const SHELF = 'components/Shelf.vue';
/** Files whose Nuxt tags are `<UiButton>`, `<UiLink>` (answered at base) and `<NavMenu>` (answered by nothing). */
const UNRELATED_VUE = ['components/Header.vue', 'components/Footer.vue', 'components/Sidebar.vue'];

const BASE: Files = {
  ...fixtureFiles(TAIL_PASS_FIXTURES[PASS]!),
  // A TypeScript file, so the parity edit's `.ts` component adds no language to the project.
  'utils/format.ts': 'export function format(value: string): string {\n  return value.trim();\n}\n',
  'components/ui/Button.vue': template('<button><slot /></button>'),
  'components/ui/Link.vue': template('<a><slot /></a>'),
  'components/book/Cover.vue': template('<img />'),
  [UNRELATED_VUE[0]!]: template('<header><UiButton /></header>'),
  [UNRELATED_VUE[1]!]: template('<footer><UiLink /></footer>'),
  [UNRELATED_VUE[2]!]: template('<aside><NavMenu /></aside>'),
  [GRID]: `${template('<div><MediaCard :item="i" /></div>')}<script setup>\nconst i = {}\n</script>\n`,
  [SHELF]: template('<div><BookCover /></div>'),
};
/** Every `.vue` file of the base: the growth edit can change none of them. */
const BASE_VUE = Object.keys(BASE).filter(file => file.endsWith('.vue'));

/** A component (`<MediaGallery>`, basename `Gallery`) that no file's tag names. */
const GROWTH_EDIT: Files = { 'components/media/Gallery.vue': template('<div class="gallery" />') };
/** A `.ts` component under components/media/Card.ts, so Nuxt's `<MediaCard>`, named `Thumbnail`: GRID's tag. */
const ANSWERING_EDIT: Files = {
  'components/media/Card.ts': "import styled from 'vue3-styled-components';\n\nexport const Thumbnail = styled.div`\n  display: grid;\n`;\n",
};
/** A flat `BookCover` component: SHELF's `<BookCover>` now resolves to it by name, not to book/Cover.vue through the map. */
const TAKING_EDIT: Files = { 'components/BookCover.vue': template('<figure />') };

const ROWS = {
  growth: `${PASS} Nuxt map: a new component whose Nuxt name no unrelated file's tag uses selects none of them, keyed, with parity`,
  parity: `${PASS} Nuxt map: a new component that answers an unchanged file's Nuxt tag selects that file, keyed, with parity with a fresh index`,
  control: `${PASS} Nuxt map control: with the Nuxt lookup dropped, a component that takes an unchanged file's tag leaves it unselected and parity fails`,
} as const;

// Expected-red table (INFRA-6812 R9 repair plan, section 1): every c4 pass is
// refused by name until the c4 registry entries reach the driver, and then these
// rows stay red until the Nuxt map lookup lands.
// The reason, read at c4 `75f6bebda` (Job c4-wfb3-rows-red1): the sync falls back
// with the pass named unproved, and the fallback's overlay equals the fresh index.
const REFUSED = /^unproved-synthesis-passes: vueEdges; routes \[\{"route":"fallback","reason":"unproved-synthesis-passes: vueEdges"\}\]; parity equal$/;
const c4: ExpectedRed = { pr: 'c4', reason: REFUSED };
const EXPECTED_RED: ExpectedRedTable = { [ROWS.growth]: c4, [ROWS.parity]: c4, [ROWS.control]: c4 };
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

/** A `.vue` file's render edges (vueEdges' `jsx-render`), as `source>target` node names, in the index at `dbPath`. */
const renderEdges = (file: string) => (dbPath: string): string[] => fileSynthesizedEdges(dbPath, 'jsx-render', file);

test.runIf(process.platform === 'linux')(ROWS.growth, async () => {
  const run = await rowScenario({ pass: PASS, name: 'vue-nuxt-map-growth', base: BASE, edit: GROWTH_EDIT, guard: () => null });
  const work = keyedWork(PASS, run.sync, run.parity);
  const selected = work.partitionsSelected ?? [];
  const hit = BASE_VUE.filter(file => selected.includes(file));
  if (hit.length || run.sync.wholeGraphCalls !== 0 || run.parity !== 'equal') {
    throw new Error(`growth: selected unrelated .vue files ${JSON.stringify(hit)}; selected ${JSON.stringify(selected)}; ` +
      `whole-graph synthesis calls ${run.sync.wholeGraphCalls}; parity ${run.parity}`);
  }
}, 300_000);

test.runIf(process.platform === 'linux')(ROWS.parity, async () => {
  const run = await rowScenario({ pass: PASS, name: 'vue-nuxt-map-parity', base: BASE, edit: ANSWERING_EDIT, guard: renderEdges(GRID) });
  requireEdgeChange(GRID, run.guard);
  const work = keyedWork(PASS, run.sync, run.parity);
  const selected = work.partitionsSelected ?? [];
  if (!selected.includes(GRID) || run.sync.wholeGraphCalls !== 0 || run.parity !== 'equal') {
    throw new Error(`parity: ${GRID} selected ${selected.includes(GRID)}; selected ${JSON.stringify(selected)}; ` +
      `whole-graph synthesis calls ${run.sync.wholeGraphCalls}; parity ${run.parity}`);
  }
}, 300_000);

test.runIf(process.platform === 'linux')(ROWS.control, async () => {
  const run = await rowScenario({
    pass: PASS, name: 'vue-nuxt-map-control', base: BASE, edit: TAKING_EDIT,
    dropKinds: NUXT_MAP_LOOKUP_KINDS, guard: renderEdges(SHELF),
  });
  requireEdgeChange(SHELF, run.guard);
  const work = keyedWork(PASS, run.sync, run.parity);
  const selected = work.partitionsSelected ?? [];
  if (selected.includes(SHELF) || !run.parity.startsWith('differs')) {
    throw new Error(`control: ${SHELF} selected ${selected.includes(SHELF)}; selected ${JSON.stringify(selected)}; parity ${run.parity} ` +
      '(the control must publish the stale edge)');
  }
}, 300_000);
