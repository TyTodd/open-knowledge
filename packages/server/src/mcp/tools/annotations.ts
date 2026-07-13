/**
 * `annotations` MCP tool — list the CriticMarkup constructs in a document.
 *
 * Read-only and fs-direct (reads need no attribution — same precedent as the
 * `edit` tool's occurrence resolution and template reads): the doc's on-disk
 * source is scanned with the core grammar helpers (`findCriticOpener` /
 * `matchCriticTag` via `scanCriticTags`). Each construct is returned with
 * its exact tag bytes, offset, line, and per-identical-tag occurrence index
 * — the addressing handles for `resolve_suggestion` / `resolve_comment`.
 */

import { z } from 'zod';
import { resolveContentDir } from '../../config/paths.ts';
import {
  CRITICMARKUP_GUIDE,
  inlineExcerpt,
  readDocSource,
  type ScannedCriticTag,
  scanCriticTags,
} from './annotation-shared.ts';
import type { ConfigOrResolver, ServerInstance, ServerUrlOrResolver } from './shared.ts';
import {
  normalizeDocName,
  outputSchemaWithText,
  ROUTED_CWD_DESCRIPTION,
  resolveProjectConfigContext,
  textPlusStructured,
  textResult,
} from './shared.ts';

const DESCRIPTION = [
  'List all CriticMarkup annotations (pending suggestions, comments, highlights) in a document, read from its current markdown source.',
  '',
  CRITICMARKUP_GUIDE,
  '',
  "Each entry carries `{kind: insertion|deletion|substitution|comment|highlight, tag (exact bytes), text | old/new, offset, line, occurrence}`. `occurrence` is the 1-based index among IDENTICAL tags — pass it (with the tag or its inner text as `match`) to `resolve_suggestion` / `resolve_comment` to address one of several identical constructs. A `comment` immediately after a suggestion tag is that suggestion's rationale; a `highlight` immediately followed by a `comment` is an anchored comment.",
].join('\n');

interface AnnotationsDeps {
  serverUrl: ServerUrlOrResolver;
  config: ConfigOrResolver;
  resolveCwd: (explicit?: string) => Promise<string>;
}

const OutputSchema = outputSchemaWithText({
  doc: z.string().describe('Normalized document name.'),
  annotations: z
    .array(
      z.object({
        kind: z
          .enum(['insertion', 'deletion', 'substitution', 'comment', 'highlight'])
          .describe('The CriticMarkup construct kind.'),
        tag: z.string().describe('Exact full-tag bytes, braces included — the addressing handle.'),
        text: z
          .string()
          .optional()
          .describe('Inner text (insertion / deletion / comment / highlight).'),
        old: z.string().optional().describe('Substitution old side.'),
        new: z.string().optional().describe('Substitution new side.'),
        offset: z.number().describe('Character offset of the tag opener in the source.'),
        line: z.number().describe('1-based line number of the tag opener.'),
        occurrence: z
          .number()
          .describe('1-based index among tags with identical bytes (disambiguation handle).'),
      }),
    )
    .describe('All well-formed CriticMarkup tags, in document order.'),
});

/** One text line per construct: line, kind, readable content. */
function annotationLine(entry: ScannedCriticTag, identicalTotal: number): string {
  const detail =
    entry.kind === 'substitution'
      ? `"${inlineExcerpt(entry.old ?? '')}" → "${inlineExcerpt(entry.new ?? '')}"`
      : `"${inlineExcerpt(entry.text ?? '')}"`;
  const disambiguation = identicalTotal > 1 ? ` (occurrence ${entry.occurrence})` : '';
  return `- L${entry.line} ${entry.kind}: ${detail}${disambiguation}`;
}

export function register(server: ServerInstance, deps: AnnotationsDeps): void {
  server.registerTool(
    'annotations',
    {
      description: DESCRIPTION,
      inputSchema: {
        doc: z
          .string()
          .min(1)
          .describe(
            'Document path, extension optional — the slashes are its folder. Example: "meetings/standup".',
          ),
        cwd: z.string().optional().describe(ROUTED_CWD_DESCRIPTION),
      },
      outputSchema: OutputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (args: { doc: string; cwd?: string }) => {
      const context = await resolveProjectConfigContext(deps.resolveCwd, deps.config, args.cwd);
      if (!context.ok) return textResult(`Error: ${context.error}`, true);
      const normalized = normalizeDocName(args.doc);
      if (!normalized.ok) return textResult(normalized.error, true);

      const source = readDocSource(
        resolveContentDir(context.config, context.cwd),
        normalized.docName,
      );
      if (!source.ok) return textResult(`Error: ${source.error}`, true);

      const scanned = scanCriticTags(source.text);
      // Total count per identical tag bytes, so the text output shows the
      // occurrence index only when it actually disambiguates.
      const totals = new Map<string, number>();
      for (const entry of scanned) totals.set(entry.tag, (totals.get(entry.tag) ?? 0) + 1);

      const lines: string[] = [];
      if (scanned.length === 0) {
        lines.push(`No CriticMarkup annotations in "${normalized.docName}".`);
      } else {
        const suggestions = scanned.filter(
          (entry) =>
            entry.kind === 'insertion' ||
            entry.kind === 'deletion' ||
            entry.kind === 'substitution',
        ).length;
        const comments = scanned.filter((entry) => entry.kind === 'comment').length;
        lines.push(
          `Annotations in "${normalized.docName}": ${suggestions} suggestion(s), ${comments} comment(s), ${scanned.length} construct(s) total.`,
        );
        for (const entry of scanned) {
          lines.push(annotationLine(entry, totals.get(entry.tag) ?? 1));
        }
      }
      const annotations = scanned.map(({ end: _end, ...entry }) => entry);
      return textPlusStructured(lines.join('\n'), {
        doc: normalized.docName,
        annotations,
      });
    },
  );
}
