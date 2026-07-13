/**
 * criticReviewPlugin — filterTransaction (read-only red), ✓/✗ dispatch metas,
 * husk verification (emptied critic content leaves NO tag in the serialized
 * bytes), and native-undo revert. Headless — pure EditorState +
 * applyTransaction (which is the code path that consults
 * plugin.spec.filterTransaction), no view, no DOM.
 */

import { describe, expect, test } from 'bun:test';
import { MarkdownManager, sharedExtensions } from '@inkeep/open-knowledge-core';
import { getSchema } from '@tiptap/core';
import { history, undo } from '@tiptap/pm/history';
import { EditorState, type Transaction } from '@tiptap/pm/state';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import { criticReviewKey, criticReviewPlugin, dispatchCriticAction } from './critic-review';
import { type CriticRun, type CriticSegment, collectCriticRuns } from './critic-runs';

const md = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);

function stateFrom(source: string): EditorState {
  return EditorState.create({
    doc: schema.nodeFromJSON(md.parse(source)),
    plugins: [history(), criticReviewPlugin()],
  });
}

function serialize(state: EditorState): string {
  return md.serialize(state.doc.toJSON()).replace(/\n$/, '');
}

function segment(state: EditorState, kind: CriticSegment['kind']): CriticSegment {
  for (const run of collectCriticRuns(state.doc)) {
    const found = run.segments.find((s) => s.kind === kind);
    if (found) return found;
  }
  throw new Error(`no ${kind} segment in doc`);
}

/** Apply through applyTransaction (filter-consulting path); report both. */
function tryApply(state: EditorState, tr: Transaction): { state: EditorState; applied: boolean } {
  const result = state.applyTransaction(tr);
  return { state: result.state, applied: result.transactions.length > 0 };
}

/** Minimal dispatch harness for the widget-dispatch and undo tests. */
function makeView(initial: EditorState) {
  const view = {
    state: initial,
    dispatch(tr: Transaction) {
      view.state = view.state.applyTransaction(tr).state;
    },
  };
  return view;
}

describe('filterTransaction — read-only red', () => {
  test('LOCAL insert inside a criticDel range is rejected', () => {
    const state = stateFrom('keep {--red--} tail');
    const del = segment(state, 'del');
    const { state: next, applied } = tryApply(state, state.tr.insertText('x', del.from + 1));
    expect(applied).toBe(false);
    expect(next.doc.eq(state.doc)).toBe(true);
  });

  test('LOCAL delete overlapping a criticDel boundary is rejected', () => {
    const state = stateFrom('keep {--red--} tail');
    const del = segment(state, 'del');
    const crossing = tryApply(state, state.tr.delete(del.from - 1, del.from + 1));
    expect(crossing.applied).toBe(false);
    const inside = tryApply(state, state.tr.delete(del.from + 1, del.to - 1));
    expect(inside.applied).toBe(false);
  });

  test('boundary edits pass — typing immediately before/after red is allowed', () => {
    const state = stateFrom('keep {--red--} tail');
    const del = segment(state, 'del');
    expect(tryApply(state, state.tr.insertText('x', del.from)).applied).toBe(true);
    expect(tryApply(state, state.tr.insertText('x', del.to)).applied).toBe(true);
  });

  test('mark toggles across red pass (no replaced ranges)', () => {
    const state = stateFrom('keep {--red--} tail');
    const del = segment(state, 'del');
    const strong = schema.marks.bold ?? schema.marks.strong;
    if (!strong) throw new Error('no strong/bold mark in schema');
    expect(tryApply(state, state.tr.addMark(del.from, del.to, strong.create())).applied).toBe(true);
  });

  test('remote/y-sync transactions pass even inside red', () => {
    const state = stateFrom('keep {--red--} tail');
    const del = segment(state, 'del');
    const tr = state.tr.delete(del.from, del.to);
    tr.setMeta(ySyncPluginKey, { isChangeOrigin: true });
    expect(tryApply(state, tr).applied).toBe(true);
  });

  test('deleting a whole criticComment atom passes (resolve gesture)', () => {
    const state = stateFrom('a {>>note<<} b');
    const comment = segment(state, 'comment');
    const { state: next, applied } = tryApply(state, state.tr.delete(comment.from, comment.to));
    expect(applied).toBe(true);
    expect(serialize(next)).toBe('a  b');
  });

  test('edits in green (criticAdd) content pass — green is natively editable', () => {
    const state = stateFrom('a {++grown++} b');
    const add = segment(state, 'add');
    expect(tryApply(state, state.tr.insertText('x', add.from + 1)).applied).toBe(true);
  });
});

