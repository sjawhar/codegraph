import { describe } from 'vitest';
import { expectKeyedTargetParity, expectSecondReaderPostings, runMemoCase, type MemoCase } from './shared-memo-fixture';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';

// Expected-red table (INFRA-6812 R9 repair plan, section 1): each red test of this
// file, the pull request that turns it green, and the failure it shows until then.
// `expectedRedTest` checks the reason on every run; the PR that turns a test green
// deletes its entry.
const EXPECTED_RED: ExpectedRedTable = {};
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

// Ruling 190, group D: second-reader guards for framework resolver memos that post no dependencies on
// a cache hit. In each case the first reader in path order fills the memo, the change edits only an
// input the fill read, and a later reader's outcome changes.
//
// All of these pass at c1e0af3d: ReferenceResolver posts ('scope','project') before claimsReference and
// before resolve for every framework except react and go (src/resolution/index.ts:805-813, 2371-2378),
// and every change touches that key (src/shared/replay-dependency-selection.ts:293).
//
// The memos are WeakMaps keyed by the context they are handed. Witness capture gives each go, JS/TS
// `calls` reference its own view (src/resolution/index.ts:3130-3139, 3209), so for those readers the memo
// never hits across references. Other languages (COBOL, Swift, .vue) share one view, and there the memo
// is shared. So:
// - the first block goes red on staleness when the caller-side posting is deleted and the memo is not
//   routed (the read-boundary change, D4); its posting check is red while the memo is not routed, with
//   the caller-side posting still in place;
// - the second block stays green after that deletion while the memo is keyed by the view, and goes red
//   only if the memo is also re-keyed by the view owner without a ruling 190 route.

// cics.ts:32 `transidIndexes`. a.cbl's TRANSID('ZZ01') fills the index first and stays unresolved; the
// change edits only the 05-level item in b.cbl (a `field` node), so c.cbl's TRANSID('CC01') gains a
// `calls` edge to PROGB. A hit re-reads only node-kind:variable (cics.ts:76).
const cicsTransid: MemoCase = {
  before: {
    "a.cbl": "       IDENTIFICATION DIVISION.\n       PROGRAM-ID. PROGA.\n       PROCEDURE DIVISION.\n       P1.\n           EXEC CICS RETURN TRANSID('ZZ01') END-EXEC.\n",
    "b.cbl": "       IDENTIFICATION DIVISION.\n       PROGRAM-ID. PROGB.\n       DATA DIVISION.\n       WORKING-STORAGE SECTION.\n       01  WS-VARS.\n           05  WS-TRANID            PIC X(04) VALUE 'BB01'.\n       PROCEDURE DIVISION.\n       P1.\n           DISPLAY \"HI\".\n",
    "c.cbl": "       IDENTIFICATION DIVISION.\n       PROGRAM-ID. PROGC.\n       PROCEDURE DIVISION.\n       P1.\n           EXEC CICS RETURN TRANSID('CC01') END-EXEC.\n",
  },
  change: {
    "b.cbl": "       IDENTIFICATION DIVISION.\n       PROGRAM-ID. PROGB.\n       DATA DIVISION.\n       WORKING-STORAGE SECTION.\n       01  WS-VARS.\n           05  WS-TRANID            PIC X(04) VALUE 'CC01'.\n       PROCEDURE DIVISION.\n       P1.\n           DISPLAY \"HI\".\n",
  },
};

// swift-objc.ts:54 `objcByCandidateSwiftBase` (buildObjcMap). a.swift's store.fetch fills the map first
// and keeps its edge; uploadWithURL: becomes downloadWithURL:, so b.swift's store.download resolves. A
// hit reads nothing. closureCollEdges, rnEventEdgesList and rnXPlatEdges are off: none has a planner and
// each gets a candidate from Swift or ObjC nodes here (scoped-synthesis-admission.ts:71-79, 118).
const swiftBridge: MemoCase = {
  before: {
    "Store.m": "#import <Foundation/Foundation.h>\n\n@interface Store : NSObject\n@end\n\n@implementation Store\n- (void)fetchWithItem:(id)item {}\n- (void)uploadWithURL:(id)url {}\n@end\n",
    "a.swift": "func first(store: Store) {\n  store.fetch(item: 1)\n}\n",
    "b.swift": "func second(store: Store) {\n  store.download(url: 2)\n}\n",
  },
  change: {
    "Store.m": "#import <Foundation/Foundation.h>\n\n@interface Store : NSObject\n@end\n\n@implementation Store\n- (void)fetchWithItem:(id)item {}\n- (void)downloadWithURL:(id)url {}\n@end\n",
  },
};

