/**
 * `comment` MCP tool — review note written into the markdown source as a
 * CriticMarkup comment tag.
 *
 * Anchored comments wrap the target in a highlight and attach the note
 * (`{==target==}{>>note<<}`) via `POST /api/agent-patch`; doc-level comments
 * append a standalone `{>>note<<}` paragraph via the existing
 * `POST /api/agent-write-md` append machinery. Comments never change what
 * the document says — they render in the editor for humans (and agents) to
 * discuss. `annotations` lists them; `resolve_comment` removes them.
 */

import { z } from 'zod';
import { resolveContentDir } from '../../config/paths.ts';
import type { AgentIdentity } from '../agent-identity.ts';
import {
  CRITICMARKUP_GUIDE,
  commentTag,
  highlightTag,
  inlineExcerpt,
  nthOccurrenceOffset,
  patchErrorInfo,
  readDocSource,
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
  '[Requires: Hocuspocus server] Attach a review note to a document as a CriticMarkup comment tag in the markdown source. Comments never change what the document says — use them to flag questions, concerns, or context for a reviewer (pair with `suggest` when you also have a concrete edit to propose).',
  '',
  CRITICMARKUP_GUIDE,
  '',
  'Anchoring (pick one):',
  '- Anchored: pass `find` quoted VERBATIM from the markdown source — the target becomes `{==find==}{>>body<<}` (highlighted text + note). If `find` matches more than one place, add `before`/`after` with the exact adjacent text, or `occurrence`.',
  "- Positional: omit `find` but pass `before` and/or `after` — a bare `{>>body<<}` is inserted at that point (no highlight). To REPLY to an existing comment, set `before` to that comment's full tag bytes (e.g. `{>>earlier note<<}` from `annotations`) so your note lands right after it.",
  '- Doc-level: omit `find`/`before`/`after` entirely — `{>>body<<}` is appended as its own paragraph at the end of the document.',
  '',
  'Result: `{ok: true, tag}` (the exact tag bytes now in the doc — quote them to `resolve_comment`), or `{ok: false, error, message}` with `not_found` (anchor text missing — re-read the doc), `stale`, `frontmatter`, `invalid`, or `conflict`.',
].join('\n');

interface CommentDeps {
  serverUrl: ServerUrlOrResolver;
  config: ConfigOrResolver;
  resolveCwd: (explicit?: string) => Promise<string>;
  identityRef?: { current: AgentIdentity };
}

const OutputSchema = outputSchemaWithText({
  ok: z.boolean(),
  tag: z
    .string()
    .optional()
    .describe(
      'The exact CriticMarkup bytes written into the document (`{>>…<<}`, or `{==…==}{>>…<<}` when anchored) — pass to `resolve_comment` as `match`, or as `before` on a follow-up `comment` to reply.',
    ),
  error: z
    .string()
    .optional()
    .describe('`not_found` | `stale` | `frontmatter` | `invalid` | `conflict` | `error`.'),
  message: z.string().optional().describe('Human-readable failure explanation.'),
});

export function register(server: ServerInstance, deps: CommentDeps): void {
  server.registerTool(
    'comment',
    {
      description: DESCRIPTION,
      inputSchema: {
        doc: z
          .string()
          .min(1)
          .describe(
            'Document path, extension optional — the slashes are its folder. Example: "meetings/standup".',
          ),
        body: z.string().min(1).describe('The comment text.'),
        find: z
          .string()
          .optional()
          .describe(
            'Exact text to anchor the comment to (becomes `{==find==}{>>body<<}`), quoted VERBATIM from the markdown source. Omit for a positional (`before`/`after` only) or doc-level comment.',
          ),
        before: z
          .string()
          .optional()
          .describe(
            'Exact text immediately BEFORE the target — disambiguates a duplicated `find`, or (without `find`) places the comment. To reply to an existing comment, pass its full tag bytes here.',
          ),
        after: z
          .string()
          .optional()
          .describe(
            'Exact text immediately AFTER the target — disambiguates a duplicated `find`, or (without `find`) places the comment.',
          ),
        occurrence: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            'Which match of the composed `before + find + after` text to target (1 = first). Default: first.',
          ),
        cwd: z.string().optional().describe(ROUTED_CWD_DESCRIPTION),
      },
      outputSchema: OutputSchema,
    },
    async (args: {
      doc: string;
      body: string;
      find?: string;
      before?: string;
      after?: string;
      occurrence?: number;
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
      const identity = deps.identityRef?.current;

      const fail = (error: string, message: string) =>
        textPlusStructured(`Error: ${message}`, { ok: false, error, message }, true);

      const bodyIssue = tagDelimiterIssue('comment', args.body);
      if (bodyIssue) return fail('invalid', bodyIssue);

      const anchored =
        args.find !== undefined || args.before !== undefined || args.after !== undefined;

      // Doc-level: append `{>>body<<}` as its own paragraph at the doc end,
      // through the same agent-append machinery `write({position:"append"})`
      // uses.
      if (!anchored) {
        const result = await httpPost(url, '/api/agent-write-md', {
          docName: normalized.docName,
          markdown: commentTag(args.body),
          position: 'append',
          ...agentIdentityFields(identity),
        });
        if (!result.ok) {
          const { code, message } = patchErrorInfo(result, normalized.docName);
          return fail(code, message);
        }
        const tag = commentTag(args.body);
        return textPlusStructured(
          `Comment appended to the end of "${normalized.docName}": ${inlineExcerpt(args.body, 80)}`,
          { ok: true, tag },
        );
      }

      // Anchored / positional: agent-patch find/replace. A `find` target is
      // wrapped in a highlight; a pure positional comment is inserted bare.
      const find = args.find ?? '';
      if (find !== '') {
        const highlightIssue = tagDelimiterIssue('highlight', find);
        if (highlightIssue) return fail('invalid', highlightIssue);
      }
      const tag = (find !== '' ? highlightTag(find) : '') + commentTag(args.body);
      const before = args.before ?? '';
      const after = args.after ?? '';
      const patchFind = before + find + after;
      if (patchFind === '') {
        return fail('invalid', '`before`/`after` must be non-empty to place the comment.');
      }
      const patchReplace = before + tag + after;

      let offset: number | undefined;
      const occurrence = args.occurrence ?? 1;
      if (occurrence > 1) {
        const source = readDocSource(resolveContentDir(config, cwd), normalized.docName);
        if (!source.ok) return fail('not_found', source.error);
        const idx = nthOccurrenceOffset(source.text, patchFind, occurrence);
        if (idx === -1) {
          return fail(
            'not_found',
            `the composed \`before + find + after\` text occurs fewer than ${occurrence} times in "${normalized.docName}".`,
          );
        }
        offset = idx;
      }

      const result = await httpPost(url, '/api/agent-patch', {
        docName: normalized.docName,
        find: patchFind,
        replace: patchReplace,
        ...(offset !== undefined ? { offset } : {}),
        ...agentIdentityFields(identity),
      });
      if (!result.ok) {
        const { code, message } = patchErrorInfo(result, normalized.docName);
        return fail(code, message);
      }
      return textPlusStructured(
        `Comment written into "${normalized.docName}" (${find !== '' ? 'anchored to highlighted text' : 'positional'}): ${inlineExcerpt(args.body, 80)}`,
        { ok: true, tag },
      );
    },
  );
}
