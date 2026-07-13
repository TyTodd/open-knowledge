/**
 * Clean-source derivation for the `source-clean` editor mode: the doc's FULL
 * file bytes (Y.Text 'source', frontmatter included) projected through
 * `stripCriticMarkup(source, 'original')` — i.e. "what the file reads like
 * if every pending CriticMarkup change is rejected". Pure + debounced
 * observer wiring, kept UI-free so it unit-tests without CodeMirror.
 */

import { stripCriticMarkup } from '@inkeep/open-knowledge-core';

export const CLEAN_SOURCE_DEBOUNCE_MS = 150;

/** Reject-all projection of the full file bytes. Pure. */
export function computeCleanSource(source: string): string {
  return stripCriticMarkup(source, 'original');
}

/** The Y.Text surface this module needs — structural so tests stay light. */
interface ObservableText {
  toString(): string;
  observe(handler: () => void): void;
  unobserve(handler: () => void): void;
}

/**
 * Observe `ytext` and invoke `onChange` with the recomputed clean projection,
 * debounced by `debounceMs` (rapid CRDT bursts — remote typing, agent writes
 * — collapse into one strip run; the strip parses the whole doc through the
 * mdast pipeline, so per-keystroke recompute would be wasteful). Returns a
 * disposer that detaches the observer and cancels any pending recompute.
 *
 * Does NOT fire for the initial value — callers seed their surface from
 * `computeCleanSource(ytext.toString())` synchronously at mount.
 */
export function observeCleanSource(
  ytext: ObservableText,
  onChange: (clean: string) => void,
  debounceMs: number = CLEAN_SOURCE_DEBOUNCE_MS,
): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const handler = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      onChange(computeCleanSource(ytext.toString()));
    }, debounceMs);
  };
  ytext.observe(handler);
  return () => {
    ytext.unobserve(handler);
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
}
