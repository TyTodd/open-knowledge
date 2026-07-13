/**
 * CriticMarkup — grammar, byte-exact round-trip, PM shape, and literal
 * fallbacks. The acceptance bar: parse→PM→serialize reproduces input bytes
 * for every corpus entry; degenerate forms survive as literal text.
 */

import { describe, expect, test } from 'bun:test';
import type { JSONContent } from '@tiptap/core';
import { getSchema } from '@tiptap/core';
import { sharedExtensions } from '../extensions/shared.ts';
import {
  findCriticOpener,
  matchCriticTag,
  startsWithCriticOpener,
} from './critic-markup-grammar.ts';
import { MarkdownManager } from './index.ts';
import { assertByteStable } from './round-trip-asserts.test-helper.ts';

const md = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);

function roundTrip(source: string): string {
  return md.serialize(md.parse(source));
}

/** Collect `{ type, marks }` descriptors for every inline node in the doc. */
function inlineDescriptors(doc: JSONContent): Array<{ type: string; marks: string[] }> {
  const out: Array<{ type: string; marks: string[] }> = [];
  const walk = (node: JSONContent): void => {
    if (node.type && node.type !== 'doc' && node.type !== 'paragraph') {
      out.push({ type: node.type, marks: (node.marks ?? []).map((m) => m.type ?? '') });
    }
    for (const child of node.content ?? []) walk(child);
  };
  walk(doc);
  return out;
}

function markTypesIn(doc: JSONContent): Set<string> {
  const types = new Set<string>();
  for (const d of inlineDescriptors(doc)) for (const m of d.marks) types.add(m);
  return types;
}

// ── Grammar ─────────────────────────────────────────────────────────

describe('critic-markup grammar', () => {
  test('matches the five constructs', () => {
    expect(matchCriticTag('{++new++}')).toEqual({ kind: 'add', content: 'new' });
    expect(matchCriticTag('{--gone--}')).toEqual({ kind: 'del', content: 'gone' });
    expect(matchCriticTag('{==range==}')).toEqual({ kind: 'highlight', content: 'range' });
    expect(matchCriticTag('{>>note<<}')).toEqual({ kind: 'comment', content: 'note' });
    expect(matchCriticTag('{~~old~>new~~}')).toEqual({
      kind: 'sub',
      oldContent: 'old',
      newContent: 'new',
    });
  });

  test('greedy content — last closer wins; sub splits at the FIRST ~>', () => {
    expect(matchCriticTag('{++a++b++}')).toEqual({ kind: 'add', content: 'a++b' });
    expect(matchCriticTag('{~~a~>b~>c~~}')).toEqual({
      kind: 'sub',
      oldContent: 'a',
      newContent: 'b~>c',
    });
    expect(matchCriticTag('{+++++}')).toEqual({ kind: 'add', content: '+' });
  });

  test('rejects degenerate forms', () => {
    expect(matchCriticTag('{++++}')).toBeNull(); // empty
    expect(matchCriticTag('{----}')).toBeNull();
    expect(matchCriticTag('{====}')).toBeNull();
    expect(matchCriticTag('{>><<}')).toBeNull();
    expect(matchCriticTag('{~~~>new~~}')).toBeNull(); // empty old side
    expect(matchCriticTag('{~~old~>~~}')).toBeNull(); // empty new side
    expect(matchCriticTag('{~~old~~}')).toBeNull(); // no arrow
    expect(matchCriticTag('{++unclosed')).toBeNull();
    expect(matchCriticTag('{++mismatch--}')).toBeNull();
    expect(matchCriticTag('{ not critic }')).toBeNull();
  });

  test('opener scanning', () => {
    expect(startsWithCriticOpener('{++x')).toBe(true);
    expect(startsWithCriticOpener('{+x')).toBe(false);
    expect(findCriticOpener('a {b} c {++d++}')).toBe(8);
    expect(findCriticOpener('no tags here')).toBe(-1);
    expect(findCriticOpener('{==a==} {>>b<<}', 1)).toBe(8);
  });
});

// ── Byte-exact round-trip corpus ────────────────────────────────────

