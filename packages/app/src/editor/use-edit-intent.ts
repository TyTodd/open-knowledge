/**
 * useEditIntentState — persists the user's edit intent (`editing` /
 * `suggesting`) to localStorage as a user-global preference.
 *
 * Mirrors `use-editor-mode.ts`: the state is read exactly once in the
 * `useState` initializer and every setter call writes back so the last toggle
 * wins at the next load. Open tabs/windows do NOT sync live — each is its own
 * session for its lifetime.
 *
 * This is a SEPARATE axis from the Rendered / Source / Clean *view* mode in
 * `use-editor-mode.ts`. The view mode chooses how the document is rendered;
 * the edit intent chooses whether a human's WYSIWYG edits apply DIRECTLY
 * (`editing`) or are captured as CriticMarkup suggestions (`suggesting`).
 *
 * No FOUC preload (unlike editor mode) — the intent has no first-paint visual
 * consequence, so `editing` on cold boot until the initializer reads storage
 * is invisible.
 */
import { useState } from 'react';

const STORAGE_KEY = 'ok-edit-intent-v1';

// Single source for the persistable intent set — `EditIntentValue` and the
// type guard both derive from this so adding a value updates both atomically.
// Values persisted by older builds that are no longer (or not yet) in this set
// fall through `isEditIntentValue` and land on the default `editing`.
export const EDIT_INTENT_VALUES = ['editing', 'suggesting'] as const;

export type EditIntentValue = (typeof EDIT_INTENT_VALUES)[number];

const DEFAULT_INTENT: EditIntentValue = 'editing';

/** Type guard — exported for unit testing. */
export function isEditIntentValue(raw: unknown): raw is EditIntentValue {
  return (EDIT_INTENT_VALUES as readonly unknown[]).includes(raw);
}

/**
 * Read the persisted intent. Default on miss, invalid value, or storage throw.
 * Logs a diagnostic warn only on structurally invalid values — storage-throw
 * stays silent because privacy-mode / quota are normal environmental
 * conditions, not bugs.
 */
export function readPersistedIntent(
  storage: Pick<Storage, 'getItem'> = localStorage,
): EditIntentValue {
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (raw === null) return DEFAULT_INTENT;
    if (isEditIntentValue(raw)) return raw;
    console.warn('[edit-intent] invalid persisted value, falling back to default', { raw });
  } catch {
    // Privacy mode / quota / serialization — stay silent; only the invalid-
    // value branch above logs.
  }
  return DEFAULT_INTENT;
}

/**
 * Persist intent to storage. Swallows throws (privacy mode, quota) with a
 * console.warn; returns false on throw.
 */
export function persistIntent(
  next: EditIntentValue,
  storage: Pick<Storage, 'setItem'> = localStorage,
): boolean {
  try {
    storage.setItem(STORAGE_KEY, next);
    return true;
  } catch (err) {
    console.warn('[edit-intent] persist failed', err);
    return false;
  }
}

/**
 * Returns `[intent, setIntent]`. `setIntent` updates React state AND persists
 * to localStorage. No manual `useCallback` — the React Compiler memoizes the
 * setter, so `EditIntentProvider`'s context value stays stable across renders
 * that don't flip the intent (mirrors `use-editor-mode.ts`).
 */
export function useEditIntentState(): readonly [EditIntentValue, (next: EditIntentValue) => void] {
  const [intent, setIntent] = useState<EditIntentValue>(readPersistedIntent);

  function persistAndSet(next: EditIntentValue) {
    setIntent(next);
    persistIntent(next);
  }

  return [intent, persistAndSet] as const;
}
