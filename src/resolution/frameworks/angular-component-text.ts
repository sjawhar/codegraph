/**
 * The text of Angular component declarations, read by one parser for two
 * readers: angularTemplateEdges (angular-template-synthesizer.ts), which
 * matches a template's tags to the components that declare them, and the
 * `angular-selector` content family (content-classes.ts), whose class for a
 * selector holds the files that declare it. Both take a file's selectors from
 * {@link angularComponentDeclarations}, so a file the family lists for a
 * selector is a file the pass reads that selector from, and the reverse.
 *
 * content-classes.ts imports this module, so it imports only text helpers that
 * import nothing back (content-class-registry-cycle.test.ts).
 */
import { stripCommentsForRegex } from '../strip-comments';
import { readStringAt } from './expo-router';
import { matchBracket, readFields, skipString } from './object-literal';

/** A `$localize` tagged template's default text: `` $localize`:kebab-case@@routes.about:about` `` is `about`. */
export function localizeDefault(text: string): string | null {
  const m = /^\$localize\s*`((?:[^`\\$]|\\.)*)`$/.exec(text.trim());
  if (!m) return null;
  const body = m[1]!;
  // `:meaning|description@@id:text` — the metadata block is the leading `:…:`.
  const meta = /^:[^:]*:/.exec(body);
  return meta ? body.slice(meta[0].length) : body;
}

/**
 * A string written statically: a literal, a `$localize` default, or `+`
 * between those — `'/' + $localize`:…:about``, as Ghostfolio builds its
 * links. Null when any part is computed.
 */
export function staticString(text: string): string | null {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > 0) {
    let part: string | null = null;
    let used = 0;
    const q = rest[0];
    if (q === '"' || q === "'") {
      part = readStringAt(rest, 0);
      used = part === null ? 0 : skipString(rest, 0) + 1;
    } else if (rest.startsWith('$localize')) {
      const tick = rest.indexOf('`');
      const end = tick < 0 ? -1 : skipString(rest, tick);
      if (end > 0) {
        part = localizeDefault(rest.slice(0, end + 1));
        used = end + 1;
      }
    } else if (q === '`') {
      const end = skipString(rest, 0);
      const body = end > 0 ? rest.slice(1, end) : '';
      if (end > 0 && !body.includes('${')) {
        part = body;
        used = end + 1;
      }
    }
    if (part === null || used === 0) return null;
    parts.push(part);
    rest = rest.slice(used).trim();
    if (rest.length === 0) break;
    if (rest[0] !== '+') return null;
    rest = rest.slice(1).trim();
  }
  return parts.length > 0 ? parts.join('') : null;
}

/** An element selector: `app-article-list`, not `[appDirective]` or `button[app-x]`. */
const ELEMENT_SELECTOR = /^[a-zA-Z][\w-]*$/;

/** One `@Component({…})` and the class it decorates, as the file's text writes them. */
export interface AngularComponentDeclaration {
  /** The decorated class's name. */
  readonly className: string;
  /** The element selectors of its `selector` field (a static string, split at commas). */
  readonly selectors: readonly string[];
  /** The decorator object's fields, at their offsets in the file's text. */
  readonly fields: ReadonlyMap<string, { text: string; at: number }>;
}

/**
 * Every `@Component({…})` the text writes before a class, comments aside, in
 * text order, with the class's name and its element selectors.
 */
export function angularComponentDeclarations(content: string): AngularComponentDeclaration[] {
  const out: AngularComponentDeclaration[] = [];
  if (!content.includes('@Component')) return out;
  const safe = stripCommentsForRegex(content, 'typescript');
  const decorator = /@Component\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = decorator.exec(safe)) !== null) {
    const paren = m.index + m[0].length - 1;
    const close = matchBracket(safe, paren);
    if (close < 0) continue;
    decorator.lastIndex = close;
    const open = safe.indexOf('{', paren);
    if (open < 0 || open > close) continue;
    const objEnd = matchBracket(safe, open);
    if (objEnd < 0) continue;
    const cls = /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(safe.slice(close + 1, close + 400));
    if (!cls) continue;
    const fields = readFields(safe, open, objEnd);
    const selectorText = fields.get('selector')?.text;
    const selector = selectorText ? staticString(selectorText) : null;
    const selectors = (selector ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => ELEMENT_SELECTOR.test(s));
    out.push({ className: cls[1]!, selectors, fields });
  }
  return out;
}

/** The element selectors a file's components declare: the keys of the `angular-selector` content family. */
export function angularElementSelectors(content: string): Set<string> {
  const selectors = new Set<string>();
  for (const declaration of angularComponentDeclarations(content)) {
    for (const selector of declaration.selectors) selectors.add(selector);
  }
  return selectors;
}