const ROUND_TRIP_CORPUS: ReadonlyArray<[label: string, source: string]> = [
  // each construct alone
  ['addition', 'Hello {++added++} world\n'],
  ['deletion', 'Hello {--removed--} world\n'],
  ['substitution', 'Hello {~~old~>new~~} world\n'],
  ['comment', 'Hello {>>a note<<} world\n'],
  ['highlight', 'Hello {==highlighted==} world\n'],
  // combined
  ['all five in one paragraph', 'a {++1++} b {--2--} c {~~3~>4~~} d {==5==} e {>>6<<} f\n'],
  ['highlight followed by comment', '{==x==}{>>note<<}\n'],
  ['comment then highlight', '{>>lead note<<}{==x==}\n'],
  ['multiple per paragraph', 'multi {++one++} and {++two++} apart {--three--} end\n'],
  // formatted content inside tags
  ['bold inside addition', 'Edge {++**bold** text++} formatted\n'],
  ['italic + strike inside deletion', 'x {--*em* and ~~st~~ done--} y\n'],
  ['inline code inside addition', 'x {++`code` span++} y\n'],
  ['link inside addition', 'x {++see [docs](https://example.com) now++} y\n'],
  ['wiki link inside addition', 'x {++see [[Page]] now++} y\n'],
  ['highlight content formatted', '{==**hot** _area_==}\n'],
  ['sub with formatting on both sides', '{~~**old** text~>*new* text~~}\n'],
  ['tiptap-highlight inside addition', 'x {++==marked== word++} y\n'],
  // whitespace-bearing content
  ['space-padded addition', '{++ spaced ++}\n'],
  ['whitespace-only addition', 'a {++ ++}b\n'],
  ['sub with spaces', 'x {~~ old ~> new ~~} y\n'],
  // positions
  ['tag at block start', '{++lead++} rest of line\n'],
  ['tag at block end', 'rest of line {--tail--}\n'],
  ['tag flush against words', 'word{++x++}tail\n'],
  ['whole paragraph is one addition', '{++an entire suggested paragraph++}\n'],
  ['whole paragraph is one deletion', '{--an entire removed paragraph--}\n'],
  ['whole-paragraph flow substitution', '{~~before~>after~~}\n'],
  ['standalone comment paragraph', '{>>document-level note<<}\n'],
  ['flow tag between paragraphs', 'before\n\n{++inserted para++}\n\nafter\n'],
  // block containers
  ['inside heading', '# Head {--gone--} line\n'],
  ['inside blockquote', '> quoted {++x++}\n'],
  ['inside list item', '- item {~~a~>b~~}\n'],
  ['inside table cell', '| a | {++b++} |\n| - | - |\n| 1 | {--2--} |\n'],
  // unicode
  ['unicode content', '{++добавлено ✨++} und {--gelöscht 🗑️--}\n'],
  ['CJK substitution', '{~~旧い~>新しい~~}\n'],
  // sub-adjacent combinations (different types never merge)
  ['sub then addition', '{~~a~>b~~}{++c++}\n'],
  ['deletion then addition (manual sub)', '{--old--}{++new++}\n'],
  ['two substitutions back to back', '{~~a~>b~~}{~~c~>d~~}\n'],
  // multi-line inline content (soft break inside one paragraph)
  ['multi-line addition', '{++line1\nline2++}\n'],
  // content with markdown-hostile bytes that need no tag escaping
  ['plus signs in content', 'x {++a + b++} y\n'],
  ['comment with markdown bytes kept verbatim', '{>>**not** rendered, just `bytes`<<}\n'],
  ['comment with braces', '{>>note about {braces}<<}\n'],
];

describe('critic-markup round-trip (byte-exact)', () => {
  for (const [label, source] of ROUND_TRIP_CORPUS) {
    test(label, () => {
      assertByteStable(roundTrip, source);
    });
  }
});

// ── Literal fallbacks (degenerate forms round-trip unchanged) ───────

const LITERAL_FALLBACK_CORPUS: ReadonlyArray<[label: string, source: string]> = [
  ['empty addition', '{++++}\n'],
  ['empty addition inline', 'x {++++} y\n'],
  ['empty deletion', 'x {----} y\n'],
  ['empty highlight', 'x {====} y\n'],
  ['empty comment', 'x {>><<} y\n'],
  ['empty-old substitution', 'x {~~~>new~~} y\n'],
  ['empty-new substitution', 'x {~~old~>~~} y\n'],
  ['arrowless tilde tag', 'x {~~old~~} y\n'],
  ['unclosed tag', '{++oops\n'],
  ['unclosed tag mid-paragraph', 'well {++oops here\n'],
  ['tag spanning a block boundary', '{++oops\n\nnext para++}\n'],
  ['unclosed deletion opener', 'a {--dangling\n'],
  ['unclosed highlight opener then more prose', 'x {==dangling and *em* text\n'],
  ['adjacent same-type additions (second demotes)', '{++a++}{++b++}\n'],
  ['adjacent same-type deletions (second demotes)', '{--a--}{--b--}\n'],
  ['nested critic tags fall back whole', 'x {++outer {--inner--} tail++} y\n'],
  ['mismatched closer', 'x {++wrong--} y\n'],
  // opaque regions — tags stay literal bytes
  ['inline code', 'code `{++nope++}` fence\n'],
  ['fenced code', '```\n{++in fence++}\n{--also literal--}\n```\n'],
  ['math', '$$e = mc^2 {++x++}$$\n'],
];

