/**
 * CriticMarkup grammar — the shared, dependency-free matching layer.
 *
 * CriticMarkup (http://criticmarkup.com) defines five review constructs:
 *
 *   Addition      `{++text++}`       pending insertion
 *   Deletion      `{--text--}`       pending removal
 *   Substitution  `{~~old~>new~~}`   replace old with new
 *   Comment       `{>>text<<}`       reviewer note
 *   Highlight     `{==text==}`       highlighted range
 *
 * In this pipeline a CriticMarkup tag reaches mdast as a single
 * `mdxTextExpression` / `mdxFlowExpression` node (micromark's MDX expression
 * tokenizer claims `{…}` first), so matching operates on the expression's
 * byte-exact `sourceRaw` — the full tag including both braces. That gives the
 * grammar its scope guards for free: `{++…++}` inside inline code, fenced
 * code, frontmatter, or math never tokenizes as an expression, so it never
 * reaches this matcher and stays literal bytes.
 *
 * The matcher is deliberately strict — anchored on the whole tag, non-empty
 * content on every side. Anything else (empty tags, empty-sided
 * substitutions, unclosed tags) is degenerate and must round-trip as literal
 * text; see `critic-markup-promoter.ts`.
 *
 * Also exports the ProseMirror schema names for the four constructs so app
 * and server layers can reference marks/nodes without importing the TipTap
 * extensions.
 */

/** The five tag openers. A `{` followed by one of these starts a candidate tag. */
export const CRITIC_TAG_OPENERS = ['{++', '{--', '{~~', '{==', '{>>'] as const;

/**
 * ProseMirror schema names for the CriticMarkup constructs.
 * `add` / `del` / `highlight` are marks; `comment` is an inline atom node.
 * A substitution `{~~old~>new~~}` is represented as an adjacent
 * criticDel(old) + criticAdd(new) pair whose marks both carry `sub: true`.
 */
export const CRITIC_PM_NAMES = {
  add: 'criticAdd',
  del: 'criticDel',
  highlight: 'criticHighlight',
  comment: 'criticComment',
} as const;

export type CriticTagKind = 'add' | 'del' | 'highlight' | 'comment' | 'sub';

export interface CriticSpanTagMatch {
  kind: 'add' | 'del' | 'highlight';
  /** Raw markdown bytes between the delimiters (non-empty). */
  content: string;
}

export interface CriticCommentTagMatch {
  kind: 'comment';
  /** Raw comment bytes between `{>>` and `<<}` (non-empty, kept verbatim). */
  content: string;
}

export interface CriticSubTagMatch {
  kind: 'sub';
  /** Raw bytes before the first `~>` (non-empty). */
  oldContent: string;
  /** Raw bytes after the first `~>` (non-empty). */
  newContent: string;
}

export type CriticTagMatch = CriticSpanTagMatch | CriticCommentTagMatch | CriticSubTagMatch;

// Anchored on the full tag (including both braces). Content is greedy so the
// LAST closer wins (`{++a++b++}` → content `a++b`); the substitution old side
// is lazy so the FIRST `~>` splits (`{~~a~>b~>c~~}` → old `a`, new `b~>c`).
const ADD_RE = /^\{\+\+([\s\S]+)\+\+\}$/;
const DEL_RE = /^\{--([\s\S]+)--\}$/;
const HIGHLIGHT_RE = /^\{==([\s\S]+)==\}$/;
const COMMENT_RE = /^\{>>([\s\S]+)<<\}$/;
const SUB_RE = /^\{~~([\s\S]+?)~>([\s\S]+)~~\}$/;

/** True when `raw` begins with one of the five CriticMarkup openers. */
export function startsWithCriticOpener(raw: string): boolean {
  if (raw.charCodeAt(0) !== 123 /* { */) return false;
  const two = raw.slice(1, 3);
  return two === '++' || two === '--' || two === '~~' || two === '==' || two === '>>';
}

/**
 * Index of the next CriticMarkup opener at or after `from`, or -1.
 * Scans `{` occurrences and checks the two following characters.
 */
export function findCriticOpener(text: string, from = 0): number {
  let idx = text.indexOf('{', from);
  while (idx !== -1) {
    if (startsWithCriticOpener(text.slice(idx, idx + 3))) return idx;
    idx = text.indexOf('{', idx + 1);
  }
  return -1;
}

/**
 * Match one full CriticMarkup tag (both braces included).
 * Returns null for anything degenerate — empty content, empty-sided
 * substitution, wrong closer — which callers must treat as literal text.
 */
export function matchCriticTag(raw: string): CriticTagMatch | null {
  if (!startsWithCriticOpener(raw) || raw.charCodeAt(raw.length - 1) !== 125 /* } */) {
    return null;
  }
  switch (raw.slice(1, 3)) {
    case '++': {
      const m = ADD_RE.exec(raw);
      return m ? { kind: 'add', content: m[1] } : null;
    }
    case '--': {
      const m = DEL_RE.exec(raw);
      return m ? { kind: 'del', content: m[1] } : null;
    }
    case '==': {
      const m = HIGHLIGHT_RE.exec(raw);
      return m ? { kind: 'highlight', content: m[1] } : null;
    }
    case '>>': {
      const m = COMMENT_RE.exec(raw);
      return m ? { kind: 'comment', content: m[1] } : null;
    }
    case '~~': {
      const m = SUB_RE.exec(raw);
      return m ? { kind: 'sub', oldContent: m[1], newContent: m[2] } : null;
    }
    default:
      return null;
  }
}
