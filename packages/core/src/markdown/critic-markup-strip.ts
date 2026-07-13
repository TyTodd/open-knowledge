/**
 * stripCriticMarkup — pure projection of a CriticMarkup-bearing document onto
 * its "original" (reject-all) or "edited" (accept-all) clean form.
 *
 *   mode 'original':  deletion → keep content · addition → drop ·
 *                     substitution → keep old · comment → drop ·
 *                     highlight → keep content
 *   mode 'edited':    deletion → drop · addition → keep content ·
 *                     substitution → keep new · comment → drop ·
 *                     highlight → keep content
 *
 * NOT a regex reimplementation: the source is parsed through the same mdast
 * plugin stack the editor pipeline uses (`ACTIVE_MDAST_PLUGINS`, including
 * the critic promoter), and replacements are spliced by the promoted nodes'
 * byte offsets. Tags inside inline code, fenced code, frontmatter, math, or
 * any other opaque region never become critic nodes, so they stay untouched
 * — identical guard behavior to the editor parse. Degenerate tags (empty,
 * unclosed, empty-sided substitutions) are literal text and also survive
 * unchanged. All other bytes are preserved exactly.
 *
 * A tag that filled a whole block (a promoted flow expression) and resolves
 * to nothing (e.g. a rejected added paragraph, or a standalone comment) is
 * removed together with its line and one adjacent blank separator so the
 * result reads as a human would expect.
 *
 * If the document fails to parse outright (e.g. broken MDX elsewhere), the
 * source is returned unchanged — never a partial strip.
 */

import type { Root } from 'mdast';
import remarkFrontmatter from 'remark-frontmatter';
import { type Processor, unified } from 'unified';
import { visit } from 'unist-util-visit';
import { findCriticOpener } from './critic-markup-grammar.ts';
import type {
  CriticAddMdast,
  CriticCommentMdast,
  CriticDelMdast,
  CriticHighlightMdast,
} from './mdast-augmentation.ts';
import { ACTIVE_MDAST_PLUGINS, parseMdToMdast } from './pipeline.ts';

export type CriticStripMode = 'original' | 'edited';

let cachedProcessor: Processor | null = null;

/**
 * Transformer-only processor built from the exact editor plugin stack (no
 * remark-prosemirror compiler — strip never touches PM).
 */
function getStripProcessor(): Processor {
  if (cachedProcessor) return cachedProcessor;
  // Strip receives full FILE bytes (the editor pipeline gets
  // frontmatter-stripped source via the bridge), so frontmatter must be an
  // opaque region here — tags inside it stay untouched.
  let processor = unified().use(remarkFrontmatter, ['yaml']) as unknown as Processor;
  for (const entry of ACTIVE_MDAST_PLUGINS) {
    const hasOptions = 'options' in entry && entry.options !== undefined;
    processor = (
      hasOptions
        ? // biome-ignore lint/suspicious/noExplicitAny: heterogeneous plugin entries can't be narrowed in iteration (same as createParseProcessor)
          (processor as any).use(entry.plugin, entry.options)
        : // biome-ignore lint/suspicious/noExplicitAny: same
          (processor as any).use(entry.plugin)
    ) as Processor;
  }
  processor.freeze();
  cachedProcessor = processor;
  return processor;
}

interface StripSpan {
  start: number;
  end: number;
  replacement: string;
  /** Tag occupied a whole block — eligible for line + blank-separator removal. */
  flow: boolean;
}

function spanOffsets(node: {
  position?: { start?: { offset?: number }; end?: { offset?: number } };
}): { start: number; end: number } | null {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (typeof start !== 'number' || typeof end !== 'number' || end <= start) return null;
  return { start, end };
}