describe('critic-markup literal fallbacks (bytes unchanged)', () => {
  for (const [label, source] of LITERAL_FALLBACK_CORPUS) {
    test(label, () => {
      assertByteStable(roundTrip, source);
    });
  }

  test('degenerate inline tag does NOT create critic marks', () => {
    const doc = md.parse('x {++++} y\n');
    const types = markTypesIn(doc);
    expect(types.has('criticAdd')).toBe(false);
    expect(types.has('sourceLiteral')).toBe(true);
  });

  test('tag inside inline code stays inside the code mark', () => {
    const doc = md.parse('code `{++nope++}` fence\n');
    expect(markTypesIn(doc).has('criticAdd')).toBe(false);
    expect(markTypesIn(doc).has('code')).toBe(true);
  });

  test('adjacent same-type tags: first is a mark, second is literal', () => {
    const doc = md.parse('{++a++}{++b++}\n');
    const descriptors = inlineDescriptors(doc);
    expect(descriptors[0]?.marks).toContain('criticAdd');
    expect(descriptors[1]?.marks).toContain('sourceLiteral');
    expect(descriptors[1]?.marks).not.toContain('criticAdd');
  });
});

// ── PM schema shape ─────────────────────────────────────────────────

describe('critic-markup PM representation', () => {
  test('constructs map to the expected marks/node', () => {
    const doc = md.parse('a {++1++} {--2--} {==3==} {>>4<<}\n');
    const types = markTypesIn(doc);
    expect(types.has('criticAdd')).toBe(true);
    expect(types.has('criticDel')).toBe(true);
    expect(types.has('criticHighlight')).toBe(true);
    const nodes = inlineDescriptors(doc).map((d) => d.type);
    expect(nodes).toContain('criticComment');
  });

  test('criticComment is an inline atom with the text in an attr', () => {
    const doc = md.parse('x {>>the note **kept raw**<<} y\n');
    const comment = (doc.content?.[0]?.content ?? []).find((n) => n.type === 'criticComment');
    expect(comment).toBeDefined();
    expect(comment?.attrs?.text).toBe('the note **kept raw**');
    expect(comment?.content).toBeUndefined();
    expect(schema.nodes.criticComment.spec.atom).toBe(true);
    expect(schema.nodes.criticComment.spec.inline).toBe(true);
  });

  test('inclusivity: add extends, del/highlight do not', () => {
    expect(schema.marks.criticAdd.spec.inclusive).toBe(true);
    expect(schema.marks.criticDel.spec.inclusive).toBe(false);
    expect(schema.marks.criticHighlight.spec.inclusive).toBe(false);
  });

  test('critic marks rank before code/strong (serialize as outermost construct)', () => {
    const names = Object.keys(schema.marks);
    expect(names.indexOf('criticAdd')).toBeLessThan(names.indexOf('code'));
    expect(names.indexOf('criticAdd')).toBeLessThan(names.indexOf('strong'));
    expect(names.indexOf('criticDel')).toBeLessThan(names.indexOf('code'));
    expect(names.indexOf('criticHighlight')).toBeLessThan(names.indexOf('code'));
  });

  test('substitution parses into a del+add pair with sub:true on both', () => {
    const doc = md.parse('x {~~old~>new~~} y\n');
    const children = doc.content?.[0]?.content ?? [];
    const del = children.find((n) => n.marks?.some((m) => m.type === 'criticDel'));
    const add = children.find((n) => n.marks?.some((m) => m.type === 'criticAdd'));
    expect(del?.text).toBe('old');
    expect(add?.text).toBe('new');
    expect(del?.marks?.find((m) => m.type === 'criticDel')?.attrs?.sub).toBe(true);
    expect(add?.marks?.find((m) => m.type === 'criticAdd')?.attrs?.sub).toBe(true);
  });

  test('plain add/del carry sub:false', () => {
    const doc = md.parse('{++a++} {--b--}\n');
    const children = doc.content?.[0]?.content ?? [];
    const add = children.find((n) => n.marks?.some((m) => m.type === 'criticAdd'));
    const del = children.find((n) => n.marks?.some((m) => m.type === 'criticDel'));
    expect(add?.marks?.[0]?.attrs?.sub).toBe(false);
    expect(del?.marks?.[0]?.attrs?.sub).toBe(false);
  });

  test('formatted content nests under the critic mark', () => {
    const doc = md.parse('{++**bold** and `code`++}\n');
    const children = doc.content?.[0]?.content ?? [];
    const bold = children.find((n) => n.marks?.some((m) => m.type === 'strong'));
    expect(bold?.marks?.map((m) => m.type)).toEqual(['criticAdd', 'strong']);
    const code = children.find((n) => n.marks?.some((m) => m.type === 'code'));
    expect(code?.marks?.map((m) => m.type)).toEqual(['criticAdd', 'code']);
  });

  test('whole-block flow tag becomes a paragraph with the mark (not a JSX expression)', () => {
    const doc = md.parse('{++whole paragraph++}\n');
    expect(doc.content?.[0]?.type).toBe('paragraph');
    expect(markTypesIn(doc).has('criticAdd')).toBe(true);
  });
});

