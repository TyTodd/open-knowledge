/**
 * Unit tests for the five CriticMarkup annotation MCP tools (`suggest`,
 * `comment`, `annotations`, `resolve_suggestion`, `resolve_comment`) —
 * registration metadata, tag construction (incl. context-built finds and
 * occurrence→offset resolution against on-disk source), accept/reject byte
 * transforms, lexical tag-list parsing, and the agent-patch problem+json →
 * agent-message translation.
 *
 * The write path underneath (`/api/agent-patch` / `/api/agent-write-md`) is
 * covered end-to-end by `api-agent-patch.test.ts` etc.; these tests mock
 * `fetch` at the tool boundary, mirroring `resolve-conflict.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { type Config, ConfigSchema } from '../../config/schema.ts';
import type { AgentIdentity } from '../agent-identity.ts';
import { expandLineRemoval, scanCriticTags } from './annotation-shared.ts';
import { register as registerAnnotations } from './annotations.ts';
import { register as registerComment } from './comment.ts';
import { register as registerResolveComment } from './resolve-comment.ts';
import { register as registerResolveSuggestion } from './resolve-suggestion.ts';
import { HOCUSPOCUS_NOT_RUNNING_ERROR, type ServerInstance } from './shared.ts';
import { register as registerSuggest } from './suggest.ts';

interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

interface RegisteredTool {
  name: string;
  config: {
    description?: string;
    annotations?: {
      readOnlyHint?: boolean;
      idempotentHint?: boolean;
      destructiveHint?: boolean;
    };
  };
  handler: (args: Record<string, unknown>) => Promise<ToolResult>;
}

function createCapturingServer() {
  const registrations: RegisteredTool[] = [];
  const server = {
    registerTool(
      name: string,
      config: RegisteredTool['config'],
      handler: RegisteredTool['handler'],
    ) {
      registrations.push({ name, config, handler });
    },
  } as unknown as ServerInstance;
  return { server, registrations };
}

function getTool(registrations: RegisteredTool[], name: string): RegisteredTool {
  const tool = registrations.find((r) => r.name === name);
  expect(tool).toBeDefined();
  return tool as RegisteredTool;
}

const originalFetch = globalThis.fetch;
let tmpDir: string;
const BASE_CONFIG: Config = ConfigSchema.parse({});
const IDENTITY: AgentIdentity = {
  connectionId: 'conn-1',
  displayName: 'Claude Code',
  colorSeed: 'claude',
};

beforeEach(async () => {
  tmpDir = await mkdtemp(resolve(tmpdir(), 'ok-annotation-tools-'));
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await rm(tmpDir, { recursive: true, force: true });
});

function makeDeps(serverUrl: string | undefined, identity?: AgentIdentity) {
  return {
    serverUrl,
    config: BASE_CONFIG,
    resolveCwd: async () => tmpDir,
    ...(identity ? { identityRef: { current: identity } } : {}),
  };
}

/** Write a doc file under the tmp project (content.dir defaults to `.`). */
async function writeDoc(docPath: string, source: string): Promise<void> {
  const abs = resolve(tmpDir, docPath);
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, source, 'utf-8');
}

interface FetchCall {
  input: RequestInfo | URL;
  init?: RequestInit;
}

interface MockResponse {
  status: number;
  body: unknown;
}

/** Queue of responses, consumed in call order (last one repeats). */
function mockFetch(...responses: MockResponse[]): FetchCall[] {
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input, init) => {
    calls.push({ input, init });
    const next = responses[Math.min(calls.length - 1, responses.length - 1)] ?? {
      status: 200,
      body: {},
    };
    return new Response(JSON.stringify(next.body), {
      status: next.status,
      headers: {
        'Content-Type': next.status >= 400 ? 'application/problem+json' : 'application/json',
      },
    });
  }) as typeof fetch;
  return calls;
}

function patchBody(call: FetchCall | undefined): Record<string, unknown> {
  return JSON.parse(String(call?.init?.body)) as Record<string, unknown>;
}

