/**
 * `resolve_suggestion` MCP tool — accept or reject CriticMarkup suggestion
 * tags (`{++…++}` / `{--…--}` / `{~~…~>…~~}`) in a document.
 *
 * Locates the FULL tag bytes in the on-disk source with the core grammar
 * scanner, then rewrites them through `POST /api/agent-patch` (the same
 * attributed, shadow-repo-versioned write path as `edit`): accept keeps the
 * proposed side, reject restores the original side, and an immediately
 * adjacent `{>>rationale<<}` comment is swept away with the tag. Both
 * actions mutate the document source (they remove the tag), so the tool is
 * annotated `destructiveHint: true`.
 */

import { z } from 'zod';
import { resolveContentDir } from '../../config/paths.ts';
import type { AgentIdentity } from '../agent-identity.ts';
import {
  CRITICMARKUP_GUIDE,
  expandLineRemoval,
  inlineExcerpt,
  patchErrorInfo,
  readDocSource,
  type ScannedCriticTag,
  scanCriticTags,
} from './annotation-shared.ts';
import type { ConfigOrResolver, ServerInstance, ServerUrlOrResolver } from './shared.ts';
import {
  agentIdentityFields,
  HOCUSPOCUS_NOT_RUNNING_ERROR,
  httpPost,
  normalizeDocName,
  outputSchemaWithText,
  ROUTED_CWD_DESCRIPTION,
  resolveProjectServerContext,
  textPlusStructured,
  textResult,
} from './shared.ts';

const DESCRIPTION = [
  '[Requires: Hocuspocus server] Accept or reject CriticMarkup suggestion tags in a document (written by `suggest`, by a human in the editor, or by any agent via `edit`). List them first with `annotations`.',
  '',
  CRITICMARKUP_GUIDE,
  '',
  '**DESTRUCTIVE:** both actions rewrite the document source IMMEDIATELY through the same attributed, shadow-repo-versioned write path as `edit`. `accept` keeps the proposed side (`{++add++}` → `add`; `{--del--}` → removed; `{~~old~>new~~}` → `new`); `reject` restores the original (`{++add++}` → removed; `{--del--}` → `del`; `{~~old~>new~~}` → `old`). A `{>>rationale<<}` comment immediately after the tag is removed with it.',
  '',
  '**Parameters:**',
  '- `doc` — Document path, extension optional.',
  '- `action` — `accept` | `reject`.',
  '- Targets (pass EXACTLY ONE): `match` (one tag: its FULL tag bytes as listed by `annotations`/returned by `suggest`, or its inner content — for substitutions the old side, new side, or `old~>new`), or `all: true` (every suggestion tag in the doc).',
  '- `occurrence` — 1-based pick when `match` hits several identical tags (from `annotations`). Default: first.',
  '',
  'Failures: `not_found` means no suggestion tag matches — quote the tag verbatim from `annotations` output. `stale` means the document changed since it was read; re-read and retry. After a resolve, re-read the document before composing further edits — offsets have shifted.',
].join('\n');

interface ResolveSuggestionDeps {
  serverUrl: ServerUrlOrResolver;
  config: ConfigOrResolver;
  resolveCwd: (explicit?: string) => Promise<string>;
  identityRef?: { current: AgentIdentity };
}

const OutputSchema = outputSchemaWithText({
  results: z
    .array(
      z.object({
        tag: z.string().describe('Full tag bytes of the suggestion that was targeted.'),
        ok: z.boolean(),
        error: z
          .string()
          .optional()
          .describe('`not_found` | `stale` | `frontmatter` | `conflict` | `error`.'),
        message: z.string().optional().describe('Human-readable failure explanation.'),
      }),
    )
    .describe('Per-target results, in document order.'),
});

const SUGGESTION_KINDS = new Set(['insertion', 'deletion', 'substitution']);

/** Does `match` address this suggestion tag (full bytes or inner content)? */
function matchesSuggestion(entry: ScannedCriticTag, match: string): boolean {
  if (entry.tag === match) return true;
  if (entry.kind === 'substitution') {
    return match === `${entry.old}~>${entry.new}` || match === entry.old || match === entry.new;
  }
  return entry.text === match;
}

/** The side of the tag that survives the action. */
function resolvedText(entry: ScannedCriticTag, action: 'accept' | 'reject'): string {
  switch (entry.kind) {
    case 'insertion':
      return action === 'accept' ? (entry.text ?? '') : '';
    case 'deletion':
      return action === 'accept' ? '' : (entry.text ?? '');
    default: // substitution
      return action === 'accept' ? (entry.new ?? '') : (entry.old ?? '');
  }
}

interface ResolutionPatch {
  find: string;
  replace: string;
  /** Byte offset of `find` in the scanned source (for occurrence pinning). */
  findOffset: number;
}

/**
 * Build the agent-patch find/replace that resolves one suggestion tag:
 * find = the FULL tag bytes (plus an immediately adjacent `{>>rationale<<}`
 * comment, which the resolve sweeps away), replace = the surviving side.
 * A resolution that leaves nothing on a tag-only line swallows the line.
 */
function buildResolutionPatch(
  source: string,
  scanned: ScannedCriticTag[],
  entry: ScannedCriticTag,
  action: 'accept' | 'reject',
): ResolutionPatch {
  let end = entry.end;
  const rationale = scanned.find((tag) => tag.kind === 'comment' && tag.offset === end);
  if (rationale) end = rationale.end;
  const replace = resolvedText(entry, action);
  let start = entry.offset;
  if (replace === '') {
    ({ start, end } = expandLineRemoval(source, start, end));
  }
  return { find: source.slice(start, end), replace, findOffset: start };
}

