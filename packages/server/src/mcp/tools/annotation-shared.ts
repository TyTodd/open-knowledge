/**
 * Shared helpers for the CriticMarkup annotation MCP tools (`suggest`,
 * `comment`, `annotations`, `resolve_suggestion`, `resolve_comment`).
 *
 * Not a registered tool — a sibling helper module like `verb-schemas.ts` /
 * `advisory-warnings.ts`. Suggestions and comments live IN the markdown
 * source as CriticMarkup tags (`{++add++}`, `{--del--}`, `{~~old~>new~~}`,
 * `{>>comment<<}`, `{==highlight==}`); the five tools are thin wrappers that
 * read the doc source from disk (same bytes `exec("cat …")` sees) and write
 * through the existing `/api/agent-patch` machinery — no sidecar, no
 * dedicated annotation endpoints. This module owns the tag builders, the
 * lexical tag scanner over the core grammar helpers, the disk-source reader,
 * and the agent-patch problem-type → agent-friendly error translation.
 */

import { existsSync, readFileSync } from 'node:fs';
import { findCriticOpener, matchCriticTag } from '@inkeep/open-knowledge-core';
import { SUPPORTED_DOC_EXTENSIONS } from '../../doc-extensions.ts';
import { resolveWithinRoot } from './path-safety.ts';

/**
 * Shared description block teaching the CriticMarkup constructs. Prepended
 * to each tool's description so every tool call carries the grammar.
 */
export const CRITICMARKUP_GUIDE = [
  'Suggestions and comments live IN the markdown source as CriticMarkup tags:',
  '- `{++text++}` — proposed insertion',
  '- `{--text--}` — proposed deletion',
  '- `{~~old~>new~~}` — proposed substitution (replace old with new)',
  "- `{>>note<<}` — comment; placed immediately after a suggestion tag it reads as that suggestion's rationale",
  '- `{==text==}{>>note<<}` — comment anchored to highlighted text',
  'You can also read the tags with `exec("cat <path>")` and author them directly with `edit` (a skill formalizes that flow) — this tool is a convenience that builds well-formed tags for you.',
].join('\n');

// ─── Tag builders ────────────────────────────────────────────────────────────

export function insertionTag(text: string): string {
  return `{++${text}++}`;
}

export function deletionTag(text: string): string {
  return `{--${text}--}`;
}

export function substitutionTag(oldText: string, newText: string): string {
  return `{~~${oldText}~>${newText}~~}`;
}

export function commentTag(note: string): string {
  return `{>>${note}<<}`;
}

export function highlightTag(text: string): string {
  return `{==${text}==}`;
}

/**
 * Content that would collide with its own tag's delimiters produces a
 * degenerate tag (which round-trips as literal text instead of a review
 * construct). Returns a teaching message, or null when the content is safe.
 */
export function tagDelimiterIssue(
  kind:
    | 'insertion'
    | 'deletion'
    | 'substitution-old'
    | 'substitution-new'
    | 'comment'
    | 'highlight',
  content: string,
): string | null {
  const collisions: Record<typeof kind, string[]> = {
    insertion: ['++}'],
    deletion: ['--}'],
    // The old side splits at the FIRST `~>`, so it may not contain one.
    'substitution-old': ['~>', '~~}'],
    'substitution-new': ['~~}'],
    comment: ['<<}'],
    highlight: ['==}'],
  };
  for (const needle of collisions[kind]) {
    if (content.includes(needle)) {
      return `the ${kind.replace('-', ' ')} text contains \`${needle}\`, which collides with the CriticMarkup delimiters — rephrase it or author the construct manually with \`edit\`.`;
    }
  }
  return null;
}

// ─── Disk-source reader ──────────────────────────────────────────────────────

/**
 * Read the full on-disk text (frontmatter + body) for a doc. Mirrors the
 * `edit` tool's occurrence-offset precedent: agent-patch reconciles disk
 * into Y.Text before matching, so disk bytes are the addressing surface; a
 * divergent live doc yields the server's stale-target error, which the
 * caller re-fetches.
 */
