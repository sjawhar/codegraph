import { describe, test } from 'vitest';
import { expectKeyedTargetParity, expectSecondReaderPostings, runMemoCase, type MemoCase } from './shared-memo-fixture';

// Ruling 190, census group d, in PR c1's files: second readers for the view-keyed framework memos
// that __tests__/shared-memo-deps-d.test.ts can only guard.
//
// Those memos are WeakMaps keyed by the context a resolver is handed. A TS/JS `calls` reference is
// witness-eligible and gets a view of its own, so there the memo never hits across references. That
// is not so when the project has a Jest or Vitest manual mock: every production TS/JS reference is
// then resolved through the one mock-free context, not witnessed (src/resolution/index.ts:3137-3138,
// mocklessContextFor at :5594-5598), and the keyed route caches one observed view per context
// (observeDependencyView, :1915-1926). The readers then share the view and the memo. Each case
// below adds one `__mocks__/` file that nothing reads, so that is the only difference from the
// shape that cannot share.
//
// In each case the first reader in path order fills the memo, the change edits only an input the
// fill read, and a later reader's outcome changes. ReferenceResolver posts ('scope','project') for
// these framework readers itself (src/resolution/index.ts:810-813, 2376-2378), so before c2 deletes
// that posting a stale hit is still selected; the posting check and the run with that posting
// removed show the defect. The posting check skips only its "no ('scope','project')" clause for that
// resolver posting, which is c2's file; its key clause and memo clause stay.

const manualMock = { '__mocks__/analytics.ts': 'export function track() {}\n' };

const resolverScopeProjectIsC2 = { resolverScopeProject: 'c2' } as const;

// angular-router.ts:483 `constantTexts`. Nav.first fills the text of links.start.routerLink first;
// Nav.second reads the same key (same file, same chain) and hits. The change edits only
// src/app/links.ts, so both outcomes change; Nav.second is the later reader.
const angularConstantShared: MemoCase = {
  before: {
    ...manualMock,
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

// angular-router.ts:840 `tables` (angularRouteTable). nav-a.ts fills the table first and stays
// unresolved (/nowhere) before and after; only the redirect target of '' changes (no route node
// changes), so nav-b.ts's navigate(['/']) moves from /home to /about. No @Component file, so
// angularTemplateEdges has no candidate.
const angularRedirectShared: MemoCase = {
  before: {
    ...manualMock,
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

// react-native.ts:83 `nativeMethodMaps` (buildRNMaps). a.js's NativeModules.Other.ping() fills the
// maps first and keeps its edge to ios/Aother.m: the resolver claims no name (react-native.ts
// claimsReference), so only a name some node has reaches buildRNMaps, and `ping` is one. An appended
// comment in notes.js binds `geo` a second time, so b.js's geo.locate loses its alias and moves from
// ios/Zgeo.m to ios/Aother.m. rnEventEdgesList and rnXPlatEdges are off: neither has a planner and
// both get candidates here (scoped-synthesis-admission.ts:78, 118).
const rnAliasesShared: MemoCase = {
  before: {
    ...manualMock,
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

describe.runIf(process.platform === 'linux')("group d view-keyed framework memos shared through the mock-free view", () => {
  test("angular-router.ts:483 constantTexts with a manual mock: a changed route constant reaches the second navigate", async () => {
    const run = await runMemoCase(angularConstantShared);
    expectKeyedTargetParity(run);
    // memoHit 'same-file-producer': the memo key holds the reader's own file (readConstantText keys by
    // `${fromFile}\0${expr}`, and resolve passes ref.filePath as fromFile), so only another producer in
    // nav.ts can hit it; the fill reads src/app/links.ts. c2: the resolver's own ('scope','project').
    expectSecondReaderPostings(run, angularConstantShared, [], { ...resolverScopeProjectIsC2, memoHit: 'same-file-producer' });
  }, 120_000);

  test("angular-router.ts:840 angularRouteTable with a manual mock: a changed redirect reaches a later navigate(['/'])", async () => {
    const run = await runMemoCase(angularRedirectShared);
    expectKeyedTargetParity(run);
    expectSecondReaderPostings(run, angularRedirectShared, [], resolverScopeProjectIsC2);
  }, 120_000);

  test("react-native.ts:83 nativeMethodMaps with a manual mock: an ambiguous alias reaches a later geo.locate", async () => {
    const run = await runMemoCase(rnAliasesShared, { disabledPasses: ['rnEventEdgesList', 'rnXPlatEdges'] });
    expectKeyedTargetParity(run);
    // The maps read the files with a bridge marker (the react-native-bridge content class, ruling 199):
    // notes.js is not one at the parent, so b.js posts ('content-class', 'react-native-bridge').
    expectSecondReaderPostings(run, rnAliasesShared, [['content-class', 'react-native-bridge']], resolverScopeProjectIsC2);
  }, 120_000);
});
