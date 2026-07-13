/**
 * EditModeDropdown — top-bar control (left of Share) that switches the global
 * edit intent between "Editing" (human edits apply directly) and "Suggesting"
 * (human edits are captured as CriticMarkup suggestions). Google-Docs-style
 * mode picker.
 *
 * Reads/writes the shared `EditIntentContext`; the capture behavior itself
 * lives in the `criticCapture` editor plugin, which reads the intent via the
 * per-editor suggest-mode WeakMap. This component is pure UI over the context.
 *
 * Styling matches its ghost neighbor `ShareButton` (transparent, muted,
 * compact) rather than the Select primitive's default bordered look. The
 * trigger's leading icon reflects the CURRENT mode; the list items stay
 * text-only because the shared `SelectItem` wraps its children in `ItemText`,
 * which Radix clones into the trigger's `SelectValue` — an icon there would
 * double up next to the mode-reflecting one.
 *
 * `SelectValue` gets an explicit label child (not Radix's auto-derived item
 * text): the auto value is blank until the listbox has mounted once, which
 * would leave the closed trigger empty on first paint.
 */
import { Trans, useLingui } from '@lingui/react/macro';
import { MessageSquarePlus, Pencil } from 'lucide-react';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useEditIntent } from '@/editor/edit-intent-context';
import type { EditIntentValue } from '@/editor/use-edit-intent';

export function EditModeDropdown() {
  const { t } = useLingui();
  const { intent, setIntent } = useEditIntent();
  const TriggerIcon = intent === 'suggesting' ? MessageSquarePlus : Pencil;
  return (
    <Select value={intent} onValueChange={(value: EditIntentValue) => setIntent(value)}>
      <SelectTrigger
        size="sm"
        aria-label={t`Editing mode`}
        data-testid="edit-mode-dropdown"
        className="w-auto gap-1.5 border-none bg-transparent px-1.5 text-muted-foreground shadow-none focus-visible:ring-0 dark:bg-transparent"
      >
        <TriggerIcon className="size-3.5" aria-hidden />
        <SelectValue>
          {intent === 'suggesting' ? <Trans>Suggesting</Trans> : <Trans>Editing</Trans>}
        </SelectValue>
      </SelectTrigger>
      <SelectContent align="end">
        <SelectItem value="editing">
          <Trans>Editing</Trans>
        </SelectItem>
        <SelectItem value="suggesting">
          <Trans>Suggesting</Trans>
        </SelectItem>
      </SelectContent>
    </Select>
  );
}