// ── Substitution behavior under user edits ──────────────────────────

describe('substitution serialization from edited PM state', () => {
  const paragraphDoc = (content: JSONContent[]): JSONContent => ({
    type: 'doc',
    content: [{ type: 'paragraph', content }],
  });

  test('intact pair with edited sides still serializes as a substitution', () => {
    const doc = paragraphDoc([
      { type: 'text', marks: [{ type: 'criticDel', attrs: { sub: true } }], text: 'old edited' },
      { type: 'text', marks: [{ type: 'criticAdd', attrs: { sub: true } }], text: 'new edited' },
    ]);
    expect(md.serialize(doc)).toBe('{~~old edited~>new edited~~}\n');
  });

  test('orphaned del side (add fully deleted) serializes as a plain deletion', () => {
    const doc = paragraphDoc([
      { type: 'text', text: 'x ' },
      { type: 'text', marks: [{ type: 'criticDel', attrs: { sub: true } }], text: 'old' },
      { type: 'text', text: ' y' },
    ]);
    expect(md.serialize(doc)).toBe('x {--old--} y\n');
  });

  test('orphaned add side (del fully deleted) serializes as a plain addition', () => {
    const doc = paragraphDoc([
      { type: 'text', marks: [{ type: 'criticAdd', attrs: { sub: true } }], text: 'new' },
    ]);
    expect(md.serialize(doc)).toBe('{++new++}\n');
  });

  test('pair separated by typed text degrades into the two plain tags', () => {
    const doc = paragraphDoc([
      { type: 'text', marks: [{ type: 'criticDel', attrs: { sub: true } }], text: 'old' },
      { type: 'text', text: ' typed ' },
      { type: 'text', marks: [{ type: 'criticAdd', attrs: { sub: true } }], text: 'new' },
    ]);
    expect(md.serialize(doc)).toBe('{--old--} typed {++new++}\n');
  });

  test('edited substitution re-parses to the identical PM shape (stable bytes)', () => {
    const out = md.serialize(
      paragraphDoc([
        { type: 'text', marks: [{ type: 'criticDel', attrs: { sub: true } }], text: 'a' },
        { type: 'text', marks: [{ type: 'criticAdd', attrs: { sub: true } }], text: 'b' },
      ]),
    );
    expect(out).toBe('{~~a~>b~~}\n');
    expect(roundTrip(out)).toBe(out);
  });
});

// ── Editor-typed critic marks (no source origin) ────────────────────

describe('critic marks minted in the editor serialize to well-formed tags', () => {
  test('plain marks typed over prose', () => {
    const doc: JSONContent = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'keep ' },
            { type: 'text', marks: [{ type: 'criticAdd', attrs: { sub: false } }], text: 'ins' },
            { type: 'text', text: ' and ' },
            { type: 'text', marks: [{ type: 'criticDel', attrs: { sub: false } }], text: 'del' },
          ],
        },
      ],
    };
    const out = md.serialize(doc);
    expect(out).toBe('keep {++ins++} and {--del--}\n');
    assertByteStable(roundTrip, out);
  });

  test('criticComment node inserted by the editor', () => {
    const doc: JSONContent = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'anchor' },
            { type: 'criticComment', attrs: { text: 'looks wrong' } },
          ],
        },
      ],
    };
    const out = md.serialize(doc);
    expect(out).toBe('anchor{>>looks wrong<<}\n');
    assertByteStable(roundTrip, out);
  });
});
