/**
 * critic-runs — run scanning + accept/reject transforms, pinned at both the
 * PM level (doc shape after the transform) and the byte level (core
 * serializer output: accepted/rejected constructs leave NO critic tags
 * behind). Headless — pure EditorState, no view, no DOM.
 */

import { describe, expect, test } from 'bun:test';
import { MarkdownManager, sharedExtensions } from '@inkeep/open-knowledge-core';
import { getSchema } from '@tiptap/core';
import { EditorState } from '@tiptap/pm/state';
import {
  applyAcceptRun,
  applyRejectRun,
  type CriticRun,
  collectCriticDelRanges,
  collectCriticRuns,
  findNextRun,
} from './critic-runs';

const md = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);

function stateFrom(source: string): EditorState {
  return EditorState.create({ doc: schema.nodeFromJSON(md.parse(source)) });
}

function serialize(state: EditorState): string {
  // The serializer terminates the file with a newline; byte assertions here
  // are about the inline content, so strip the trailing terminator.
  return md.serialize(state.doc.toJSON()).replace(/\n$/, '');
}

function runsOf(state: EditorState): CriticRun[] {
  return collectCriticRuns(state.doc);
}

function applyRun(state: EditorState, run: CriticRun, action: 'accept' | 'reject'): EditorState {
  const tr = state.tr;
  if (action === 'accept') applyAcceptRun(tr, run);
  else applyRejectRun(tr, run);
  return state.apply(tr);
}

describe('collectCriticRuns — run shapes', () => {
  test('standalone add / del / highlight / comment are one run each', () => {
    for (const source of [
      'keep {++new++} tail',
      'keep {--old--} tail',
      'keep {==range==} tail',
      'keep {>>note<<} tail',
    ]) {
      const runs = runsOf(stateFrom(source));
      expect(runs).toHaveLength(1);
      expect(runs[0]?.segments).toHaveLength(1);
    }
  });

  test('a substitution is ONE run with del(sub) + add(sub) segments', () => {
    const runs = runsOf(stateFrom('a {~~old~>new~~} b'));
    expect(runs).toHaveLength(1);
    expect(runs[0]?.segments.map((s) => `${s.kind}:${s.sub}`)).toEqual(['del:true', 'add:true']);
  });

  test('highlight + adjacent comment is ONE run', () => {
    const runs = runsOf(stateFrom('a {==range==}{>>note<<} b'));
    expect(runs).toHaveLength(1);
    expect(runs[0]?.segments.map((s) => s.kind)).toEqual(['highlight', 'comment']);
  });

  test('constructs separated by plain text are separate runs; formatting inside one tag stays one segment-run span', () => {
    const runs = runsOf(stateFrom('{--a--} mid {++b++}'));
    expect(runs).toHaveLength(2);
    expect(runs[0]?.segments[0]?.kind).toBe('del');
    expect(runs[1]?.segments[0]?.kind).toBe('add');

    // Bold inside the tag splits PM text nodes — still one run, one merged
    // add segment (same kind + sub merge in the scanner).
    const formatted = runsOf(stateFrom('x {++plain **bold** tail++} y'));
    expect(formatted).toHaveLength(1);
    expect(formatted[0]?.segments.map((s) => s.kind)).toEqual(['add']);
  });

  test('runs never span block boundaries', () => {
    const runs = runsOf(stateFrom('{++a++}\n\n{++b++}'));
    expect(runs).toHaveLength(2);
  });

  test('collectCriticDelRanges surfaces only del-marked text', () => {
    const state = stateFrom('a {~~old~>new~~} b {>>note<<} c');
    const ranges = collectCriticDelRanges(runsOf(state));
    expect(ranges).toHaveLength(1);
    const doc = state.doc;
    expect(doc.textBetween(ranges[0]?.from ?? 0, ranges[0]?.to ?? 0)).toBe('old');
  });
});

describe('accept transforms — construct shapes', () => {
  test('add: ✓ removes the mark and keeps the text', () => {
    const state = stateFrom('keep {++new++} tail');
    const next = applyRun(state, runsOf(state)[0] as CriticRun, 'accept');
    expect(serialize(next)).toBe('keep new tail');
    expect(runsOf(next)).toHaveLength(0);
  });

  test('del: ✓ deletes the marked text', () => {
    const state = stateFrom('keep {--old--} tail');
    const next = applyRun(state, runsOf(state)[0] as CriticRun, 'accept');
    expect(serialize(next)).toBe('keep  tail');
    expect(runsOf(next)).toHaveLength(0);
  });

  test('sub: ✓ deletes the old half and unmarks the new half', () => {
    const state = stateFrom('a {~~old~>new~~} b');
    const next = applyRun(state, runsOf(state)[0] as CriticRun, 'accept');
    expect(serialize(next)).toBe('a new b');
    expect(runsOf(next)).toHaveLength(0);
  });

  test('highlight+comment: ✓ unmarks the range and deletes the comment atom', () => {
    const state = stateFrom('a {==range==}{>>note<<} b');
    const next = applyRun(state, runsOf(state)[0] as CriticRun, 'accept');
    expect(serialize(next)).toBe('a range b');
    expect(runsOf(next)).toHaveLength(0);
  });

  test('standalone comment: ✓ deletes the atom', () => {
    const state = stateFrom('before {>>note<<} after');
    const next = applyRun(state, runsOf(state)[0] as CriticRun, 'accept');
    expect(serialize(next)).toBe('before  after');
    expect(runsOf(next)).toHaveLength(0);
  });
});

describe('reject transforms — mirror image', () => {
  test('add: ✗ deletes the added text', () => {
    const state = stateFrom('keep {++new++} tail');
    const next = applyRun(state, runsOf(state)[0] as CriticRun, 'reject');
    expect(serialize(next)).toBe('keep  tail');
    expect(runsOf(next)).toHaveLength(0);
  });

  test('del: ✗ removes the mark and keeps the text', () => {
    const state = stateFrom('keep {--old--} tail');
    const next = applyRun(state, runsOf(state)[0] as CriticRun, 'reject');
    expect(serialize(next)).toBe('keep old tail');
    expect(runsOf(next)).toHaveLength(0);
  });

  test('sub: ✗ keeps the old half and drops the new half', () => {
    const state = stateFrom('a {~~old~>new~~} b');
    const next = applyRun(state, runsOf(state)[0] as CriticRun, 'reject');
    expect(serialize(next)).toBe('a old b');
    expect(runsOf(next)).toHaveLength(0);
  });

  test('highlight+comment: ✗ also unmarks and deletes the atom', () => {
    const state = stateFrom('a {==range==}{>>note<<} b');
    const next = applyRun(state, runsOf(state)[0] as CriticRun, 'reject');
    expect(serialize(next)).toBe('a range b');
    expect(runsOf(next)).toHaveLength(0);
  });

  test('standalone comment: ✗ deletes the atom', () => {
    const state = stateFrom('before {>>note<<} after');
    const next = applyRun(state, runsOf(state)[0] as CriticRun, 'reject');
    expect(serialize(next)).toBe('before  after');
  });
});

describe('findNextRun — badge jump cycling', () => {
  test('picks the next run after pos and cycles past the last one', () => {
    const state = stateFrom('{--a--} mid {++b++}');
    const runs = runsOf(state);
    expect(runs).toHaveLength(2);
    const [first, second] = runs as [CriticRun, CriticRun];
    expect(findNextRun(runs, 0)).toBe(first);
    expect(findNextRun(runs, first.from)).toBe(second);
    expect(findNextRun(runs, second.from)).toBe(first); // cycle
    expect(findNextRun([], 0)).toBeNull();
  });
});