const OK_PATCH: MockResponse = { status: 200, body: { applied: true } };
const NOT_FOUND: MockResponse = {
  status: 404,
  body: {
    type: 'urn:ok:error:target-not-found',
    title: 'Text not found in document.',
    status: 404,
  },
};
const STALE: MockResponse = {
  status: 409,
  body: {
    type: 'urn:ok:error:stale-target',
    title: 'Target text no longer matches at the requested offset.',
    status: 409,
  },
};

// ─── annotation-shared: scanner + geometry ───────────────────────────────────

describe('scanCriticTags', () => {
  test('lists all five constructs with offsets, lines, and inner content', () => {
    const source = [
      'Alpha {++new++} bravo.',
      '',
      'Charlie {--old--} delta {~~from~>to~~}.',
      '',
      '{==term==}{>>define this<<}',
    ].join('\n');
    const tags = scanCriticTags(source);
    expect(tags.map((t) => t.kind)).toEqual([
      'insertion',
      'deletion',
      'substitution',
      'highlight',
      'comment',
    ]);
    const [add, del, sub, highlight, comment] = tags;
    expect(add).toMatchObject({ tag: '{++new++}', text: 'new', offset: 6, line: 1, occurrence: 1 });
    expect(del).toMatchObject({ tag: '{--old--}', text: 'old', line: 3 });
    expect(sub).toMatchObject({ tag: '{~~from~>to~~}', old: 'from', new: 'to', line: 3 });
    expect(highlight).toMatchObject({ tag: '{==term==}', text: 'term', line: 5, offset: 65 });
    expect(comment).toMatchObject({
      tag: '{>>define this<<}',
      text: 'define this',
      line: 5,
      offset: 75,
    });
    // end is exclusive and contiguous with the following pair member
    expect(highlight?.end).toBe(75);
  });

  test('identical tags get 1-based per-tag occurrence indices', () => {
    const tags = scanCriticTags('{--x--} middle {--x--} and {--y--}');
    expect(tags.map((t) => [t.tag, t.occurrence])).toEqual([
      ['{--x--}', 1],
      ['{--x--}', 2],
      ['{--y--}', 1],
    ]);
  });

  test('degenerate and unclosed tags are skipped as literal text', () => {
    // Empty content, empty-sided substitution, unclosed tag: all literal.
    const tags = scanCriticTags('{++++} {~~old~>~~} {--never closed {>>real<<}');
    expect(tags).toHaveLength(1);
    expect(tags[0]).toMatchObject({ kind: 'comment', text: 'real' });
  });
});

describe('expandLineRemoval', () => {
  test('a span alone on its line swallows the line break', () => {
    const source = 'a\n\n{--x--}\nb';
    const span = expandLineRemoval(source, 3, 10);
    expect(source.slice(span.start, span.end)).toBe('\n{--x--}');
  });

  test('an inline span is returned unchanged', () => {
    const source = 'a {--x--} b';
    expect(expandLineRemoval(source, 2, 9)).toEqual({ start: 2, end: 9 });
  });
});

// ─── suggest ─────────────────────────────────────────────────────────────────

