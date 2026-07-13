/**
 * clean-source — the `source-clean` mode's derivation layer:
 * `computeCleanSource` (reject-all projection over FULL file bytes) and
 * `observeCleanSource` (debounced Y.Text observer). UI-free; the CodeMirror
 * surface (CleanSourceView) is a thin consumer of these two.
 */

import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { computeCleanSource, observeCleanSource } from './clean-source';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function ytextWith(source: string): Y.Text {
  const ydoc = new Y.Doc();
  const ytext = ydoc.getText('source');
  ytext.insert(0, source);
  return ytext;
}

describe('computeCleanSource — reject-all projection', () => {
  test('deletion keeps content, addition drops, sub keeps old, comment drops, highlight keeps content', () => {
    expect(computeCleanSource('a {--x--} b')).toBe('a x b');
    expect(computeCleanSource('a {++x++} b')).toBe('a  b');
    expect(computeCleanSource('a {~~old~>new~~} b')).toBe('a old b');
    expect(computeCleanSource('a {>>note<<} b')).toBe('a  b');
    expect(computeCleanSource('a {==range==} b')).toBe('a range b');
  });

  test('takes FULL file bytes — frontmatter is opaque and preserved verbatim', () => {
    const source = '---\ntitle: "{++not a tag++}"\n---\n\nbody {++new++} text\n';
    expect(computeCleanSource(source)).toBe('---\ntitle: "{++not a tag++}"\n---\n\nbody  text\n');
  });

  test('tag-free source passes through unchanged', () => {
    const source = '# Title\n\nplain body\n';
    expect(computeCleanSource(source)).toBe(source);
  });
});

describe('observeCleanSource — debounced Y.Text observer', () => {
  test('recomputes the stripped projection after a change (single debounce window)', async () => {
    const ytext = ytextWith('a {--x--} b');
    const seen: string[] = [];
    const dispose = observeCleanSource(ytext, (clean) => seen.push(clean), 20);
    expect(seen).toHaveLength(0); // no initial fire — callers seed synchronously

    ytext.insert(ytext.length, ' {++y++}');
    expect(seen).toHaveLength(0); // debounced, not synchronous
    await sleep(60);
    expect(seen).toEqual(['a x b ']);
    dispose();
  });

  test('rapid bursts collapse into ONE recompute', async () => {
    const ytext = ytextWith('start');
    const seen: string[] = [];
    const dispose = observeCleanSource(ytext, (clean) => seen.push(clean), 25);

    ytext.insert(ytext.length, ' {--a--}');
    await sleep(5);
    ytext.insert(ytext.length, ' {--b--}');
    await sleep(5);
    ytext.insert(ytext.length, ' tail');
    await sleep(80);

    expect(seen).toEqual(['start a b tail']);
    dispose();
  });

  test('dispose detaches the observer and cancels a pending recompute', async () => {
    const ytext = ytextWith('start');
    const seen: string[] = [];
    const dispose = observeCleanSource(ytext, (clean) => seen.push(clean), 20);

    ytext.insert(ytext.length, ' {++x++}');
    dispose(); // pending debounce must be cancelled
    await sleep(60);
    ytext.insert(ytext.length, ' more');
    await sleep(60);
    expect(seen).toHaveLength(0);
  });
});