export function register(server: ServerInstance, deps: ResolveSuggestionDeps): void {
  server.registerTool(
    'resolve_suggestion',
    {
      description: DESCRIPTION,
      inputSchema: {
        doc: z
          .string()
          .min(1)
          .describe(
            'Document path, extension optional — the slashes are its folder. Example: "meetings/standup".',
          ),
        action: z
          .enum(['accept', 'reject'])
          .describe('`accept` keeps the proposed side; `reject` restores the original side.'),
        match: z
          .string()
          .optional()
          .describe(
            'The target tag: its FULL bytes (e.g. `{~~old~>new~~}` from `annotations`) or its inner content (for substitutions: the old side, new side, or `old~>new`).',
          ),
        occurrence: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Which of several identical matches to resolve (1 = first). Default: first.'),
        all: z
          .literal(true)
          .optional()
          .describe('Resolve EVERY suggestion tag in the document with the given action.'),
        cwd: z.string().optional().describe(ROUTED_CWD_DESCRIPTION),
      },
      outputSchema: OutputSchema,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: true,
      },
    },
    async (args: {
      doc: string;
      action: 'accept' | 'reject';
      match?: string;
      occurrence?: number;
      all?: true;
      cwd?: string;
    }) => {
      const context = await resolveProjectServerContext(
        deps.resolveCwd,
        deps.config,
        deps.serverUrl,
        args.cwd,
      );
      if (!context.ok) return textResult(`Error: ${context.error}`, true);
      const { url, cwd, config } = context;
      if (!url) return textResult(HOCUSPOCUS_NOT_RUNNING_ERROR, true);
      const normalized = normalizeDocName(args.doc);
      if (!normalized.ok) return textResult(normalized.error, true);
      if ((args.match !== undefined) === (args.all !== undefined)) {
        return textResult('Error: pass EXACTLY ONE of `match` or `all: true`.', true);
      }
      const identity = deps.identityRef?.current;

      const source = readDocSource(resolveContentDir(config, cwd), normalized.docName);
      if (!source.ok) return textResult(`Error: ${source.error}`, true);
      const scanned = scanCriticTags(source.text);
      const suggestions = scanned.filter((entry) => SUGGESTION_KINDS.has(entry.kind));

      let targets: ScannedCriticTag[];
      let candidateCount = 0;
      if (args.all === true) {
        targets = suggestions;
        if (targets.length === 0) {
          return textPlusStructured(
            `No suggestion tags in "${normalized.docName}" — nothing to ${args.action}.`,
            { results: [] },
          );
        }
      } else {
        const match = args.match as string;
        const candidates = suggestions.filter((entry) => matchesSuggestion(entry, match));
        candidateCount = candidates.length;
        if (candidates.length === 0) {
          return textResult(
            `Error: no suggestion tag in "${normalized.docName}" matches "${inlineExcerpt(match)}". List the current tags with \`annotations\` and quote one verbatim (full tag bytes or inner content).`,
            true,
          );
        }
        const occurrence = args.occurrence ?? 1;
        const target = candidates[occurrence - 1];
        if (target === undefined) {
          return textResult(
            `Error: only ${candidates.length} suggestion tag(s) match "${inlineExcerpt(match)}" — occurrence ${occurrence} does not exist.`,
            true,
          );
        }
        targets = [target];
      }

      const results: Array<{ tag: string; ok: boolean; error?: string; message?: string }> = [];
      for (const entry of targets) {
        const patch = buildResolutionPatch(source.text, scanned, entry, args.action);
        // Pin by offset only when identical bytes appear earlier in the doc
        // AND this is a single-target call (in `all` mode each find-only
        // patch consumes the earliest remaining identical instance, and
        // original-source offsets go stale after the first rewrite).
        const needsOffset =
          args.all !== true && source.text.indexOf(patch.find) !== patch.findOffset;
        const result = await httpPost(url, '/api/agent-patch', {
          docName: normalized.docName,
          find: patch.find,
          replace: patch.replace,
          ...(needsOffset ? { offset: patch.findOffset } : {}),
          ...agentIdentityFields(identity),
        });
        if (!result.ok) {
          const { code, message } = patchErrorInfo(result, normalized.docName);
          results.push({ tag: entry.tag, ok: false, error: code, message });
          continue;
        }
        results.push({ tag: entry.tag, ok: true });
      }

      const succeeded = results.filter((row) => row.ok);
      const failed = results.filter((row) => !row.ok);
      const lines: string[] = [];
      if (succeeded.length > 0) {
        lines.push(
          args.action === 'accept'
            ? `Accepted ${succeeded.length} suggestion(s) on "${normalized.docName}" — the proposed text is now in the document. Re-read it before composing further edits.`
            : `Rejected ${succeeded.length} suggestion(s) on "${normalized.docName}" — the tags were removed and the original text restored.`,
        );
      }
      if (candidateCount > 1) {
        lines.push(
          `Note: ${candidateCount} identical matches exist — occurrence ${args.occurrence ?? 1} was resolved. Pass \`occurrence\` to target another.`,
        );
      }
      if (failed.length > 0) {
        lines.push(`${failed.length} failed:`);
        for (const row of failed) {
          lines.push(
            `- ${inlineExcerpt(row.tag)}: ${row.error ?? 'error'}${row.message !== undefined ? ` — ${row.message}` : ''}`,
          );
        }
      }
      return textPlusStructured(
        lines.join('\n'),
        { results },
        failed.length > 0 && succeeded.length === 0 ? true : undefined,
      );
    },
  );
}