// vue-router.ts:252 `tables` (vueRouteTable), read by .vue references (language 'vue', not
// witness-eligible, so both readers share one view). src/A.vue fills the table first and stays
// unresolved; only the `name:` of the /login route changes (no route node changes), so src/B.vue's
// router.push({ name: "signin" }) gains an edge. vueRouterLinkEdges and vueEdges are off: neither has a
// planner, and each has work here (scoped-synthesis-admission.ts:109; vueEdges is not in admission).
const vueSfcRouteNames: MemoCase = {
  before: {
    "package.json": "{\"name\":\"app\",\"dependencies\":{\"vue-router\":\"4\"}}\n",
    "src/A.vue": "<script setup>\nimport { useRouter } from \"vue-router\"\nconst router = useRouter()\nfunction goNowhere() {\n  router.push({ name: \"nowhere\" })\n}\n</script>\n",
    "src/B.vue": "<script setup>\nimport { useRouter } from \"vue-router\"\nconst router = useRouter()\nfunction goSignin() {\n  router.push({ name: \"signin\" })\n}\n</script>\n",
    "src/router/index.js": "import { createRouter, createWebHistory } from \"vue-router\"\nconst router = createRouter({\n  history: createWebHistory(),\n  routes: [\n    { name: \"home\", path: \"/\", component: Home },\n    { name: \"login\", path: \"/login\", component: Login }\n  ]\n})\nexport default router\n",
  },
  change: {
    "src/router/index.js": "import { createRouter, createWebHistory } from \"vue-router\"\nconst router = createRouter({\n  history: createWebHistory(),\n  routes: [\n    { name: \"home\", path: \"/\", component: Home },\n    { name: \"signin\", path: \"/login\", component: Login }\n  ]\n})\nexport default router\n",
  },
};

// vue-router.ts:252 `tables` (vueRouteTable). src/a.js fills the table first (path order) and stays
// unresolved before and after, so nothing persists between the two readers and the later reader hits
// the memo. The change renames only the `name:` of the /login route in src/router/index.js (no route
// node changes), so src/b.js's router.push({ name: "signin" }) gains an edge. vueRouterLinkEdges is off:
// it has no planner and every `:vue` route is an admission candidate for it
// (scoped-synthesis-admission.ts:109), so it refuses the keyed route.
const vueRouteNames: MemoCase = {
  before: {
    "package.json": "{\"name\":\"app\",\"dependencies\":{\"vue-router\":\"4\"}}\n",
    "src/a.js": "import { useRouter } from \"vue-router\"\nconst router = useRouter()\nexport function goNowhere() {\n  router.push({ name: \"nowhere\" })\n}\n",
    "src/b.js": "import { useRouter } from \"vue-router\"\nconst router = useRouter()\nexport function goSignin() {\n  router.push({ name: \"signin\" })\n}\n",
    "src/router/index.js": "import { createRouter, createWebHistory } from \"vue-router\"\nconst router = createRouter({\n  history: createWebHistory(),\n  routes: [\n    { name: \"home\", path: \"/\", component: Home },\n    { name: \"login\", path: \"/login\", component: Login }\n  ]\n})\nexport default router\n",
  },
  change: {
    "src/router/index.js": "import { createRouter, createWebHistory } from \"vue-router\"\nconst router = createRouter({\n  history: createWebHistory(),\n  routes: [\n    { name: \"home\", path: \"/\", component: Home },\n    { name: \"signin\", path: \"/login\", component: Login }\n  ]\n})\nexport default router\n",
  },
};

