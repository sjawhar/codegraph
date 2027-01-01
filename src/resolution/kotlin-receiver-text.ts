/**
 * The receiver types one Kotlin file's text writes, from that text alone,
 * comments aside: the one reading both the content class
 * kotlin-receiver-types (content-classes.ts, ruling 199) and the project memo
 * (name-matcher.ts kotlinReceiverTypes) make, so a file is a class member
 * exactly when the memo takes something from it.
 */
import { stripCommentsForRegex } from './strip-comments';

export interface KotlinReceiverNames {
  /** The type each function type takes as its receiver: `Module` in `Module.() -> Unit`. */
  receivers: string[];
  /**
   * Each part of the type an extension function extends: `StringBuilder` in
   * `fun StringBuilder.padInt(…)`, `Outer` and `Inner` in `fun Outer.Inner.f()`.
   */
  extended: string[];
}

export function kotlinReceiverNamesIn(text: string): KotlinReceiverNames {
  const source = stripCommentsForRegex(text, 'java');
  return {
    receivers: [...source.matchAll(/\b([A-Z]\w*)(?:<[^<>()]*(?:<[^<>()]*>[^<>()]*)*>)?\s*\.\s*\(/g)].map(m => m[1]!),
    extended: [...source.matchAll(/\bfun\s+(?:<[^>]*>\s*)?([A-Z]\w*(?:\.[A-Z]\w*)*)(?:<[^<>()]*(?:<[^<>()]*>[^<>()]*)*>)?\??\.[A-Za-z_`][\w`]*\s*\(/g)]
      .flatMap(m => m[1]!.split('.')),
  };
}