describe('suggest MCP tool', () => {
  test('description teaches CriticMarkup constructs + verbatim quoting + direct-edit escape hatch', () => {
    const { server, registrations } = createCapturingServer();
    registerSuggest(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'suggest');
    expect(tool.config.description).toContain('{~~old~>new~~}');
    expect(tool.config.description).toContain('{++text++}');
    expect(tool.config.description).toContain('{--text--}');
    expect(tool.config.description).toContain('VERBATIM');
    expect(tool.config.description).toContain('`edit`');
  });

  test('substitution: wraps the target in {~~find~>replace~~} with a rationale comment', async () => {
    const { server, registrations } = createCapturingServer();
    const calls = mockFetch(OK_PATCH);
    registerSuggest(server, makeDeps('http://localhost:4321', IDENTITY));
    const tool = getTool(registrations, 'suggest');

    const result = await tool.handler({
      doc: 'notes/plan.md',
      suggestions: [{ find: 'Alpha', replace: 'Beta', summary: 'rename' }],
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toBe('http://localhost:4321/api/agent-patch');
    expect(patchBody(calls[0])).toMatchObject({
      docName: 'notes/plan',
      find: 'Alpha',
      replace: '{~~Alpha~>Beta~~}{>>rename<<}',
      summary: 'rename',
      agentName: 'Claude Code',
      agentId: 'conn-1',
    });
    expect(result.isError).toBeUndefined();
    const rows = result.structuredContent?.results as Array<Record<string, unknown>>;
    expect(rows).toEqual([{ ok: true, tag: '{~~Alpha~>Beta~~}{>>rename<<}' }]);
    expect(result.content[0]?.text).toContain('pending review');
  });

  test('deletion (empty replace) becomes {--find--}; context builds the find string', async () => {
    const { server, registrations } = createCapturingServer();
    const calls = mockFetch(OK_PATCH);
    registerSuggest(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'suggest');

    await tool.handler({
      doc: 'notes/plan',
      suggestions: [{ find: 'stale line', replace: '', before: 'keep. ', after: ' End' }],
    });

    expect(patchBody(calls[0])).toMatchObject({
      find: 'keep. stale line End',
      replace: 'keep. {--stale line--} End',
    });
  });

  test('insertion (empty find) anchors on before/after context', async () => {
    const { server, registrations } = createCapturingServer();
    const calls = mockFetch(OK_PATCH);
    registerSuggest(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'suggest');

    const result = await tool.handler({
      doc: 'notes/plan',
      suggestions: [
        { find: '', replace: 'NEW ', before: 'bravo ' },
        { find: '', replace: ' tail', after: '\n## Next' },
      ],
    });

    expect(calls).toHaveLength(2);
    expect(patchBody(calls[0])).toMatchObject({
      find: 'bravo ',
      replace: 'bravo {++NEW ++}',
    });
    expect(patchBody(calls[1])).toMatchObject({
      find: '\n## Next',
      replace: '{++ tail++}\n## Next',
    });
    const rows = result.structuredContent?.results as Array<Record<string, unknown>>;
    expect(rows.every((row) => row.ok === true)).toBe(true);
  });

  test('insertion without before/after fails locally as invalid — no fetch', async () => {
    const { server, registrations } = createCapturingServer();
    const calls = mockFetch(OK_PATCH);
    registerSuggest(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'suggest');

    const result = await tool.handler({
      doc: 'notes/plan',
      suggestions: [{ find: '', replace: 'floating' }],
    });

    expect(calls).toHaveLength(0);
    expect(result.isError).toBe(true);
    const rows = result.structuredContent?.results as Array<Record<string, unknown>>;
    expect(rows[0]).toMatchObject({ ok: false, error: 'invalid' });
  });

  test('content colliding with tag delimiters fails locally as invalid', async () => {
    const { server, registrations } = createCapturingServer();
    const calls = mockFetch(OK_PATCH);
    registerSuggest(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'suggest');

    const result = await tool.handler({
      doc: 'notes/plan',
      suggestions: [{ find: 'uses a~>b arrows', replace: 'safe' }],
    });

    expect(calls).toHaveLength(0);
    const rows = result.structuredContent?.results as Array<Record<string, unknown>>;
    expect(rows[0]).toMatchObject({ ok: false, error: 'invalid' });
    expect(String(rows[0]?.message)).toContain('~>');
  });

  test('occurrence > 1 resolves an offset against the on-disk source', async () => {
    await writeDoc('notes/plan.md', 'target here, then target again');
    const { server, registrations } = createCapturingServer();
    const calls = mockFetch(OK_PATCH);
    registerSuggest(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'suggest');

    await tool.handler({
      doc: 'notes/plan',
      suggestions: [{ find: 'target', replace: 'goal', occurrence: 2 }],
    });

    expect(patchBody(calls[0])).toMatchObject({
      find: 'target',
      replace: '{~~target~>goal~~}',
      offset: 18,
    });
  });

  test('per-item independence: a 404 not_found row does not sink the batch', async () => {
    const { server, registrations } = createCapturingServer();
    const calls = mockFetch(NOT_FOUND, OK_PATCH);
    registerSuggest(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'suggest');

    const result = await tool.handler({
      doc: 'notes/plan',
      suggestions: [
        { find: 'missing', replace: 'x' },
        { find: 'present', replace: 'y' },
      ],
    });

    expect(calls).toHaveLength(2);
    expect(result.isError).toBeUndefined();
    const rows = result.structuredContent?.results as Array<Record<string, unknown>>;
    expect(rows[0]).toMatchObject({ ok: false, error: 'not_found' });
    expect(String(rows[0]?.message)).toContain('VERBATIM');
    expect(rows[1]).toMatchObject({ ok: true, tag: '{~~present~>y~~}' });
    expect(result.content[0]?.text).toContain('1 failed');
  });

  test('no server URL yields the Hocuspocus teaching error', async () => {
    const { server, registrations } = createCapturingServer();
    registerSuggest(server, makeDeps(undefined));
    const tool = getTool(registrations, 'suggest');
    const result = await tool.handler({
      doc: 'notes/plan',
      suggestions: [{ find: 'a', replace: 'b' }],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe(HOCUSPOCUS_NOT_RUNNING_ERROR);
  });
});

// ─── comment ─────────────────────────────────────────────────────────────────

describe('comment MCP tool', () => {
  test('anchored comment wraps the target: {==find==}{>>body<<}', async () => {
    const { server, registrations } = createCapturingServer();
    const calls = mockFetch(OK_PATCH);
    registerComment(server, makeDeps('http://localhost:4321', IDENTITY));
    const tool = getTool(registrations, 'comment');

    const result = await tool.handler({
      doc: 'notes/plan.md',
      body: 'is this still true?',
      find: 'launch in Q3',
    });

    expect(calls[0]?.input).toBe('http://localhost:4321/api/agent-patch');
    expect(patchBody(calls[0])).toMatchObject({
      docName: 'notes/plan',
      find: 'launch in Q3',
      replace: '{==launch in Q3==}{>>is this still true?<<}',
      agentName: 'Claude Code',
    });
    expect(result.structuredContent).toMatchObject({
      ok: true,
      tag: '{==launch in Q3==}{>>is this still true?<<}',
    });
  });

  test('positional comment (before only, no find) inserts a bare tag — the reply idiom', async () => {
    const { server, registrations } = createCapturingServer();
    const calls = mockFetch(OK_PATCH);
    registerComment(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'comment');

    await tool.handler({
      doc: 'notes/plan',
      body: 'agreed',
      before: '{>>should we cut this?<<}',
    });

    expect(patchBody(calls[0])).toMatchObject({
      find: '{>>should we cut this?<<}',
      replace: '{>>should we cut this?<<}{>>agreed<<}',
    });
  });

  test('doc-level comment appends {>>body<<} via /api/agent-write-md', async () => {
    const { server, registrations } = createCapturingServer();
    const calls = mockFetch({ status: 200, body: { ok: true } });
    registerComment(server, makeDeps('http://localhost:4321', IDENTITY));
    const tool = getTool(registrations, 'comment');

    const result = await tool.handler({ doc: 'notes/plan', body: 'overall: looks good' });

    expect(calls[0]?.input).toBe('http://localhost:4321/api/agent-write-md');
    expect(patchBody(calls[0])).toMatchObject({
      docName: 'notes/plan',
      markdown: '{>>overall: looks good<<}',
      position: 'append',
      agentName: 'Claude Code',
    });
    expect(result.structuredContent).toMatchObject({ ok: true, tag: '{>>overall: looks good<<}' });
  });

  test('occurrence > 1 resolves an offset against the on-disk source', async () => {
    await writeDoc('notes/plan.md', 'alpha beta alpha');
    const { server, registrations } = createCapturingServer();
    const calls = mockFetch(OK_PATCH);
    registerComment(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'comment');

    await tool.handler({ doc: 'notes/plan', body: 'note', find: 'alpha', occurrence: 2 });

    expect(patchBody(calls[0])).toMatchObject({
      find: 'alpha',
      replace: '{==alpha==}{>>note<<}',
      offset: 11,
    });
  });

  test('body colliding with the comment closer fails locally as invalid', async () => {
    const { server, registrations } = createCapturingServer();
    const calls = mockFetch(OK_PATCH);
    registerComment(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'comment');

    const result = await tool.handler({ doc: 'notes/plan', body: 'bad <<} bytes' });

    expect(calls).toHaveLength(0);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ ok: false, error: 'invalid' });
  });

  test('404 anchor translates to not_found with re-read guidance', async () => {
    const { server, registrations } = createCapturingServer();
    mockFetch(NOT_FOUND);
    registerComment(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'comment');

    const result = await tool.handler({ doc: 'notes/plan', body: 'note', find: 'gone' });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ ok: false, error: 'not_found' });
    expect(result.content[0]?.text).toContain('VERBATIM');
  });
});

