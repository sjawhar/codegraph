import { describeContentClass } from './shared-keyed-content-class-fixture';

// CSHARP_GLOBAL_USINGS entry . (name-matcher csharpGlobalUsings): every
// `global using A.B;` of the project, comments included, read outside any
// project. Widget is in namespace Foo.Bar, so each background reader's
// `new Widget()` sees it only through that global using.
const reader = (k: number) => `public class B${k}\n{\n    public void Run() { var w = new Widget(); }\n}\n`;
const readers = [0, 1, 2, 3].map(k => `bg/B${k}.cs`);

describeContentClass({
  language: 'C#',
  classId: 'csharp-global-usings',
  sites: ['csharpGlobalUsings', 'csharpProjectStaticUsings'],
  disabledPasses: ['mediatrEdges'],
  fixed: {
    'Lib/Widget.cs': 'namespace Foo.Bar\n{\n    public class Widget { }\n}\n',
    'Plain.cs': 'public class Plain\n{\n}\n',
    ...Object.fromEntries(readers.map((file, k) => [file, reader(k)])),
  },
  readers,
  plain: 'Plain.cs',
  member: 'GlobalUsings.cs',
  matching: 'public class GlobalUsings\n{\n}\n/*\nglobal using Foo.Bar;\n*/\n',
  notMatching: 'public class GlobalUsings\n{\n}\n/*\na note on Foo.Bar.\n*/\n',
  outside: 'GlobalUsings.txt',
});
