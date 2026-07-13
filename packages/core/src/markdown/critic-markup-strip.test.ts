/**
 * stripCriticMarkup — reject-all ('original') and accept-all ('edited')
 * projections across the CriticMarkup corpus, including opaque-region
 * immunity (inline code, fences, frontmatter, math) and whole-block removal.
 */

import { describe, expect, test } from 'bun:test';
import { stripCriticMarkup } from './critic-markup-strip.ts';

describe('stripCriticMarkup — single constructs', () => {
  test('addition: dropped in original, kept in edited', () => {
    const src = 'Hello {++brave new++} world\n';
    expect(stripCriticMarkup(src, 'original')).toBe('Hello  world\n');
    expect(stripCriticMarkup(src, 'edited')).toBe('Hello brave new world\n');
  });

  test('author-spaced addition reads naturally after strip', () => {
    const src = 'Hello {++new ++}world\n';
    expect(stripCriticMarkup(src, 'original')).toBe('Hello world\n');
    expect(stripCriticMarkup(src, 'edited')).toBe('Hello new world\n');
  });

  test('deletion: kept in original, dropped in edited', () => {
    const src = 'Hello {--old crusty--} world\n';
    expect(stripCriticMarkup(src, 'original')).toBe('Hello old crusty world\n');
    expect(stripCriticMarkup(src, 'edited')).toBe('Hello  world\n');
  });

  test('substitution: old in original, new in edited', () => {
    const src = 'Use {~~tabs~>spaces~~} everywhere\n';
    expect(stripCriticMarkup(src, 'original')).toBe('Use tabs everywhere\n');
    expect(stripCriticMarkup(src, 'edited')).toBe('Use spaces everywhere\n');
  });

  test('comment: dropped in both modes', () => {
    const src = 'Claim{>>citation needed<<} stands\n';
    expect(stripCriticMarkup(src, 'original')).toBe('Claim stands\n');
    expect(stripCriticMarkup(src, 'edited')).toBe('Claim stands\n');
  });

  test('highlight: content kept, tags dropped, both modes', () => {
    const src = 'A {==key point==} here\n';
    expect(stripCriticMarkup(src, 'original')).toBe('A key point here\n');
    expect(stripCriticMarkup(src, 'edited')).toBe('A key point here\n');
  });

  test('highlight + trailing comment pair', () => {
    const src = 'A {==key point==}{>>expand this<<} here\n';
    expect(stripCriticMarkup(src, 'original')).toBe('A key point here\n');
    expect(stripCriticMarkup(src, 'edited')).toBe('A key point here\n');
  });
});

describe('stripCriticMarkup — combined and formatted', () => {
  const doc = 'Intro {++new++} mid {--old--} tail {~~a~>b~~} {==hl==}{>>note<<} end\n';

  test('original (reject-all)', () => {
    expect(stripCriticMarkup(doc, 'original')).toBe('Intro  mid old tail a hl end\n');
  });

  test('edited (accept-all)', () => {
    expect(stripCriticMarkup(doc, 'edited')).toBe('Intro new mid  tail b hl end\n');
  });

  test('formatted tag content keeps its raw markdown bytes', () => {
    const src = 'x {++**bold** and `code`++} y\n';
    expect(stripCriticMarkup(src, 'edited')).toBe('x **bold** and `code` y\n');
    expect(stripCriticMarkup(src, 'original')).toBe('x  y\n');
  });

  test('escapes inside tag content survive verbatim', () => {
    const src = 'x {++a \\* literal++} y\n';
    expect(stripCriticMarkup(src, 'edited')).toBe('x a \\* literal y\n');
  });

  test('unicode content', () => {
    const src = '{~~旧い~>新しい~~} und {++добавлено ✨++}\n';
    expect(stripCriticMarkup(src, 'original')).toBe('旧い und \n');
    expect(stripCriticMarkup(src, 'edited')).toBe('新しい und добавлено ✨\n');
  });

  test('tags inside heading / blockquote / list / table', () => {
    const src = '# H {--x--}\n\n> q {++y++}\n\n- item {~~a~>b~~}\n\n| {++c++} |\n| - |\n';
    expect(stripCriticMarkup(src, 'original')).toBe('# H x\n\n> q \n\n- item a\n\n|  |\n| - |\n');
    expect(stripCriticMarkup(src, 'edited')).toBe('# H \n\n> q y\n\n- item b\n\n| c |\n| - |\n');
  });
});