// ─── annotations (read-only) ─────────────────────────────────────────────────

describe('annotations MCP tool', () => {
  test('registers read-only + idempotent hints', () => {
    const { server, registrations } = createCapturingServer();
    registerAnnotations(server, makeDeps(undefined));
    const tool = getTool(registrations, 'annotations');
    expect(tool.config.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true });
  });

  test('lists constructs from the on-disk source with kind/offset/line/occurrence', async () => {
    await writeDoc(
      'notes/plan.md',
      [
        '# Plan',
        '',
        'Ship {~~Q3~>Q4~~}{>>slipped<<} milestone.',
        '',
        'Cut {--the old flow--}.',
        '',
        '{==this term==}{>>define<<}',
        '',
        'Also cut {--the old flow--}.',
      ].join('\n'),
    );
    const { server, registrations } = createCapturingServer();
    registerAnnotations(server, makeDeps(undefined));
    const tool = getTool(registrations, 'annotations');

    const result = await tool.handler({ doc: 'notes/plan' });

    expect(result.isError).toBeUndefined();
    const rows = result.structuredContent?.annotations as Array<Record<string, unknown>>;
    expect(rows.map((row) => row.kind)).toEqual([
      'substitution',
      'comment',
      'deletion',
      'highlight',
      'comment',
      'deletion',
    ]);
    expect(rows[0]).toMatchObject({
      tag: '{~~Q3~>Q4~~}',
      old: 'Q3',
      new: 'Q4',
      line: 3,
      occurrence: 1,
    });
    expect(rows[2]).toMatchObject({ tag: '{--the old flow--}', line: 5, occurrence: 1 });
    expect(rows[5]).toMatchObject({ tag: '{--the old flow--}', line: 9, occurrence: 2 });
    const text = result.content[0]?.text ?? '';
    expect(text).toContain('3 suggestion(s), 2 comment(s)');
    expect(text).toContain('(occurrence 2)');
  });

  test('a clean document reports no annotations', async () => {
    await writeDoc('notes/clean.md', '# Clean\n\nNothing here.');
    const { server, registrations } = createCapturingServer();
    registerAnnotations(server, makeDeps(undefined));
    const tool = getTool(registrations, 'annotations');

    const result = await tool.handler({ doc: 'notes/clean' });
    expect(result.content[0]?.text).toContain('No CriticMarkup annotations');
    expect(result.structuredContent?.annotations).toEqual([]);
  });

  test('missing document is a teaching error', async () => {
    const { server, registrations } = createCapturingServer();
    registerAnnotations(server, makeDeps(undefined));
    const tool = getTool(registrations, 'annotations');
    const result = await tool.handler({ doc: 'nope/missing' });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('not found');
  });
});

