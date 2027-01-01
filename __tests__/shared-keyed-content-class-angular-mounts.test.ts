import { describeContentClass } from './shared-keyed-content-class-fixture';

// angularRouteTable (angular-router.ts; c1 review M1), its mounts: read from
// every routes file whose text says loadChildren. a.routes.ts mounts the
// feature routes at /feature (the first mount in path order, so no route's
// name depends on the others). z.routes.ts only mounts, and redirects its
// '' to /feature/list. y.routes.ts mounting z.routes.ts at 'start' puts that
// redirect at /start, where each background reader navigates; without it,
// written as a comment line in its place, the redirect is at / and /start
// names no route. y.routes.ts says no redirectTo, so only its mount moves.
const readers = [0, 1, 2, 3].map(k => `src/app/nav${k}.ts`);
const mounter = (line: string) => `import { Routes } from '@angular/router';\n\nexport const yRoutes: Routes = [\n${line}];\n`;

describeContentClass({
  language: 'Angular (mounts)',
  classId: 'angular-route-mounts',
  sites: ['angularRouteTable'],
  disabledPasses: [],
  fixed: {
    'package.json': '{"dependencies":{"@angular/core":"*","@angular/router":"*"}}\n',
    'src/app/a.routes.ts': "import { Routes } from '@angular/router';\n\nexport const routes: Routes = [\n" +
      "  { path: 'feature', loadChildren: () => import('./feature/feature.routes').then(m => m.featureRoutes) },\n];\n",
    'src/app/z.routes.ts': "import { Routes } from '@angular/router';\n\nexport const zRoutes: Routes = [\n" +
      "  { path: '', redirectTo: '/feature/list', pathMatch: 'full' },\n" +
      "  { path: 'more', loadChildren: () => import('./feature/feature.routes').then(m => m.featureRoutes) },\n];\n",
    'src/app/feature/feature.routes.ts': "import { Routes } from '@angular/router';\nimport { ListPage } from './list.page';\n\n" +
      "export const featureRoutes: Routes = [\n  { path: 'list', component: ListPage },\n];\n",
    'src/app/feature/list.page.ts': 'export class ListPage {}\n',
    'src/app/plain.ts': 'export const plain = 1;\n',
    // No reader imports @angular/router: an edit to a file that imports a package re-extracts its import
    // node, and selection keeps ('lower-name', <package>) for every importer (retainChangedCandidateAnswers).
    ...Object.fromEntries(readers.map((file, k) => [file,
      `export class Nav${k} {\n  constructor(private router: Router) {}\n  go() { this.router.navigate(['/start']); }\n}\n`])),
  },
  readers,
  plain: 'src/app/plain.ts',
  member: 'src/app/y.routes.ts',
  matching: mounter("  { path: 'start', loadChildren: () => import('./z.routes').then(m => m.zRoutes) },\n"),
  notMatching: mounter('  // the start page comes later\n'),
  outside: 'src/app/y.routes.txt',
  fixedMembers: ['src/app/a.routes.ts', 'src/app/z.routes.ts'],
});
