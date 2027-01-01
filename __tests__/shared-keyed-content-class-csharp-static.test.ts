import { describeContentClass } from './shared-keyed-content-class-fixture';

// CSHARP_STATIC_USINGS entry dir:. (name-matcher csharpProjectStaticUsings):
// every `global using static A.B;` of the project, comments included. Each
// background reader calls Helper(), which Tools declares and the global
// static using brings into scope. Outside any project the readers also ask
// csharpGlobalUsings('.'), which reads every `global using`.
const reader = (k: number) => `public class B${k}\n{\n    public void Run() { Helper(); }\n}\n`;
const readers = [0, 1, 2, 3].map(k => `bg/B${k}.cs`);

describeContentClass({
  language: 'C#',
  classId: 'csharp-global-static-usings',
  sites: ['csharpProjectStaticUsings', 'csharpGlobalUsings'],
  disabledPasses: ['mediatrEdges'],
  fixed: {
    'Tools.cs': 'public class Tools\n{\n    public static void Helper() { }\n}\n',
    'Plain.cs': 'public class Plain\n{\n}\n',
    ...Object.fromEntries(readers.map((file, k) => [file, reader(k)])),
  },
  readers,
  plain: 'Plain.cs',
  member: 'Statics.cs',
  matching: 'public class Statics\n{\n}\n/*\nglobal using static Lib.Tools;\n*/\n',
  notMatching: 'public class Statics\n{\n}\n/*\na note on Lib.Tools only.\n*/\n',
  outside: 'Statics.txt',
});