describe('✓/✗ dispatch — meta-tagged local transforms', () => {
  test('accept of a sub run passes the filter and applies both halves', () => {
    const view = makeView(stateFrom('a {~~old~>new~~} b'));
    const run = collectCriticRuns(view.state.doc)[0] as CriticRun;
    expect(dispatchCriticAction(view, run, 'accept')).toBe(true);
    expect(serialize(view.state)).toBe('a new b');
  });

  test('reject of a del run unmarks in place (filter bypassed via meta)', () => {
    const view = makeView(stateFrom('keep {--red--} tail'));
    const run = collectCriticRuns(view.state.doc)[0] as CriticRun;
    expect(dispatchCriticAction(view, run, 'reject')).toBe(true);
    expect(serialize(view.state)).toBe('keep red tail');
  });

  test('dispatch no-ops when the captured run no longer exists at that range', () => {
    const view = makeView(stateFrom('keep {--red--} tail'));
    const run = collectCriticRuns(view.state.doc)[0] as CriticRun;
    const stale: CriticRun = { ...run, from: run.from + 5, to: run.to + 5 };
    expect(dispatchCriticAction(view, stale, 'accept')).toBe(false);
    expect(serialize(view.state)).toBe('keep {--red--} tail');
  });

  test('native undo reverts an accept in one step (history replay passes the filter)', () => {
    const view = makeView(stateFrom('a {~~old~>new~~} b'));
    const original = serialize(view.state);
    const run = collectCriticRuns(view.state.doc)[0] as CriticRun;
    dispatchCriticAction(view, run, 'accept');
    expect(serialize(view.state)).toBe('a new b');
    const undone = undo(view.state, (tr) => view.dispatch(tr));
    expect(undone).toBe(true);
    expect(serialize(view.state)).toBe(original);
    // The restored red range is guarded again.
    const del = segment(view.state, 'del');
    expect(tryApply(view.state, view.state.tr.insertText('x', del.from + 1)).applied).toBe(false);
  });
});

describe('husk rule — emptied critic content leaves no tag', () => {
  test('type-select-delete inside green → serialized bytes contain no {++ tag', () => {
    const view = makeView(stateFrom('a {++grown++} b'));
    const add = segment(view.state, 'add');
    view.dispatch(view.state.tr.delete(add.from, add.to));
    const bytes = serialize(view.state);
    expect(bytes).toBe('a  b');
    expect(bytes).not.toContain('{++');
    expect(bytes).not.toContain('{++++}');
    expect(collectCriticRuns(view.state.doc)).toHaveLength(0);
  });

  test('emptying the NEW half of a sub pair re-serializes the orphaned old half as a plain {--..--}', () => {
    const view = makeView(stateFrom('x {~~old~>new~~} y'));
    const add = segment(view.state, 'add');
    // Deleting the green half is allowed (adjacent to red, never inside it).
    view.dispatch(view.state.tr.delete(add.from, add.to));
    const bytes = serialize(view.state);
    expect(bytes).toBe('x {--old--} y');
    expect(bytes).not.toContain('~~');
  });

  test('emptying the OLD half is blocked by read-only red (no husk path from typing)', () => {
    const state = stateFrom('x {~~old~>new~~} y');
    const del = segment(state, 'del');
    expect(tryApply(state, state.tr.delete(del.from, del.to)).applied).toBe(false);
  });
});

describe('plugin state — runs + widget decorations', () => {
  test('suggestion runs get a widget at the run end; comment runs get NONE', () => {
    // Comments review in the sidebar (Comments tab) — a highlight+comment
    // pair renders as plain highlighting, no inline ✓/✗.
    const state = stateFrom('{--a--} mid {==b==}{>>note<<}');
    const pluginState = criticReviewKey.getState(state);
    const runs = collectCriticRuns(state.doc);
    expect(pluginState?.runs).toHaveLength(2);
    const delRun = runs.find((run) => run.segments.some((s) => s.kind === 'del'));
    const decos = pluginState?.decorations.find() ?? [];
    expect(decos).toHaveLength(1);
    expect(decos[0]?.from).toBe(delRun?.to as number);
  });

  test('a comment-only run gets no widget', () => {
    const state = stateFrom('a {>>doc note<<} b');
    expect(criticReviewKey.getState(state)?.decorations.find() ?? []).toHaveLength(0);
  });

  test('a sub pair with trailing rationale comment KEEPS its widget', () => {
    const state = stateFrom('a {~~old~>new~~}{>>because<<} b');
    const runs = collectCriticRuns(state.doc);
    expect(runs).toHaveLength(1);
    const decos = criticReviewKey.getState(state)?.decorations.find() ?? [];
    expect(decos).toHaveLength(1);
    expect(decos[0]?.from).toBe(runs[0]?.to as number);
  });

  test('a bare highlight run (no comment → no sidebar card) keeps its widget', () => {
    const state = stateFrom('a {==hl==} b');
    expect(criticReviewKey.getState(state)?.decorations.find() ?? []).toHaveLength(1);
  });

  test('selection-only transactions keep the previous plugin state object', () => {
    const state = stateFrom('keep {--red--} tail');
    const before = criticReviewKey.getState(state);
    const next = state.apply(state.tr.setMeta('pointer', true));
    expect(criticReviewKey.getState(next)).toBe(before ?? null);
  });
});
