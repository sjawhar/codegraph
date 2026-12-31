import { describeContentClass } from './shared-keyed-content-class-fixture';

// angularRouteTable (angular-router.ts; c1 review M1), its redirects: read
// from every routes file whose text says redirectTo. app.routes.ts holds the
// routes home and about; zz.routes.ts holds the route zz, and its
// `'' -> 'about'` redirect sends each background reader's navigate(['/']) to
// the about route. Without the redirect, written as a comment line in its
// place so no route moves, '/' names no route.
const readers = [0, 1, 2, 3].map(k => `src/app/nav${k}.ts`);
const zz = (first: string) => "import { Routes } from '@angular/router';\nimport { AboutPage } from './about.page';\n\n" +
  `export const zzRoutes: Routes = [\n${first}  { path: 'zz', component: AboutPage },\n];\n`;

describeContentClass({
  language: 'Angular (redirects)',
  classId: 'angular-route-redirects',
  sites: ['angularRouteTable'],
  disabledPasses: [],
  fixed: {
    'package.json': '{"dependencies":{"@angular/core":"*","@angular/router":"*"}}\n',
    'src/app/app.routes.ts': "import { Routes } from '@angular/router';\nimport { HomePage } from './home.page';\n" +
      "import { AboutPage } from './about.page';\n\nexport const routes: Routes = [\n" +
      "  { path: 'home', component: HomePage },\n  { path: 'about', component: AboutPage },\n];\n",
    'src/app/home.page.ts': 'export class HomePage {}\n',
    'src/app/about.page.ts': 'export class AboutPage {}\n',
    'src/app/plain.ts': 'export const plain = 1;\n',
    // No reader imports @angular/router: an edit to a file that imports a package re-extracts its import
    // node, and selection keeps ('lower-name', <package>) for every importer (retainChangedCandidateAnswers).
    ...Object.fromEntries(readers.map((file, k) => [file,
      `export class Nav${k} {\n  constructor(private router: Router) {}\n  go() { this.router.navigate(['/']); }\n}\n`])),
  },
  readers,
  plain: 'src/app/plain.ts',
  member: 'src/app/zz.routes.ts',
  matching: zz("  { path: '', redirectTo: 'about', pathMatch: 'full' },\n"),
  notMatching: zz('  // the default route comes later\n'),
  outside: 'src/app/zz.routes.txt',
});