// ─── resolve_suggestion ──────────────────────────────────────────────────────

describe('resolve_suggestion MCP tool', () => {
  test('keeps destructiveHint: true', () => {
    const { server, registrations } = createCapturingServer();
    registerResolveSuggestion(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'resolve_suggestion');
    expect(tool.config.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
    expect(tool.config.description).toContain('DESTRUCTIVE');
  });

  test('accept substitution: find = full tag bytes, replace = new side', async () => {
    await writeDoc('notes/plan.md', 'Ship {~~Q3~>Q4~~} milestone.');
    const { server, registrations } = createCapturingServer();
    const calls = mockFetch(OK_PATCH);
    registerResolveSuggestion(server, makeDeps('http://localhost:4321', IDENTITY));
    const tool = getTool(registrations, 'resolve_suggestion');

    const result = await tool.handler({
      doc: 'notes/plan.md',
      match: '{~~Q3~>Q4~~}',
      action: 'accept',
    });

    expect(calls[0]?.input).toBe('http://localhost:4321/api/agent-patch');
    const body = patchBody(calls[0]);
    expect(body).toMatchObject({
      docName: 'notes/plan',
      find: '{~~Q3~>Q4~~}',
      replace: 'Q4',
      agentName: 'Claude Code',
    });
    expect(body.offset).toBeUndefined();
    expect(result.structuredContent?.results).toEqual([{ tag: '{~~Q3~>Q4~~}', ok: true }]);
    expect(result.content[0]?.text).toContain('Re-read');
  });

  test('reject substitution restores the old side; inner-content match works', async () => {
    await writeDoc('notes/plan.md', 'Ship {~~Q3~>Q4~~} milestone.');
    const { server, registrations } = createCapturingServer();
    const calls = mockFetch(OK_PATCH);
    registerResolveSuggestion(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'resolve_suggestion');

    await tool.handler({ doc: 'notes/plan', match: 'Q3~>Q4', action: 'reject' });

    expect(patchBody(calls[0])).toMatchObject({ find: '{~~Q3~>Q4~~}', replace: 'Q3' });
  });

  test('accept insertion keeps the text; reject deletion keeps the text', async () => {
    await writeDoc('notes/plan.md', 'A {++new clause++} and {--doomed text--} here.');
    const { server, registrations } = createCapturingServer();
    const calls = mockFetch(OK_PATCH, OK_PATCH);
    registerResolveSuggestion(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'resolve_suggestion');

    await tool.handler({ doc: 'notes/plan', match: '{++new clause++}', action: 'accept' });
    await tool.handler({ doc: 'notes/plan', match: 'doomed text', action: 'reject' });

    expect(patchBody(calls[0])).toMatchObject({ find: '{++new clause++}', replace: 'new clause' });
    expect(patchBody(calls[1])).toMatchObject({
      find: '{--doomed text--}',
      replace: 'doomed text',
    });
  });

  test('an adjacent {>>rationale<<} comment is swept away with the tag', async () => {
    await writeDoc('notes/plan.md', 'Ship {~~Q3~>Q4~~}{>>slipped<<} milestone.');
    const { server, registrations } = createCapturingServer();
    const calls = mockFetch(OK_PATCH);
    registerResolveSuggestion(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'resolve_suggestion');

    await tool.handler({ doc: 'notes/plan', match: 'Q3~>Q4', action: 'accept' });

    expect(patchBody(calls[0])).toMatchObject({
      find: '{~~Q3~>Q4~~}{>>slipped<<}',
      replace: 'Q4',
    });
  });

  test('a whole-line removal swallows the line break (rejecting an inserted paragraph)', async () => {
    await writeDoc('notes/plan.md', 'Intro.\n\n{++A whole new paragraph.++}\n\nOutro.');
    const { server, registrations } = createCapturingServer();
    const calls = mockFetch(OK_PATCH);
    registerResolveSuggestion(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'resolve_suggestion');

    await tool.handler({
      doc: 'notes/plan',
      match: '{++A whole new paragraph.++}',
      action: 'reject',
    });

    expect(patchBody(calls[0])).toMatchObject({
      find: '\n{++A whole new paragraph.++}',
      replace: '',
    });
  });

  test('occurrence pins one of several identical tags via offset', async () => {
    await writeDoc('notes/plan.md', 'x {--dup--} y {--dup--} z');
    const { server, registrations } = createCapturingServer();
    const calls = mockFetch(OK_PATCH);
    registerResolveSuggestion(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'resolve_suggestion');

    const result = await tool.handler({
      doc: 'notes/plan',
      match: 'dup',
      occurrence: 2,
      action: 'accept',
    });

    expect(patchBody(calls[0])).toMatchObject({ find: '{--dup--}', replace: '', offset: 14 });
    expect(result.content[0]?.text).toContain('2 identical matches');
  });

  test('all: true resolves every suggestion tag, find-only, in document order', async () => {
    await writeDoc(
      'notes/plan.md',
      'A {++one++} b {--two--} c {~~three~>3~~}{>>why<<} d {==hl==}{>>keep me<<}.',
    );
    const { server, registrations } = createCapturingServer();
    const calls = mockFetch(OK_PATCH);
    registerResolveSuggestion(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'resolve_suggestion');

    const result = await tool.handler({ doc: 'notes/plan', all: true, action: 'accept' });

    expect(calls).toHaveLength(3); // highlight/comment pair untouched
    expect(patchBody(calls[0])).toMatchObject({ find: '{++one++}', replace: 'one' });
    expect(patchBody(calls[1])).toMatchObject({ find: '{--two--}', replace: '' });
    expect(patchBody(calls[2])).toMatchObject({
      find: '{~~three~>3~~}{>>why<<}',
      replace: '3',
    });
    for (const call of calls) expect(patchBody(call).offset).toBeUndefined();
    expect(result.content[0]?.text).toContain('Accepted 3 suggestion(s)');
  });

  test('no matching tag is a teaching error pointing at `annotations`', async () => {
    await writeDoc('notes/plan.md', 'Nothing pending here.');
    const { server, registrations } = createCapturingServer();
    const calls = mockFetch(OK_PATCH);
    registerResolveSuggestion(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'resolve_suggestion');

    const result = await tool.handler({ doc: 'notes/plan', match: 'ghost', action: 'accept' });

    expect(calls).toHaveLength(0);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('annotations');
  });

  test('requires exactly one of match / all', async () => {
    const { server, registrations } = createCapturingServer();
    registerResolveSuggestion(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'resolve_suggestion');
    const neither = await tool.handler({ doc: 'notes/plan', action: 'accept' });
    expect(neither.isError).toBe(true);
    const both = await tool.handler({ doc: 'notes/plan', match: 'x', all: true, action: 'accept' });
    expect(both.isError).toBe(true);
  });

  test('409 stale translates to a re-read message', async () => {
    await writeDoc('notes/plan.md', 'Ship {~~Q3~>Q4~~} milestone.');
    const { server, registrations } = createCapturingServer();
    mockFetch(STALE);
    registerResolveSuggestion(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'resolve_suggestion');

    const result = await tool.handler({ doc: 'notes/plan', match: 'Q3~>Q4', action: 'accept' });

    expect(result.isError).toBe(true);
    const rows = result.structuredContent?.results as Array<Record<string, unknown>>;
    expect(rows[0]).toMatchObject({ tag: '{~~Q3~>Q4~~}', ok: false, error: 'stale' });
    expect(result.content[0]?.text).toContain('Re-read');
  });
});

// ─── resolve_comment ─────────────────────────────────────────────────────────

describe('resolve_comment MCP tool', () => {
  test('is not marked destructive (versioned, content-preserving removal)', () => {
    const { server, registrations } = createCapturingServer();
    registerResolveComment(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'resolve_comment');
    expect(tool.config.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    });
  });

  test('an anchored pair is unwrapped: highlight + comment removed, highlighted text kept', async () => {
    await writeDoc('notes/plan.md', 'The {==launch date==}{>>confirm with legal<<} is set.');
    const { server, registrations } = createCapturingServer();
    const calls = mockFetch(OK_PATCH);
    registerResolveComment(server, makeDeps('http://localhost:4321', IDENTITY));
    const tool = getTool(registrations, 'resolve_comment');

    const result = await tool.handler({ doc: 'notes/plan.md', match: 'confirm with legal' });

    expect(patchBody(calls[0])).toMatchObject({
      docName: 'notes/plan',
      find: '{==launch date==}{>>confirm with legal<<}',
      replace: 'launch date',
      agentName: 'Claude Code',
    });
    expect(result.structuredContent?.results).toEqual([
      { tag: '{>>confirm with legal<<}', ok: true },
    ]);
  });

  test('a bare comment on its own paragraph takes its line break with it', async () => {
    await writeDoc('notes/plan.md', 'Body text.\n\n{>>overall: looks good<<}\n');
    const { server, registrations } = createCapturingServer();
    const calls = mockFetch(OK_PATCH);
    registerResolveComment(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'resolve_comment');

    await tool.handler({ doc: 'notes/plan', match: '{>>overall: looks good<<}' });

    expect(patchBody(calls[0])).toMatchObject({
      find: '\n{>>overall: looks good<<}',
      replace: '',
    });
  });

  test('occurrence pins one of several identical comments via offset', async () => {
    await writeDoc('notes/plan.md', 'a {>>todo<<} b {>>todo<<} c');
    const { server, registrations } = createCapturingServer();
    const calls = mockFetch(OK_PATCH);
    registerResolveComment(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'resolve_comment');

    await tool.handler({ doc: 'notes/plan', match: 'todo', occurrence: 2 });

    expect(patchBody(calls[0])).toMatchObject({ find: '{>>todo<<}', replace: '', offset: 15 });
  });

  test('all: true removes standalone comments but skips suggestion rationales', async () => {
    await writeDoc(
      'notes/plan.md',
      'A {~~x~>y~~}{>>rationale<<} b {>>standalone<<} c {==hl==}{>>anchored<<}.',
    );
    const { server, registrations } = createCapturingServer();
    const calls = mockFetch(OK_PATCH);
    registerResolveComment(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'resolve_comment');

    const result = await tool.handler({ doc: 'notes/plan', all: true });

    expect(calls).toHaveLength(2);
    expect(patchBody(calls[0])).toMatchObject({ find: '{>>standalone<<}', replace: '' });
    expect(patchBody(calls[1])).toMatchObject({
      find: '{==hl==}{>>anchored<<}',
      replace: 'hl',
    });
    expect(result.content[0]?.text).toContain('1 suggestion rationale(s) skipped');
  });

  test('requires exactly one of match / all', async () => {
    const { server, registrations } = createCapturingServer();
    registerResolveComment(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'resolve_comment');
    const neither = await tool.handler({ doc: 'notes/plan' });
    expect(neither.isError).toBe(true);
    expect(neither.content[0]?.text).toContain('EXACTLY ONE');
  });

  test('no matching comment is a teaching error pointing at `annotations`', async () => {
    await writeDoc('notes/plan.md', 'No comments here.');
    const { server, registrations } = createCapturingServer();
    const calls = mockFetch(OK_PATCH);
    registerResolveComment(server, makeDeps('http://localhost:4321'));
    const tool = getTool(registrations, 'resolve_comment');

    const result = await tool.handler({ doc: 'notes/plan', match: 'ghost' });

    expect(calls).toHaveLength(0);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('annotations');
  });
});
