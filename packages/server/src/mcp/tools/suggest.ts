/**
 * `suggest` MCP tool — propose document edits for human review as
 * CriticMarkup tags written into the markdown source.
 *
 * Thin wrapper over `POST /api/agent-patch`: each item becomes a find/replace
 * whose replacement wraps the target in a CriticMarkup suggestion tag
 * (`{~~old~>new~~}` / `{--del--}` / `{++add++}`), so the proposal lives in
 * the document itself and renders as a reviewable diff in the editor. The
 * surrounding text keeps its meaning until a reviewer (or
 * `resolve_suggestion`) accepts it. Results are per-item, so one bad anchor
 * doesn't sink the batch.
 */

import { z } from 'zod';
import { resolveContentDir } from '../../config/paths.ts';
import type { AgentIdentity } from '../agent-identity.ts';
import {
  CRITICMARKUP_GUIDE,
  commentTag,
  deletionTag,
  inlineExcerpt,
  insertionTag,
  nthOccurrenceOffset,
  patchErrorInfo,
  readDocSource,
  substitutionTag,
  tagDelimiterIssue,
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
  '[Requires: Hocuspocus server] Propose edits for HUMAN REVIEW instead of applying them: each suggestion is written into the document as a CriticMarkup tag, which renders as a red/green diff in the editor. The surrounding text keeps its current meaning until a reviewer (or `resolve_suggestion`) accepts the tag. Use `edit` when you should change the doc directly; use `suggest` when a human should approve first.',
  '',
  CRITICMARKUP_GUIDE,
  '',
  'How each item maps:',
  '- `find` + `replace` → the target becomes `{~~find~>replace~~}` (substitution).',
  '- `find` + empty `replace` → `{--find--}` (proposed deletion).',
  '- Empty `find` + `replace` → `{++replace++}` (pure insertion) — requires `before` and/or `after` to place it.',
  '- `summary` → a `{>>summary<<}` rationale comment appended immediately after the tag.',
  '',
  'Matching rules (per suggestion):',
  '- Quote `find` (and `before`/`after`) VERBATIM from the document\'s markdown source (read it first with `exec("cat <path>")`); whitespace and punctuation must match exactly.',
  '- The composed context `before + find + after` is matched as exact text; the FIRST match is used unless `occurrence` (1-based, counted over the composed text) picks a later one. To pin one of several identical targets, add `before`/`after` context or `occurrence`.',
  '- Frontmatter is off-limits — propose metadata changes via `edit({ document: { path, frontmatter } })` instead.',
  '',
  'Per-item results: `{ok: true, tag}` (the exact tag bytes now in the doc — quote them to `resolve_suggestion`) or `{ok: false, error, message}` with `not_found` (re-read the doc), `stale` (doc changed under you), `frontmatter`, `invalid`, or `conflict`. Keep bursts small and reviewable (a handful per call), and set `summary` on each item so the reviewer knows WHY. List pending tags later with `annotations`.',
].join('\n');

interface SuggestDeps {
  serverUrl: ServerUrlOrResolver;
  config: ConfigOrResolver;
  resolveCwd: (explicit?: string) => Promise<string>;
  identityRef?: { current: AgentIdentity };
}

const OutputSchema = outputSchemaWithText({
  doc: z.string().describe('Normalized document name the suggestions were written into.'),
  results: z
    .array(
      z.object({
        ok: z.boolean(),
        tag: z
          .string()
          .optional()
          .describe(
            'The exact CriticMarkup tag bytes written into the document (rationale comment included) — pass to `resolve_suggestion` as `match`.',
          ),
        error: z
          .string()
          .optional()
          .describe('`not_found` | `stale` | `frontmatter` | `invalid` | `conflict` | `error`.'),
        message: z.string().optional().describe('Human-readable failure explanation.'),
      }),
    )
    .describe('Per-item results, in input order.'),
});

interface SuggestItemArg {
  find: string;
  replace: string;
  before?: string;
  after?: string;
  occurrence?: number;
  summary?: string;
}

interface SuggestResultRow {
  ok: boolean;
  tag?: string;
  error?: string;
  message?: string;
}

/** Build the CriticMarkup tag for one item, or a teaching error. */
function buildSuggestionTag(
  item: SuggestItemArg,
): { ok: true; tag: string } | { ok: false; message: string } {
  const { find, replace } = item;
  if (find === '' && replace === '') {
    return { ok: false, message: '`find` and `replace` are both empty — nothing to propose.' };
  }
  if (find === '' && item.before === undefined && item.after === undefined) {
    return {
      ok: false,
      message:
        'a pure insertion (empty `find`) needs `before` and/or `after` context to place the `{++…++}` tag.',
    };
  }
  let issue: string | null = null;
  let tag: string;
  if (find === '') {
    issue = tagDelimiterIssue('insertion', replace);
    tag = insertionTag(replace);
  } else if (replace === '') {
    issue = tagDelimiterIssue('deletion', find);
    tag = deletionTag(find);
  } else {
    issue =
      tagDelimiterIssue('substitution-old', find) ?? tagDelimiterIssue('substitution-new', replace);
    tag = substitutionTag(find, replace);
  }
  if (issue) return { ok: false, message: issue };
  if (item.summary !== undefined) {
    const summaryIssue = tagDelimiterIssue('comment', item.summary);
    if (summaryIssue) return { ok: false, message: summaryIssue };
    tag += commentTag(item.summary);
  }
  return { ok: true, tag };
}