export function readDocSource(
  contentDir: string,
  docName: string,
): { ok: true; text: string } | { ok: false; error: string } {
  for (const ext of SUPPORTED_DOC_EXTENSIONS) {
    const contained = resolveWithinRoot(contentDir, `${docName}${ext}`);
    if (contained.ok && existsSync(contained.abs)) {
      try {
        return { ok: true, text: readFileSync(contained.abs, 'utf-8') };
      } catch (err) {
        // ENOENT after existsSync = vanished mid-read (race) — treat as not
        // found. Any other errno is a real fs fault the agent must see.
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
        return {
          ok: false,
          error: `cannot read "${docName}": ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  }
  return {
    ok: false,
    error: `Document "${docName}" not found. Pass the path relative to the content root (extension optional); check it with \`exec("ls ...")\`.`,
  };
}

// ─── Lexical tag scanner ─────────────────────────────────────────────────────

export type CriticConstructKind =
  | 'insertion'
  | 'deletion'
  | 'substitution'
  | 'comment'
  | 'highlight';

export interface ScannedCriticTag {
  kind: CriticConstructKind;
  /** Full tag bytes, both braces included — the addressing handle. */
  tag: string;
  /** Character offset of the tag's `{` in the document source. */
  offset: number;
  /** Character offset just past the tag's closing `}`. */
  end: number;
  /** 1-based line number of the tag opener. */
  line: number;
  /** 1-based index among tags with IDENTICAL full-tag bytes. */
  occurrence: number;
  /** Inner text for insertion / deletion / comment / highlight. */
  text?: string;
  /** Substitution old side. */
  old?: string;
  /** Substitution new side. */
  new?: string;
}

/** Closing delimiter for each two-char opener signature. */
const TAG_CLOSERS: Record<string, string> = {
  '++': '++}',
  '--': '--}',
  '~~': '~~}',
  '==': '==}',
  '>>': '<<}',
};

/**
 * Scan `source` for well-formed CriticMarkup tags using the core grammar
 * helpers. Purely lexical (openers found via `findCriticOpener`, candidates
 * validated via `matchCriticTag`); degenerate/unclosed tags are skipped as
 * literal text. Note the editor pipeline additionally treats tags inside
 * inline/fenced code, frontmatter, and math as literal — this scanner does
 * not, so listings may include such literals.
 */
export function scanCriticTags(source: string): ScannedCriticTag[] {
  const tags: ScannedCriticTag[] = [];
  const occurrenceCounts = new Map<string, number>();
  let from = 0;
  let lineCursor = 1;
  let lineCursorOffset = 0;
  while (true) {
    const open = findCriticOpener(source, from);
    if (open === -1) break;
    const closer = TAG_CLOSERS[source.slice(open + 1, open + 3)];
    const closeIdx = closer === undefined ? -1 : source.indexOf(closer, open + 3);
    if (closeIdx === -1) {
      from = open + 1; // unclosed — literal text
      continue;
    }
    const end = closeIdx + closer.length;
    const raw = source.slice(open, end);
    const match = matchCriticTag(raw);
    if (!match) {
      from = open + 1; // degenerate — literal text
      continue;
    }
    // Incremental line count: newlines between the previous cursor and here.
    for (let i = lineCursorOffset; i < open; i++) {
      if (source.charCodeAt(i) === 10) lineCursor++;
    }
    lineCursorOffset = open;
    const occurrence = (occurrenceCounts.get(raw) ?? 0) + 1;
    occurrenceCounts.set(raw, occurrence);
    const base = { tag: raw, offset: open, end, line: lineCursor, occurrence };
    switch (match.kind) {
      case 'add':
        tags.push({ kind: 'insertion', ...base, text: match.content });
        break;
      case 'del':
        tags.push({ kind: 'deletion', ...base, text: match.content });
        break;
      case 'sub':
        tags.push({ kind: 'substitution', ...base, old: match.oldContent, new: match.newContent });
        break;
      case 'comment':
        tags.push({ kind: 'comment', ...base, text: match.content });
        break;
      case 'highlight':
        tags.push({ kind: 'highlight', ...base, text: match.content });
        break;
    }
    from = end;
  }
  return tags;
}

// ─── Occurrence / removal geometry ───────────────────────────────────────────

/** Character offset of the Nth (1-based) occurrence of `find`, or -1. */
export function nthOccurrenceOffset(text: string, find: string, occurrence: number): number {
  let from = 0;
  for (let i = 0; i < occurrence; i++) {
    const idx = text.indexOf(find, from);
    if (idx === -1) return -1;
    if (i === occurrence - 1) return idx;
    from = idx + Math.max(1, find.length);
  }
  return -1;
}

/**
 * When a span that resolves to NOTHING is alone on its line, expand it to
 * swallow the line break too — so removing a whole-line tag doesn't leave a
 * stray blank line. Returns the original span when the line has other
 * content (inline tag) or there is no preceding newline to fold into.
 */
export function expandLineRemoval(
  source: string,
  start: number,
  end: number,
): { start: number; end: number } {
  const lineStart = source.lastIndexOf('\n', start - 1) + 1;
  const newlineAfter = source.indexOf('\n', end);
  const lineEnd = newlineAfter === -1 ? source.length : newlineAfter;
  if (source.slice(lineStart, start).trim() !== '' || source.slice(end, lineEnd).trim() !== '') {
    return { start, end };
  }
  if (lineStart > 0) {
    // Swallow the previous line's terminator so no empty line remains.
    return { start: lineStart - 1, end: lineEnd };
  }
  // Tag on the first line — swallow the trailing newline instead.
  return { start: lineStart, end: newlineAfter === -1 ? lineEnd : lineEnd + 1 };
}

// ─── agent-patch error translation ───────────────────────────────────────────

/**
 * Translate a canonicalized `/api/agent-patch` (or `/api/agent-write-md`)
 * failure (`httpPost` result with `ok: false`) into a short machine code
 * plus an actionable agent-facing message. Branches on `type` — the RFC 9457
 * URN is the programmatic-dispatch handle.
 */
export function patchErrorInfo(
  result: Record<string, unknown>,
  docName: string,
): { code: string; message: string } {
  switch (typeof result.type === 'string' ? result.type : undefined) {
    case 'urn:ok:error:target-not-found':
      return {
        code: 'not_found',
        message: `the target text was not found in "${docName}" — quote it VERBATIM from the markdown source (re-read with \`exec("cat <path>")\`), including whitespace and punctuation.`,
      };
    case 'urn:ok:error:stale-target':
      return {
        code: 'stale',
        message: `"${docName}" changed since it was read — the target no longer matches at the resolved position. Re-read the document and retry.`,
      };
    case 'urn:ok:error:frontmatter-edit-not-supported':
      return {
        code: 'frontmatter',
        message:
          'the target intersects the YAML frontmatter — CriticMarkup annotations are body-only. Propose metadata changes via `edit({ document: { path, frontmatter } })`.',
      };
    case 'urn:ok:error:doc-in-conflict':
      return {
        code: 'conflict',
        message: `"${docName}" is in a sync conflict — writes are blocked until it is resolved. Inspect with \`conflicts\`, resolve with \`resolve_conflict\`, then retry.`,
      };
    case 'urn:ok:error:reserved-doc-name':
      return {
        code: 'invalid',
        message: `"${docName}" is a reserved document name — annotations target content documents only.`,
      };
    default: {
      const error = typeof result.error === 'string' ? result.error : 'annotation write failed';
      const detail = typeof result.detail === 'string' ? result.detail : undefined;
      return { code: 'error', message: detail ? `${error} — ${detail}` : error };
    }
  }
}

/**
 * Single-line excerpt for text summaries: whitespace flattened, capped with
 * an ellipsis. `(empty)` keeps zero-width sides (insertions/deletions) readable.
 */
export function inlineExcerpt(value: string, max = 60): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  if (flat === '') return '(empty)';
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}
