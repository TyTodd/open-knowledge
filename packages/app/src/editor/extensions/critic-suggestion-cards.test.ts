/**
 * critic-suggestion-cards — one card per add/del run, classified by shape
 * (insert / delete / replace) with the diff text and folded rationale, plus
 * the doc-click navigation resolver. Headless — pure EditorState over the
 * shared markdown schema (mirrors critic-comment-cards.test.ts).
 */

import { describe, expect, test } from 'bun:test';
import { MarkdownManager, sharedExtensions } from '@inkeep/open-knowledge-core';
import { getSchema } from '@tiptap/core';
import { collectCriticRuns } from './critic-runs';
import {
  collectCriticSuggestionCards,
  findSuggestionPosForNavigation,
} from './critic-suggestion-cards';

const md = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);

function docFrom(source: string) {
  return schema.nodeFromJSON(md.parse(source));
}

function cardsFrom(source: string) {
  return collectCriticSuggestionCards(docFrom(source));
}

describe('collectCriticSuggestionCards — kinds and diff text', () => {
  test('an insertion → one insert card carrying the added text', () => {
    const cards = cardsFrom('keep {++added++} tail');
    expect(cards).toHaveLength(1);
    expect(cards[0]?.kind).toBe('insert');
    expect(cards[0]?.addedText).toBe('added');
    expect(cards[0]?.deletedText).toBe('');
    expect(cards[0]?.rationale).toBeNull();
  });

  test('a deletion → one delete card carrying the deleted text', () => {
    const cards = cardsFrom('keep {--gone--} tail');
    expect(cards).toHaveLength(1);
    expect(cards[0]?.kind).toBe('delete');
    expect(cards[0]?.deletedText).toBe('gone');
    expect(cards[0]?.addedText).toBe('');
  });

  test('a substitution → one replace card carrying both halves', () => {
    const cards = cardsFrom('a {~~old~>new~~} b');
    expect(cards).toHaveLength(1);
    expect(cards[0]?.kind).toBe('replace');
    expect(cards[0]?.deletedText).toBe('old');
    expect(cards[0]?.addedText).toBe('new');
  });

  test('a trailing rationale comment folds into the card', () => {
    const cards = cardsFrom('a {~~old~>new~~}{>>because clearer<<} b');
    expect(cards).toHaveLength(1);
    expect(cards[0]?.kind).toBe('replace');
    expect(cards[0]?.rationale).toBe('because clearer');
  });

  test('comment-only and bare-highlight runs yield NO suggestion card', () => {
    expect(cardsFrom('a {>>note<<} b')).toHaveLength(0);
    expect(cardsFrom('a {==hl==}{>>note<<} b')).toHaveLength(0);
    expect(cardsFrom('a {==bare==} b')).toHaveLength(0);
  });

  test('multiple runs come back in document order with run bounds + stable keys', () => {
    const cards = cardsFrom('{++one++} mid {--two--} end');
    expect(cards.map((c) => c.kind)).toEqual(['insert', 'delete']);
    expect(cards[0]?.runFrom).toBeLessThan(cards[1]?.runFrom as number);
    expect(cards[0]?.runFrom).toBeLessThan(cards[0]?.runTo as number);
    expect(cards[0]?.key).not.toBe(cards[1]?.key as string);
  });
});

describe('findSuggestionPosForNavigation — doc-click → suggestion card target', () => {
  test('any position inside a suggestion run resolves to the run start', () => {
    const doc = docFrom('keep {++added++} tail');
    const run = collectCriticRuns(doc).find((r) =>
      r.segments.some((s) => s.kind === 'add' || s.kind === 'del'),
    );
    if (!run) throw new Error('no suggestion run');
    expect(findSuggestionPosForNavigation(doc, run.from)).toBe(run.from);
    expect(findSuggestionPosForNavigation(doc, run.from + 1)).toBe(run.from);
  });

  test('plain text, bare highlights, and comment-only runs do not navigate', () => {
    const doc = docFrom('plain {==bare==} and {>>note<<} text');
    expect(findSuggestionPosForNavigation(doc, 1)).toBeNull();
    for (const run of collectCriticRuns(doc)) {
      expect(findSuggestionPosForNavigation(doc, run.from)).toBeNull();
    }
  });
});
