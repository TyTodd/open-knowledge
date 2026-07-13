import { Trans, useLingui } from '@lingui/react/macro';
import { Sparkles } from 'lucide-react';
import { FileTreeBuiltinFileIcon } from '@/components/file-tree-builtin-icon';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

export type ArtifactView = 'rendered' | 'raw';

interface ArtifactViewToggleProps {
  view: ArtifactView;
  onViewChange: (view: ArtifactView) => void;
  /** The mapped data file, used to draw the raw option's file-tree icon. */
  assetPath: string;
}

/**
 * Two-state artifact-view toggle — Rendered / Raw. A segmented control that
 * mirrors the document editor's `EditorModeToggle` so both read identically:
 * the AI `Sparkles` glyph marks the rendered (renderer iframe) view, and the
 * underlying file's own file-tree icon marks the raw source view.
 */
export function ArtifactViewToggle({ view, onViewChange, assetPath }: ArtifactViewToggleProps) {
  const { t } = useLingui();
  return (
    <ToggleGroup
      type="single"
      value={view}
      onValueChange={(v: ArtifactView | '') => {
        if (v) onViewChange(v);
      }}
      aria-label={t`Artifact view`}
      variant="segmented"
      size="sm"
      spacing={1}
      className="shrink-0 bg-muted p-0.5 data-[size=sm]:rounded-[10px]"
    >
      <Tooltip>
        <ToggleGroupItem
          value="rendered"
          aria-label={t`Rendered view`}
          className="size-7 px-0 dark:data-[state=on]:bg-foreground/15"
          asChild
        >
          <TooltipTrigger>
            <Sparkles className="size-4" />
          </TooltipTrigger>
        </ToggleGroupItem>
        <TooltipContent side="bottom">
          <Trans>Rendered</Trans>
        </TooltipContent>
      </Tooltip>
      <Tooltip>
        <ToggleGroupItem
          value="raw"
          aria-label={t`Raw view`}
          className="size-7 px-0 dark:data-[state=on]:bg-foreground/15"
          asChild
        >
          <TooltipTrigger>
            <FileTreeBuiltinFileIcon path={assetPath} className="size-4" />
          </TooltipTrigger>
        </ToggleGroupItem>
        <TooltipContent side="bottom">
          <Trans>Raw</Trans>
        </TooltipContent>
      </Tooltip>
    </ToggleGroup>
  );
}