// angular-router.ts:840 `tables` (angularRouteTable). nav-a.ts fills the table first and stays
// unresolved (/nowhere) before and after; only the redirect target of '' changes (no route node
// changes), so nav-b.ts's navigate(['/']) moves from /home to /about. No @Component file, so
// angularTemplateEdges has no candidate.
const angularRedirect: MemoCase = {
  before: {
    "package.json": "{\"dependencies\":{\"@angular/core\":\"*\",\"@angular/router\":\"*\"}}\n",
    "src/app/app.routes.ts": "import { Routes } from '@angular/router';\nimport { HomePage } from './home.page';\nimport { AboutPage } from './about.page';\n\nexport const routes: Routes = [\n  { path: '', redirectTo: 'home', pathMatch: 'full' },\n  { path: 'home', component: HomePage },\n  { path: 'about', component: AboutPage },\n];\n",
    "src/app/home.page.ts": "export class HomePage {}\n",
    "src/app/about.page.ts": "export class AboutPage {}\n",
    "src/app/nav-a.ts": "import { Router } from '@angular/router';\n\nexport class NavA {\n  constructor(private router: Router) {}\n  go() { this.router.navigate(['/nowhere']); }\n}\n",
    "src/app/nav-b.ts": "import { Router } from '@angular/router';\n\nexport class NavB {\n  constructor(private router: Router) {}\n  go() { this.router.navigate(['/']); }\n}\n",
  },
  change: {
    "src/app/app.routes.ts": "import { Routes } from '@angular/router';\nimport { HomePage } from './home.page';\nimport { AboutPage } from './about.page';\n\nexport const routes: Routes = [\n  { path: '', redirectTo: 'about', pathMatch: 'full' },\n  { path: 'home', component: HomePage },\n  { path: 'about', component: AboutPage },\n];\n",
  },
};

// angular-router.ts:483 `constantTexts`. Nav.first fills the constant text of links.start.routerLink
// first; before the change it names no route, so neither reader resolves in the base build. The change
// edits only src/app/links.ts. Both readers share one key, so both outcomes change; Nav.second is the
// later reader that hits the memo.
const angularConstant: MemoCase = {
  before: {
    "package.json": "{\"dependencies\":{\"@angular/core\":\"*\",\"@angular/router\":\"*\"}}\n",
    "src/app/app.routes.ts": "import { Routes } from '@angular/router';\nimport { HomePage } from './home.page';\nimport { AboutPage } from './about.page';\n\nexport const routes: Routes = [\n  { path: 'home', component: HomePage },\n  { path: 'about', component: AboutPage },\n];\n",
    "src/app/home.page.ts": "export class HomePage {}\n",
    "src/app/about.page.ts": "export class AboutPage {}\n",
    "src/app/links.ts": "export const links = {\n  start: { routerLink: ['/nowhere'] },\n};\n",
    "src/app/nav.ts": "import { Router } from '@angular/router';\nimport { links } from './links';\n\nexport class Nav {\n  constructor(private router: Router) {}\n  first() { this.router.navigate(links.start.routerLink); }\n  second() { this.router.navigate(links.start.routerLink); }\n}\n",
  },
  change: {
    "src/app/links.ts": "export const links = {\n  start: { routerLink: ['/about'] },\n};\n",
  },
};

// react-native.ts:83 `nativeMethodMaps` (buildRNMaps). a.js's NativeModules.Other.ping() fills the
// maps first and keeps its edge to ios/Aother.m: the resolver claims no name (react-native.ts
// claimsReference), so only a name some node has reaches buildRNMaps, and `ping` is one. An appended
// comment in notes.js binds `geo` a second time, so b.js's geo.locate
// loses its alias and moves from ios/Zgeo.m to ios/Aother.m. rnEventEdgesList and rnXPlatEdges are
// off: neither has a planner and both get candidates here (scoped-synthesis-admission.ts:78, 118).
const rnAliases: MemoCase = {
  before: {
    "a.js": "export function first() {\n  NativeModules.Other.ping();\n}\n",
    "b.js": "export function second(cb) {\n  geo.locate(cb);\n}\n",
    "ios/Aother.m": "#import <React/RCTBridgeModule.h>\n\n@interface Other : NSObject <RCTBridgeModule>\n@end\n\n@implementation Other\nRCT_EXPORT_MODULE(Other)\nRCT_EXPORT_METHOD(locate:(RCTResponseSenderBlock)callback) {}\nRCT_EXPORT_METHOD(ping) {}\n@end\n",
    "ios/Zgeo.m": "#import <React/RCTBridgeModule.h>\n\n@interface Geo : NSObject <RCTBridgeModule>\n@end\n\n@implementation Geo\nRCT_EXPORT_MODULE(Geo)\nRCT_EXPORT_METHOD(locate:(RCTResponseSenderBlock)callback) {}\n@end\n",
    "native.js": "export const geo = NativeModules.Geo;\n",
    "notes.js": "export function note() {}\n",
  },
  change: {
    "notes.js": "export function note() {}\n// const geo = NativeModules.Other;\n",
  },
};

