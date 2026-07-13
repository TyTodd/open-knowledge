/**
 * CriticMarkup run scanning + accept/reject transforms — the pure PM layer
 * under the critic review UX (`critic-review.ts` renders/dispatches, this
 * module computes).
 *
 * A RUN is a maximal contiguous sequence of critic-touched inline content
 * inside one textblock:
 *   - a text span marked `criticAdd` / `criticDel` / `criticHighlight`
 *   - a `criticComment` inline atom
 * Adjacency (next segment starts exactly where the previous ends) merges
 * segments into one run, so a substitution (`criticDel(sub)+criticAdd(sub)`)
 * and a `{==text==}{>>note<<}` highlight+comment pair each review as ONE unit
 * with ONE ✓/✗ pair. Runs never cross block boundaries.
 *
 * Because suggestions are real doc content, accept/reject are plain local
 * ProseMirror transactions (no server round-trip; Yjs syncs them; native
 * undo reverts them):
 *   ✓ accept — add: unmark, keep text · del: delete text · highlight:
 *     unmark · comment: delete atom
 *   ✗ reject — add: delete text · del: unmark, keep text · highlight:
 *     unmark · comment: delete atom
 * Substitutions fall out of the per-segment rules (accept = old half
 * deleted + new half unmarked; reject = mirror). Segments are processed in
 * reverse doc order so earlier positions stay valid without remapping.
 */

import { CRITIC_PM_NAMES } from '@inkeep/open-knowledge-core';
import type { Node as PmNode } from '@tiptap/pm/model';
import type { Transaction } from '@tiptap/pm/state';

export type CriticSegmentKind = 'add' | 'del' | 'highlight' | 'comment';

export interface CriticSegment {
  kind: CriticSegmentKind;
  from: number;
  to: number;
  /** True on substitution halves (`{~~old~>new~~}`). */
  sub: boolean;
}

export interface CriticRun {
  from: number;
  to: number;
  segments: CriticSegment[];
}

/** Classify one inline node; null when it carries no critic construct. */
function classifyInline(node: PmNode, pos: number): CriticSegment | null {
  if (node.type.name === CRITIC_PM_NAMES.comment) {
    return { kind: 'comment', from: pos, to: pos + node.nodeSize, sub: false };
  }
  if (!node.isText) return null;
  // criticDel wins classification when marks stack (excludes: '' lets critic
  // marks coexist with formatting marks — and, degenerately, each other).
  for (const kind of ['del', 'add', 'highlight'] as const) {
    const mark = node.marks.find((m) => m.type.name === CRITIC_PM_NAMES[kind]);
    if (mark) {
      return {
        kind,
        from: pos,
        to: pos + node.nodeSize,
        sub: mark.attrs.sub === true,
      };
    }
  }
  return null;
}

/**
 * Scan the doc for critic runs, in document order. O(inline nodes) — cheap
 * enough to run per doc-changing transaction (see critic-review.ts apply).
 */
export function collectCriticRuns(doc: PmNode): CriticRun[] {
  const runs: CriticRun[] = [];
  let current: CriticRun | null = null;
  const flush = () => {
    if (current) {
      runs.push(current);
      current = null;
    }
  };
  doc.descendants((node, pos) => {
    if (!node.isInline) {
      // Entering a new block context — a run never spans blocks.
      flush();
      return true;
    }
    const segment = classifyInline(node, pos);
    if (!segment) {
      flush();
      // Non-critic inline content (plain text, other atoms) breaks the run;
      // no critic constructs can live INSIDE another inline node.
      return false;
    }
    const previous = current?.segments[current.segments.length - 1];
    if (current && previous && segment.from === current.to) {
      // Merge same-kind splits (formatting marks split text nodes) instead
      // of stacking cosmetic segments.
      if (previous.kind === segment.kind && previous.sub === segment.sub) {
        previous.to = segment.to;
      } else {
        current.segments.push(segment);
      }
      current.to = segment.to;
    } else {
      flush();
      current = { from: segment.from, to: segment.to, segments: [segment] };
    }
    return false;
  });
  flush();
  return runs;
}

/** The criticDel-marked TEXT ranges — the read-only-red guard set. */
export function collectCriticDelRanges(runs: readonly CriticRun[]): { from: number; to: number }[] {
  const ranges: { from: number; to: number }[] = [];
  for (const run of runs) {
    for (const segment of run.segments) {
      if (segment.kind === 'del') ranges.push({ from: segment.from, to: segment.to });
    }
  }
  return ranges;
}

function applySegment(tr: Transaction, segment: CriticSegment, keep: boolean): void {
  const schema = tr.doc.type.schema;
  if (segment.kind === 'comment') {
    // Comments resolve (delete) under both gestures.
    tr.delete(segment.from, segment.to);
    return;
  }
  if (segment.kind === 'highlight') {
    // Highlights are anchors for comments — both gestures clear the mark and
    // keep the text.
    tr.removeMark(segment.from, segment.to, schema.marks[CRITIC_PM_NAMES.highlight]);
    return;
  }
  const markName = segment.kind === 'add' ? CRITIC_PM_NAMES.add : CRITIC_PM_NAMES.del;
  if (keep) {
    tr.removeMark(segment.from, segment.to, schema.marks[markName]);
  } else {
    tr.delete(segment.from, segment.to);
  }
}

/**
 * Apply the accept transform for `run` onto `tr` (positions must address
 * `tr.doc` as passed in — callers hand a fresh `state.tr`). Reverse segment
 * order keeps earlier positions valid across the deletes.
 */
export function applyAcceptRun(tr: Transaction, run: CriticRun): Transaction {
  for (let i = run.segments.length - 1; i >= 0; i--) {
    const segment = run.segments[i];
    if (!segment) continue;
    applySegment(tr, segment, /* keep */ segment.kind === 'add');
  }
  return tr;
}

/** Mirror image of {@link applyAcceptRun}. */
export function applyRejectRun(tr: Transaction, run: CriticRun): Transaction {
  for (let i = run.segments.length - 1; i >= 0; i--) {
    const segment = run.segments[i];
    if (!segment) continue;
    applySegment(tr, segment, /* keep */ segment.kind === 'del');
  }
  return tr;
}

/**
 * The next run strictly after `pos`, cycling to the first run when the
 * cursor sits at/past the last one. Null when the doc has no runs. Drives
 * the toolbar badge's jump-to-next-run affordance.
 */
export function findNextRun(runs: readonly CriticRun[], pos: number): CriticRun | null {
  if (runs.length === 0) return null;
  return runs.find((run) => run.from > pos) ?? runs[0] ?? null;
}