function collectSpans(tree: Root, mode: CriticStripMode): StripSpan[] {
  const spans: StripSpan[] = [];
  visit(tree, (node) => {
    switch (node.type) {
      case 'criticAdd': {
        const add = node as CriticAddMdast;
        if (add.data?.criticSubConsumed === true) return; // handled at the paired criticDel
        const offsets = spanOffsets(add);
        const content = add.data?.criticContent;
        if (!offsets || typeof content !== 'string') return;
        spans.push({
          ...offsets,
          replacement: mode === 'edited' ? content : '',
          flow: add.data?.criticFlow === true,
        });
        return;
      }
      case 'criticDel': {
        const del = node as CriticDelMdast;
        const offsets = spanOffsets(del);
        const content = del.data?.criticContent;
        if (!offsets || typeof content !== 'string') return;
        const subNew = del.data?.criticSubNew;
        const replacement =
          typeof subNew === 'string'
            ? mode === 'original'
              ? content
              : subNew
            : mode === 'original'
              ? content
              : '';
        spans.push({ ...offsets, replacement, flow: del.data?.criticFlow === true });
        return;
      }
      case 'criticHighlight': {
        const highlight = node as CriticHighlightMdast;
        const offsets = spanOffsets(highlight);
        const content = highlight.data?.criticContent;
        if (!offsets || typeof content !== 'string') return;
        spans.push({ ...offsets, replacement: content, flow: false });
        return;
      }
      case 'criticComment': {
        const comment = node as CriticCommentMdast;
        const offsets = spanOffsets(comment);
        if (!offsets) return;
        spans.push({ ...offsets, replacement: '', flow: comment.data?.criticFlow === true });
        return;
      }
      default:
        return;
    }
  });
  return spans;
}

/**
 * A whole-block tag resolving to nothing takes its line and one adjacent
 * blank separator with it. Applies only when the tag is truly alone on its
 * line(s) — indented/quoted contexts fall back to the plain splice.
 */
function expandFlowRemoval(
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
  let expandedStart = lineStart;
  let expandedEnd = newlineAfter === -1 ? source.length : newlineAfter + 1;
  if (expandedEnd < source.length && source[expandedEnd] === '\n') {
    // Swallow the blank separator that followed the removed block.
    expandedEnd += 1;
  } else if (
    expandedEnd >= source.length &&
    expandedStart >= 2 &&
    source[expandedStart - 1] === '\n' &&
    source[expandedStart - 2] === '\n'
  ) {
    // Block was last in the document — swallow the preceding separator instead.
    expandedStart -= 1;
  }
  return { start: expandedStart, end: expandedEnd };
}

/** Merge overlapping/touching pure-removal spans (stacked flow removals). */
function normalizeSpans(spans: StripSpan[]): StripSpan[] {
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: StripSpan[] = [];
  for (const span of spans) {
    const prev = merged[merged.length - 1];
    if (prev && span.start < prev.end) {
      if (prev.replacement === '' && span.replacement === '') {
        prev.end = Math.max(prev.end, span.end);
        continue;
      }
      // Overlapping spans with content should be impossible (tags are
      // disjoint byte ranges); drop the later one defensively.
      continue;
    }
    merged.push(span);
  }
  return merged;
}

/**
 * Project `source` onto its clean form for the given review outcome.
 *
 * 'original' rejects every pending change; 'edited' accepts every pending
 * change. Comments and highlight tags are removed in both modes (highlight
 * content is kept). Bytes outside well-formed CriticMarkup tags are
 * preserved exactly.
 */
export function stripCriticMarkup(source: string, mode: CriticStripMode): string {
  if (!source || findCriticOpener(source, 0) === -1) return source;

  let tree: Root;
  try {
    tree = parseMdToMdast(source, getStripProcessor());
  } catch {
    return source; // unparseable document — never partially strip
  }

  const rawSpans = collectSpans(tree, mode);
  if (rawSpans.length === 0) return source;

  const expanded = rawSpans.map((span) =>
    span.replacement === '' && span.flow
      ? { ...span, ...expandFlowRemoval(source, span.start, span.end) }
      : span,
  );
  const spans = normalizeSpans(expanded);

  let result = source;
  for (let i = spans.length - 1; i >= 0; i--) {
    const { start, end, replacement } = spans[i];
    result = result.slice(0, start) + replacement + result.slice(end);
  }
  return result;
}