export function register(server: ServerInstance, deps: SuggestDeps): void {
  server.registerTool(
    'suggest',
    {
      description: DESCRIPTION,
      inputSchema: {
        doc: z
          .string()
          .min(1)
          .describe(
            'Document path, extension optional — the slashes are its folder. Example: "meetings/standup".',
          ),
        suggestions: z
          .array(
            z.object({
              find: z
                .string()
                .describe(
                  'Exact text to change, quoted VERBATIM from the markdown source. Empty string = pure insertion (requires `before` and/or `after`).',
                ),
              replace: z
                .string()
                .describe(
                  'Proposed replacement for the `find` range. Empty string = propose deleting the `find` text.',
                ),
              before: z
                .string()
                .optional()
                .describe(
                  'Exact text immediately BEFORE the target occurrence — for pinning a duplicated `find`, or placing an insertion.',
                ),
              after: z
                .string()
                .optional()
                .describe(
                  'Exact text immediately AFTER the target occurrence — for pinning a duplicated `find`, or placing an insertion.',
                ),
              occurrence: z
                .number()
                .int()
                .positive()
                .optional()
                .describe(
                  'Which match of the composed `before + find + after` text to target (1 = first). Default: first.',
                ),
              summary: z
                .string()
                .optional()
                .describe(
                  'One-line rationale, written as a `{>>…<<}` comment right after the tag — say WHY, not what.',
                ),
            }),
          )
          .min(1)
          .max(50)
          .describe(
            'Proposed edits (max 50 per request; keep bursts small). Each gets an independent per-item result.',
          ),
        cwd: z.string().optional().describe(ROUTED_CWD_DESCRIPTION),
      },
      outputSchema: OutputSchema,
    },
    async (args: { doc: string; suggestions: SuggestItemArg[]; cwd?: string }) => {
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
      const identity = deps.identityRef?.current;
      const contentDir = resolveContentDir(config, cwd);

      const results: SuggestResultRow[] = [];
      for (const item of args.suggestions) {
        const built = buildSuggestionTag(item);
        if (!built.ok) {
          results.push({ ok: false, error: 'invalid', message: built.message });
          continue;
        }
        const before = item.before ?? '';
        const after = item.after ?? '';
        const patchFind = before + item.find + after;
        const patchReplace = before + built.tag + after;

        // Translate `occurrence` (nth match of the composed find, 1-based) →
        // a character `offset` for `/api/agent-patch`, computed against the
        // on-disk text — the same precedent as `edit`. Occurrence 1 sends no
        // offset (the server matches the first occurrence itself); a
        // divergent live Y.Text yields the server's stale-target error.
        let offset: number | undefined;
        const occurrence = item.occurrence ?? 1;
        if (occurrence > 1) {
          const source = readDocSource(contentDir, normalized.docName);
          if (!source.ok) {
            results.push({ ok: false, error: 'not_found', message: source.error });
            continue;
          }
          const idx = nthOccurrenceOffset(source.text, patchFind, occurrence);
          if (idx === -1) {
            results.push({
              ok: false,
              error: 'not_found',
              message: `the composed \`before + find + after\` text occurs fewer than ${occurrence} times in "${normalized.docName}".`,
            });
            continue;
          }
          offset = idx;
        }

        const result = await httpPost(url, '/api/agent-patch', {
          docName: normalized.docName,
          find: patchFind,
          replace: patchReplace,
          ...(offset !== undefined ? { offset } : {}),
          ...(item.summary !== undefined ? { summary: item.summary } : {}),
          ...agentIdentityFields(identity),
        });
        if (!result.ok) {
          const { code, message } = patchErrorInfo(result, normalized.docName);
          results.push({ ok: false, error: code, message });
          continue;
        }
        results.push({ ok: true, tag: built.tag });
      }

      const created = results.filter((row) => row.ok);
      const failed = results.map((row, index) => ({ ...row, index })).filter((row) => !row.ok);
      const lines: string[] = [];
      if (created.length > 0) {
        lines.push(
          `${created.length} suggestion tag(s) written into "${normalized.docName}" — pending review; the proposed text takes effect only when the tags are accepted (\`resolve_suggestion\` or the editor).`,
        );
      }
      if (failed.length > 0) {
        lines.push(`${failed.length} failed:`);
        for (const row of failed) {
          const find = inlineExcerpt(args.suggestions[row.index]?.find ?? '');
          lines.push(
            `- [${row.index}] ${row.error ?? 'error'} (find: "${find}")${row.message !== undefined ? ` — ${row.message}` : ''}`,
          );
        }
      }
      if (lines.length === 0) lines.push('No results returned.');
      return textPlusStructured(
        lines.join('\n'),
        { doc: normalized.docName, results },
        created.length === 0 ? true : undefined,
      );
    },
  );
}
