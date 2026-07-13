/**
 * useEditIntentState — unit tests for the pure-logic surfaces (guard, storage
 * read/validation/throw-swallow, storage write/throw-swallow). Mirrors
 * use-editor-mode.test.ts; the React state-transition behavior is left to the
 * DOM/E2E tiers. No @testing-library, no happy-dom here.
 */

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import {
  EDIT_INTENT_VALUES,
  type EditIntentValue,
  isEditIntentValue,
  persistIntent,
  readPersistedIntent,
} from './use-edit-intent';

interface FakeStorage {
  getItem: ReturnType<typeof mock>;
  setItem: ReturnType<typeof mock>;
}

function storageWith(value: string | null): FakeStorage {
  return { getItem: mock(() => value), setItem: mock(() => undefined) };
}

describe('isEditIntentValue — type guard', () => {
  test('accepts the two intents, rejects everything else', () => {
    expect(isEditIntentValue('editing')).toBe(true);
    expect(isEditIntentValue('suggesting')).toBe(true);
    expect(isEditIntentValue('EDITING')).toBe(false);
    expect(isEditIntentValue('')).toBe(false);
    expect(isEditIntentValue(null)).toBe(false);
    expect(isEditIntentValue(undefined)).toBe(false);
    expect(isEditIntentValue({})).toBe(false);
  });

  test('every EDIT_INTENT_VALUES entry is accepted (drift guard)', () => {
    for (const value of EDIT_INTENT_VALUES) expect(isEditIntentValue(value)).toBe(true);
    expect([...EDIT_INTENT_VALUES].sort()).toEqual(['editing', 'suggesting']);
  });
});

describe('readPersistedIntent — storage read with validation', () => {
  let warnSpy: ReturnType<typeof spyOn> | undefined;
  beforeEach(() => {
    warnSpy = spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    warnSpy?.mockRestore();
    warnSpy = undefined;
  });

  test("defaults to 'editing' when storage is empty (no warn)", () => {
    const storage = storageWith(null);
    expect(readPersistedIntent(storage)).toBe('editing');
    expect(storage.getItem).toHaveBeenCalledWith('ok-edit-intent-v1');
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("returns 'suggesting' when stored", () => {
    expect(readPersistedIntent(storageWith('suggesting'))).toBe('suggesting');
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("falls back to 'editing' with a warn on an invalid stored value", () => {
    expect(readPersistedIntent(storageWith('garbage'))).toBe('editing');
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy?.mock.calls[0]?.[0]).toBe(
      '[edit-intent] invalid persisted value, falling back to default',
    );
  });

  test("swallows a getItem throw silently, returning 'editing'", () => {
    const storage: FakeStorage = {
      getItem: mock(() => {
        throw new Error('privacy mode');
      }),
      setItem: mock(() => undefined),
    };
    expect(readPersistedIntent(storage)).toBe('editing');
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe('persistIntent — storage write with error swallow', () => {
  let warnSpy: ReturnType<typeof spyOn> | undefined;
  beforeEach(() => {
    warnSpy = spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    warnSpy?.mockRestore();
    warnSpy = undefined;
  });

  test('writes under the versioned key and returns true', () => {
    const storage = storageWith(null);
    expect(persistIntent('suggesting', storage)).toBe(true);
    expect(storage.setItem).toHaveBeenCalledWith('ok-edit-intent-v1', 'suggesting');
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test('returns false and warns when setItem throws, never rethrows', () => {
    const storage: FakeStorage = {
      getItem: mock(() => null),
      setItem: mock(() => {
        throw new Error('quota exceeded');
      }),
    };
    expect(persistIntent('suggesting', storage)).toBe(false);
    expect(warnSpy?.mock.calls[0]?.[0]).toBe('[edit-intent] persist failed');
  });
});

describe('module shape', () => {
  test('EDIT_INTENT_VALUES keeps its tuple-literal shape', () => {
    const values: readonly EditIntentValue[] = EDIT_INTENT_VALUES;
    expect(values).toHaveLength(2);
  });
});