describe('stripCriticMarkup — whole-block tags', () => {
  test('rejected added paragraph removes its line and separator', () => {
    const src = 'before\n\n{++inserted para++}\n\nafter\n';
    expect(stripCriticMarkup(src, 'original')).toBe('before\n\nafter\n');
    expect(stripCriticMarkup(src, 'edited')).toBe('before\n\ninserted para\n\nafter\n');
  });

  test('accepted deleted paragraph removes its line and separator', () => {
    const src = 'before\n\n{--doomed para--}\n\nafter\n';
    expect(stripCriticMarkup(src, 'edited')).toBe('before\n\nafter\n');
    expect(stripCriticMarkup(src, 'original')).toBe('before\n\ndoomed para\n\nafter\n');
  });

  test('standalone comment paragraph disappears in both modes', () => {
    const src = 'before\n\n{>>editor note<<}\n\nafter\n';
    expect(stripCriticMarkup(src, 'original')).toBe('before\n\nafter\n');
    expect(stripCriticMarkup(src, 'edited')).toBe('before\n\nafter\n');
  });

  test('removed block at end of document', () => {
    const src = 'before\n\n{++tail para++}\n';
    expect(stripCriticMarkup(src, 'original')).toBe('before\n');
  });

  test('removed block at start of document', () => {
    const src = '{++head para++}\n\nafter\n';
    expect(stripCriticMarkup(src, 'original')).toBe('after\n');
  });

  test('whole-block substitution', () => {
    const src = 'a\n\n{~~old paragraph~>new paragraph~~}\n\nb\n';
    expect(stripCriticMarkup(src, 'original')).toBe('a\n\nold paragraph\n\nb\n');
    expect(stripCriticMarkup(src, 'edited')).toBe('a\n\nnew paragraph\n\nb\n');
  });
});

describe('stripCriticMarkup — opaque regions stay untouched', () => {
  test('inline code', () => {
    const src = 'run `{++not a tag++}` now {++real++}\n';
    expect(stripCriticMarkup(src, 'original')).toBe('run `{++not a tag++}` now \n');
    expect(stripCriticMarkup(src, 'edited')).toBe('run `{++not a tag++}` now real\n');
  });

  test('fenced code block', () => {
    const src = '```\n{++in fence++}\n{--also literal--}\n```\n\n{++outside++}\n';
    expect(stripCriticMarkup(src, 'original')).toBe(
      '```\n{++in fence++}\n{--also literal--}\n```\n',
    );
    expect(stripCriticMarkup(src, 'edited')).toBe(
      '```\n{++in fence++}\n{--also literal--}\n```\n\noutside\n',
    );
  });

  test('frontmatter', () => {
    const src = '---\ntitle: "{++x++}"\n---\n\nbody {++real++}\n';
    expect(stripCriticMarkup(src, 'original')).toBe('---\ntitle: "{++x++}"\n---\n\nbody \n');
    expect(stripCriticMarkup(src, 'edited')).toBe('---\ntitle: "{++x++}"\n---\n\nbody real\n');
  });

  test('math', () => {
    const src = '$$e = mc^2 {++x++}$$\n';
    expect(stripCriticMarkup(src, 'original')).toBe(src);
    expect(stripCriticMarkup(src, 'edited')).toBe(src);
  });
});

describe('stripCriticMarkup — degenerate forms stay literal', () => {
  const degenerates = [
    '{++++}\n',
    'x {~~~>new~~} y\n',
    'x {~~old~>~~} y\n',
    '{++oops\n',
    '{++oops\n\nnext para++}\n',
    'x {++outer {--inner--} tail++} y\n',
  ];
  for (const src of degenerates) {
    test(JSON.stringify(src.trim().slice(0, 30)), () => {
      expect(stripCriticMarkup(src, 'original')).toBe(src);
      expect(stripCriticMarkup(src, 'edited')).toBe(src);
    });
  }

  test('adjacent same-type tags: promoted first strips, literal second stays', () => {
    const src = '{++a++}{++b++}\n';
    expect(stripCriticMarkup(src, 'original')).toBe('{++b++}\n');
    expect(stripCriticMarkup(src, 'edited')).toBe('a{++b++}\n');
  });
});

describe('stripCriticMarkup — byte preservation and edge cases', () => {
  test('documents without tags return the same reference-equal bytes', () => {
    const src = 'plain paragraph with { braces } and **bold**\n';
    expect(stripCriticMarkup(src, 'original')).toBe(src);
    expect(stripCriticMarkup(src, 'edited')).toBe(src);
  });

  test('empty source', () => {
    expect(stripCriticMarkup('', 'original')).toBe('');
  });

  test('surrounding bytes preserved exactly (no re-serialization drift)', () => {
    const src = 'weird   spacing\t{++x++}  and   trailing   \nnext {--y--} line\n';
    expect(stripCriticMarkup(src, 'edited')).toBe(
      'weird   spacing\tx  and   trailing   \nnext  line\n',
    );
  });

  test('multi-line inline tag content', () => {
    const src = 'a {++one\ntwo++} b\n';
    expect(stripCriticMarkup(src, 'edited')).toBe('a one\ntwo b\n');
    expect(stripCriticMarkup(src, 'original')).toBe('a  b\n');
  });

  test('idempotent on its own output', () => {
    const src = 'Intro {++new++} mid {--old--} {~~a~>b~~}\n';
    for (const mode of ['original', 'edited'] as const) {
      const once = stripCriticMarkup(src, mode);
      expect(stripCriticMarkup(once, mode)).toBe(once);
    }
  });
});