// The posting check (expectSecondReaderPostings) reads each later reader's own postings from the base.
// ReferenceResolver itself posts ('scope','project') for these framework readers before claimsReference
// and resolve (src/resolution/index.ts:810-813, 2376-2378); that file is PR c2's, so these calls skip only
// the "no ('scope','project')" clause. The key clause and the memo clause stay.
const resolverScopeProjectIsC2 = { resolverScopeProject: 'c2' } as const;

describe.runIf(process.platform === 'linux')("group D framework memos shared across references", () => {
  test("cics.ts:32 transidIndexes: a nested TRAN item's VALUE reaches a later TRANSID", async () => {
    const run = await runMemoCase(cicsTransid);
    expectKeyedTargetParity(run);
    // c2: the resolver's own ('scope','project') (index.ts:810-813, 2376-2378).
    expectSecondReaderPostings(run, cicsTransid, [], resolverScopeProjectIsC2);
  }, 120_000);

  test("swift-objc.ts:54 objcByCandidateSwiftBase: an ObjC rename reaches a later Swift call", async () => {
    const run = await runMemoCase(swiftBridge, { disabledPasses: ['closureCollEdges', 'rnEventEdgesList', 'rnXPlatEdges'] });
    expectKeyedTargetParity(run);
    // The map's fill reads only getNodesByKind('method') (swift-objc.ts buildObjcMap), so its input key
    // is node-kind:method, not a key naming Store.m. c2: the resolver's own ('scope','project').
    expectSecondReaderPostings(run, swiftBridge, [['node-kind', 'method']], resolverScopeProjectIsC2);
  }, 120_000);

  test("vue-router.ts:252 vueRouteTable: a renamed route reaches a later .vue router.push({ name })", async () => {
    const run = await runMemoCase(vueSfcRouteNames, { disabledPasses: ['vueRouterLinkEdges', 'vueEdges'] });
    expectKeyedTargetParity(run);
    // c2: the resolver's own ('scope','project') (index.ts:810-813, 2376-2378).
    expectSecondReaderPostings(run, vueSfcRouteNames, [], resolverScopeProjectIsC2);
  }, 120_000);
});

describe.runIf(process.platform === 'linux')("group D framework memos keyed by the per-reference view", () => {
  test("vue-router.ts:252 vueRouteTable: a renamed route reaches a later router.push({ name })", async () => {
    expectKeyedTargetParity(await runMemoCase(vueRouteNames, { disabledPasses: ['vueRouterLinkEdges'] }));
  }, 120_000);

  test("angular-router.ts:840 angularRouteTable: a changed redirect reaches a later navigate(['/'])", async () => {
    expectKeyedTargetParity(await runMemoCase(angularRedirect));
  }, 120_000);

  test("angular-router.ts:483 constantTexts: a changed route constant reaches the second navigate", async () => {
    expectKeyedTargetParity(await runMemoCase(angularConstant));
  }, 120_000);

  test("react-native.ts:83 nativeMethodMaps: an ambiguous alias reaches a later geo.locate", async () => {
    expectKeyedTargetParity(await runMemoCase(rnAliases, { disabledPasses: ['rnEventEdgesList', 'rnXPlatEdges'] }));
  }, 120_000);
});
