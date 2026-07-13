/**
 * EditIntentContext — shares the user's edit intent (`editing` /
 * `suggesting`) between the top-bar dropdown (`EditModeDropdown`, rendered in
 * `EditorHeader`) and the deep editor tree (`TiptapEditorChrome`, which plumbs
 * it into the per-editor `suggest-mode-context` WeakMap the `criticCapture`
 * plugin reads).
 *
 * A context — rather than prop-drilling through EditorArea →
 * EditorActivityPool → TiptapEditor — because the header and the editor sit in
 * sibling subtrees under `EditorPane`, and the intent is a single global
 * preference (not per-editor). The provider mounts once in `EditorPane`.
 *
 * The default value (`editing`, no-op setter) makes consumers mounted OUTSIDE
 * a provider degrade gracefully — e.g. a skill editor or a standalone
 * `EditorHeader` in a DOM test — rather than throwing. Suggest capture is a
 * document-editor affordance; those surfaces simply stay in direct-edit mode.
 */
import { createContext, type ReactNode, use } from 'react';
import { type EditIntentValue, useEditIntentState } from './use-edit-intent';

export interface EditIntentContextValue {
  intent: EditIntentValue;
  setIntent: (next: EditIntentValue) => void;
  /** Convenience mirror of `intent === 'suggesting'`. */
  suggesting: boolean;
}

const EditIntentContext = createContext<EditIntentContextValue>({
  intent: 'editing',
  setIntent: () => {},
  suggesting: false,
});

export function EditIntentProvider({ children }: { children: ReactNode }) {
  const [intent, setIntent] = useEditIntentState();
  // No manual useMemo — the React Compiler memoizes this object, so its
  // identity changes only when `intent` flips, keeping the heavy editor
  // consumer from re-rendering on every unrelated EditorPane render.
  const value: EditIntentContextValue = { intent, setIntent, suggesting: intent === 'suggesting' };
  return <EditIntentContext.Provider value={value}>{children}</EditIntentContext.Provider>;
}

export function useEditIntent(): EditIntentContextValue {
  return use(EditIntentContext);
}
