/**
 * `resolve_comment` MCP tool — remove CriticMarkup comment tags
 * (`{>>…<<}`) from a document, unwrapping a paired `{==…==}` highlight
 * (the highlighted text itself is kept).
 *
 * Locates the FULL tag bytes in the on-disk source with the core grammar
 * scanner, then removes them through `POST /api/agent-patch` — the same
 * attributed, shadow-repo-versioned write path as `edit`, so a removed
 * comment is recoverable via `history` / `restore_version` (hence no
 * destructive hint).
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
  '[Requires: Hocuspocus server] Resolve (remove) CriticMarkup comment tags in a document. Removing a comment never changes what the document says: a bare `{>>note<<}` is deleted, and an anchored `{==text==}{>>note<<}` pair is unwrapped — the highlighted text stays, the tags go. Reply first with `comment` (using the tag as `before`) when an answer is warranted; the write is versioned, so a removed comment is recoverable via `history`.',
  '',
  CRITICMARKUP_GUIDE,
  '',
  '**Parameters:**',
  '- `doc` — Document path, extension optional.',
  '- Targets (pass EXACTLY ONE): `match` (one comment: its FULL tag bytes from `annotations`, e.g. `{>>note<<}`, or its inner text), or `all: true`.',
  '- `occurrence` — 1-based pick when `match` hits several identical comments. Default: first.',
  '',
  '`all: true` skips rationale comments sitting immediately after a suggestion tag — those belong to the suggestion and are swept by `resolve_suggestion`; target one explicitly with `match` to remove it alone.',
].join('\n');

interface ResolveCommentDeps {
  serverUrl: ServerUrlOrResolver;
  config: ConfigOrResolver;
  resolveCwd: (explicit?: string) => Promise<string>;
  identityRef?: { current: AgentIdentity };
}

const OutputSchema = outputSchemaWithText({
  results: z
    .array(
      z.object({
        tag: z.string().describe('Full tag bytes of the comment that was targeted.'),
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

/** Does `match` address this comment tag (full bytes or inner text)? */
function matchesComment(entry: ScannedCriticTag, match: string): boolean {
  return entry.tag === match || entry.text === match;
}

interface RemovalPatch {
  find: string;
  replace: string;
  /** Byte offset of `find` in the scanned source (for occurrence pinning). */
  findOffset: number;
}

/**
 * Build the agent-patch find/replace that removes one comment tag. A
 * highlight ending exactly where the comment starts is its anchor — the
 * pair is removed together and the highlighted text kept. A bare comment
 * alone on its line takes the line with it.
 */
function buildRemovalPatch(
  source: string,
  scanned: ScannedCriticTag[],
  entry: ScannedCriticTag,
): RemovalPatch {
  const anchor = scanned.find((tag) => tag.kind === 'highlight' && tag.end === entry.offset);
  if (anchor) {
    return {
      find: source.slice(anchor.offset, entry.end),
      replace: anchor.text ?? '',
      findOffset: anchor.offset,
    };
  }
  const { start, end } = expandLineRemoval(source, entry.offset, entry.end);
  return { find: source.slice(start, end), replace: '', findOffset: start };
}

/** Is this comment the rationale of an immediately preceding suggestion tag? */
function isSuggestionRationale(scanned: ScannedCriticTag[], entry: ScannedCriticTag): boolean {
  return scanned.some(
    (tag) =>
      tag.end === entry.offset &&
      (tag.kind === 'insertion' || tag.kind === 'deletion' || tag.kind === 'substitution'),
  );
}

export function register(server: ServerInstance, deps: ResolveCommentDeps): void {
  server.registerTool(
    'resolve_comment',
    {
      description: DESCRIPTION,
      inputSchema: {
        doc: z
          .string()
          .min(1)
          .describe(
            'Document path, extension optional — the slashes are its folder. Example: "meetings/standup".',
          ),
        match: z
          .string()
          .optional()
          .describe(
            'The target comment: its FULL tag bytes (e.g. `{>>note<<}` from `annotations`) or its inner text.',
          ),
        occurrence: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Which of several identical matches to remove (1 = first). Default: first.'),
        all: z
          .literal(true)
          .optional()
          .describe(
            'Remove EVERY comment tag in the document (suggestion rationales excluded — see description).',
          ),
        cwd: z.string().optional().describe(ROUTED_CWD_DESCRIPTION),
      },
      outputSchema: OutputSchema,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
      },
    },
    async (args: {
      doc: string;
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
      const comments = scanned.filter((entry) => entry.kind === 'comment');

      let targets: ScannedCriticTag[];
      let candidateCount = 0;
      let skippedRationales = 0;
      if (args.all === true) {
        targets = comments.filter((entry) => {
          if (isSuggestionRationale(scanned, entry)) {
            skippedRationales++;
            return false;
          }
          return true;
        });
        if (targets.length === 0) {
          return textPlusStructured(
            skippedRationales > 0
              ? `No standalone comment tags in "${normalized.docName}" — ${skippedRationales} suggestion rationale(s) were left for \`resolve_suggestion\`.`
              : `No comment tags in "${normalized.docName}" — nothing to resolve.`,
            { results: [] },
          );
        }
      } else {
        const match = args.match as string;
        const candidates = comments.filter((entry) => matchesComment(entry, match));
        candidateCount = candidates.length;
        if (candidates.length === 0) {
          return textResult(
            `Error: no comment tag in "${normalized.docName}" matches "${inlineExcerpt(match)}". List the current tags with \`annotations\` and quote one verbatim (full tag bytes or inner text).`,
            true,
          );
        }
        const occurrence = args.occurrence ?? 1;
        const target = candidates[occurrence - 1];
        if (target === undefined) {
          return textResult(
            `Error: only ${candidates.length} comment tag(s) match "${inlineExcerpt(match)}" — occurrence ${occurrence} does not exist.`,
            true,
          );
        }
        targets = [target];
      }

      const results: Array<{ tag: string; ok: boolean; error?: string; message?: string }> = [];
      for (const entry of targets) {
        const patch = buildRemovalPatch(source.text, scanned, entry);
        // Pin by offset only for a single-target call whose find bytes also
        // appear earlier in the doc (in `all` mode each find-only patch
        // consumes the earliest remaining identical instance, and original-
        // source offsets go stale after the first rewrite).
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
          `Resolved ${succeeded.length} comment(s) on "${normalized.docName}" — the tags were removed (highlighted text, where present, was kept).`,
        );
      }
      if (skippedRationales > 0) {
        lines.push(
          `${skippedRationales} suggestion rationale(s) skipped — they resolve with their suggestion (\`resolve_suggestion\`).`,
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
