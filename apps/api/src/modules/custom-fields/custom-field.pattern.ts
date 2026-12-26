import RE2 from 're2';

/**
 * An administrator's `validation.pattern`, compiled and run by RE2 (the `re2`
 * package: Google's engine, prebuilt for the platforms the API runs on) and
 * never by V8's `RegExp`.
 *
 * Why not `RegExp`: the pattern is written by an administrator and run, in
 * the request, on every value every user writes. V8 backtracks, so a pattern
 * such as `(a|a)*b`, `(a|aa)+$` or `.*.*.*.*x` takes exponential or
 * polynomial time on a crafted value and blocks the event loop for everyone,
 * and no check of the pattern's text catches every such shape (CodeQL
 * js/regex-injection). RE2 matches in time linear in the value's length by
 * construction. What it leaves out is exactly what needs backtracking:
 * backreferences (`\1`, `\k<name>`) and lookaround (`(?=`, `(?!`, `(?<=`,
 * `(?<!`); it also caps a repetition count at 1,000. Those patterns are
 * refused when the administrator saves them, by the engine that runs them on
 * values, so a pattern that saves always runs.
 *
 * What a pattern does cost is its compile (over 100 ms for a counted
 * repetition of a Unicode class), so each is compiled once and kept, and a
 * costly one is refused when saved (`patternCostProblem`).
 *
 * Syntax: https://github.com/google/re2/wiki/Syntax. RE2 always works in
 * unicode mode (code points, `\p{L}`), as the `u` flag did before.
 */
export interface CompiledPattern {
  /** Whether the whole value matches. */
  test(value: string): boolean;
}

/** The pattern anchored: the whole value must match, not a part of it. */
const anchored = (pattern: string) => `^(?:${pattern})$`;

// shortcut: per process, 100 patterns, oldest out: one that matched long values holds about 3 MB at most; raise it if instances serve more distinct costly ones (an ordinary one compiles in microseconds).
const compiledPatterns = new Map<string, CompiledPattern>();
export const MAX_COMPILED_PATTERNS = 100;

/**
 * Compiles a pattern for the values, or throws a `SyntaxError` with RE2's
 * reason (see `patternProblem` for the administrator's message).
 */
export function compilePattern(pattern: string): CompiledPattern {
  const kept = compiledPatterns.get(pattern);
  if (kept) return kept;
  const re = new RE2(anchored(pattern), 'u');
  // RE2 without the `g` flag ignores lastIndex, like RegExp.
  const compiled = { test: (value: string) => re.test(value) };
  if (compiledPatterns.size >= MAX_COMPILED_PATTERNS) {
    compiledPatterns.delete(compiledPatterns.keys().next().value!);
  }
  compiledPatterns.set(pattern, compiled);
  return compiled;
}

/** RE2's memory budget for a new pattern: the worst one within it compiles in about 5 ms. */
const COMPILE_BUDGET = 1_000_000;

/**
 * Why RE2 does not take the pattern within a memory budget: a `SyntaxError`
 * for its syntax, any other error for its cost. `RE2.Set` is the one RE2
 * entry with a budget, and it gives up as soon as the program outgrows it.
 */
function refusalWithin(maxMem: number, pattern: string): Error | null {
  try {
    new RE2.Set([anchored(pattern)], 'u', { maxMem });
    return null;
  } catch (error) {
    return error as Error;
  }
}

/**
 * `null` unless the pattern is too costly to take. Apart from
 * `patternProblem`: a pattern stored before this rule still runs, so it is
 * asked of new patterns only.
 */
export function patternCostProblem(pattern: string): string | null {
  const refusal = refusalWithin(COMPILE_BUDGET, pattern);
  return refusal && !(refusal instanceof SyntaxError)
    ? 'Too costly to run: a counted repetition of a large class, such as \\p{L}{1,100}, makes a huge pattern. Use + or * and limit the length with minLength and maxLength.'
    : null;
}

/** `null` when RE2 takes the pattern's syntax; otherwise why not, for the administrator. */
export function patternProblem(pattern: string): string | null {
  // No program fits one byte: only the syntax is read, whatever the pattern costs.
  const refusal = refusalWithin(1, pattern);
  if (refusal instanceof SyntaxError) {
    // RE2's messages: `<reason>: <the fragment it stopped at>`.
    const { message } = refusal;
    const reason = message.split(':')[0]!.trim();
    const fragment = message.slice(reason.length + 1).trim();
    if (reason === 'invalid perl operator' && fragment.startsWith('(?')) {
      return 'Lookahead and lookbehind ((?=, (?!, (?<=, (?<!) are not supported: rewrite the pattern without them.';
    }
    if (reason === 'invalid escape sequence' && /^\\([1-9]|k)/.test(fragment)) {
      return 'Backreferences (\\1, \\k<name>) are not supported: rewrite the pattern without them.';
    }
    if (reason === 'invalid repetition size') {
      return 'A repetition count is at most 1,000.';
    }
    return `Not a valid regular expression (${reason}).`;
  }
  return null;
}
