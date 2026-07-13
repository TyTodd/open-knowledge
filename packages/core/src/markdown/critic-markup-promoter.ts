/**
 * CriticMarkup promoter — mdast plugin turning `{++…++}` / `{--…--}` /
 * `{~~…~>…~~}` / `{==…==}` / `{>>…<<}` into first-class critic nodes.
 *
 * Entry point: MDX expression nodes. micromark's MDX tokenizer claims `{…}`
 * in text/flow position before anything else, so every well-formed critic tag
 * arrives as a single `mdxTextExpression` (inline) or `mdxFlowExpression`
 * (whole block) whose `data.sourceRaw` (set by position-slice in the merged
 * post-parse walker) is the byte-exact tag. Riding on the expression nodes
 * gives the scope guards for free: tags inside inline code, fenced code,
 * frontmatter, or math never tokenize as expressions and stay literal bytes.
 * This plugin therefore MUST run after `merged-post-parse-walker`.
 *
 * Tag content is re-parsed as inline markdown through the SAME processor
 * (recursive parse; this plugin no-ops during the inner pass), so
 * `{++**bold** text++}` yields real strong/emphasis/code structure under the
 * critic mark, with all fidelity data (escape marks, source delimiters,
 * entity guards) captured identically to top-level prose. Before promoting,
 * the parsed content is serialized back through the pipeline's own
 * to-markdown handlers and byte-compared with the original content — any
 * mismatch (block content, unsupported inline constructs, serializer
 * escaping) demotes the whole tag to a literal fallback so the document
 * round-trip stays byte-exact.
 *
 * Literal fallbacks (degenerate forms — empty tags, empty-sided
 * substitutions, content the mark representation cannot faithfully hold):
 *   - inline: a text node carrying `data.sourceRaw` (the pipeline's
 *     sourceLiteral mechanism) so the raw bytes re-emit verbatim; multi-line
 *     degenerates protect just the `{` (sourceLiteral cannot hold newlines).
 *   - flow: the node is left as `mdxFlowExpression`, whose existing
 *     jsxComponent-expression path is already byte-exact.
 *   - unclosed openers that never became expressions (`{++oops`) surface in
 *     plain text nodes; a second pass wraps the `{` of each dangling opener
 *     in a sourceLiteral so the serializer does not escape it to `\{`.
 *
 * Substitution `{~~old~>new~~}` promotes to adjacent criticDel(old) +
 * criticAdd(new) with `sub: true` on both; the to-markdown criticDel handler
 * re-fuses the pair into the `{~~…~>…~~}` byte form (see
 * to-markdown-handlers.ts). Adjacent same-type/same-attrs tags
 * (`{++a++}{++b++}`) would be merged by ProseMirror's mark machinery into a
 * single tag on serialize, so the second tag of such a pair is demoted to a
 * literal fallback to preserve bytes.
 */

import type { Paragraph, Parent, PhrasingContent, Root, Text } from 'mdast';
import type { MdxFlowExpression, MdxTextExpression } from 'mdast-util-mdx';
import type { Processor } from 'unified';
import { SKIP, visit } from 'unist-util-visit';
import type { VFile } from 'vfile';
import {
  type CriticTagMatch,
  findCriticOpener,
  matchCriticTag,
  startsWithCriticOpener,
} from './critic-markup-grammar.ts';
import type {
  CriticAddMdast,
  CriticCommentMdast,
  CriticDelMdast,
  CriticHighlightMdast,
} from './mdast-augmentation.ts';
import { createSerializeProcessor, parseMdToMdast } from './pipeline.ts';
import { deriveFragmentPosition } from './promoter-position.ts';
import { toMarkdownHandlers } from './to-markdown-handlers.ts';

type CriticContainerMdast = CriticAddMdast | CriticDelMdast | CriticHighlightMdast;
type CriticContainerType = CriticContainerMdast['type'];

/**
 * Inline content containing these mdast types cannot round-trip faithfully
 * through the PM mark representation (they lose their source form on the
 * PM→mdast leg), so a tag holding them falls back to literal bytes. Nested
 * critic tags surface as mdx*Expression here (the inner parse no-ops this
 * plugin), which also lands them in the literal fallback.
 */
const INNER_CONTENT_DENYLIST: ReadonlySet<string> = new Set([
  'mdxTextExpression',
  'mdxFlowExpression',
  'mdxJsxTextElement',
  'mdxJsxFlowElement',
  'rawMdxFallback',
  'rawMdxFallbackMdast',
  'html',
  'criticAdd',
  'criticDel',
  'criticHighlight',
  'criticComment',
]);

// biome-ignore lint/suspicious/noControlCharactersInRegex: mirrors isValidSourceLiteralRaw's rejection set.
const CONTROL_CHARS_RE = /[\x00-\x1F\x7F]/;

const WS_EDGES_RE = /^(\s*)([\s\S]*?)(\s*)$/;

/** Reentrancy guard: >0 while re-parsing tag content through the same processor. */
let innerParseDepth = 0;

let cachedVerifyProcessor: Processor | null = null;

/**
 * Serialize a single paragraph through the pipeline's real serialize
 * processor (same remark-stringify config + custom handlers as
 * `MarkdownManager.serialize`). Used for the promote-time byte check.
 */
function verifySerializeParagraph(paragraph: Paragraph): string | null {
  cachedVerifyProcessor ??= createSerializeProcessor({ toMarkdownHandlers });
  try {
    const root: Root = { type: 'root', children: [paragraph] };
    return String(cachedVerifyProcessor.stringify(root));
  } catch {
    return null;
  }
}

function containsDenylistedType(node: unknown): boolean {
  if (typeof node !== 'object' || node === null) return false;
  const n = node as { type?: unknown; children?: unknown };
  if (typeof n.type === 'string' && INNER_CONTENT_DENYLIST.has(n.type)) return true;
  if (Array.isArray(n.children)) {
    for (const child of n.children) {
      if (containsDenylistedType(child)) return true;
    }
  }
  return false;
}

/** Recursively drop positions (inner-parse positions are content-relative). */
function stripPositions(node: unknown): void {
  if (typeof node !== 'object' || node === null) return;
  const n = node as { position?: unknown; children?: unknown[] };
  if ('position' in n) delete n.position;
  if (Array.isArray(n.children)) {
    for (const child of n.children) stripPositions(child);
  }
}

/**
 * Parse tag content as inline markdown through the SAME processor and verify
 * that the pipeline's serializer reproduces it byte-exactly. Returns the
 * phrasing children to place under the critic node, or null when the content
 * cannot be faithfully held (caller falls back to literal bytes).
 *
 * Leading/trailing whitespace is preserved as explicit text runs (remark
 * would otherwise trim it off the inner paragraph).
 */
function parseCriticContent(content: string, processor: Processor): PhrasingContent[] | null {
  const edges = WS_EDGES_RE.exec(content);
  if (!edges) return null;
  const [, lead, core, tail] = edges;

  if (core === '') {
    // Whitespace-only content — hold it verbatim under the mark. Newlines
    // cannot ride in a lone PM text run here, so multi-line whitespace
    // content demotes to the literal fallback.
    if (content.includes('\n') || CONTROL_CHARS_RE.test(content)) return null;
    return [{ type: 'text', value: content }];
  }

  let root: Root;
  innerParseDepth += 1;
  try {
    root = parseMdToMdast(core, processor);
  } catch {
    return null;
  } finally {
    innerParseDepth -= 1;
  }

  if (root.children.length !== 1) return null; // block boundary inside the tag
  const paragraph = root.children[0];
  if (paragraph?.type !== 'paragraph') return null;
  if (containsDenylistedType(paragraph)) return null;

  const serialized = verifySerializeParagraph(paragraph);
  if (serialized !== `${core}\n`) return null;

  stripPositions(paragraph);
  const children: PhrasingContent[] = [];
  if (lead) children.push({ type: 'text', value: lead });
  children.push(...paragraph.children);
  if (tail) children.push({ type: 'text', value: tail });
  return children;
}

interface BuildOptions {
  processor: Processor;
  position: MdxTextExpression['position'];
  flow: boolean;
}

/**
 * Build the promoted node(s) for a matched tag, or null when content parsing
 * or the byte check fails. Substitutions yield the [criticDel, criticAdd]
 * pair; everything else yields a single node.
 */
function buildCriticReplacement(
  match: CriticTagMatch,
  opts: BuildOptions,
): PhrasingContent[] | null {
  const { processor, position, flow } = opts;
  const flowData = flow ? { criticFlow: true as const } : {};

  if (match.kind === 'comment') {
    const node: CriticCommentMdast = {
      type: 'criticComment',
      value: match.content,
      data: { ...flowData },
      ...(position ? { position } : {}),
    };
    return [node as unknown as PhrasingContent];
  }

  if (match.kind === 'sub') {
    const oldChildren = parseCriticContent(match.oldContent, processor);
    if (!oldChildren) return null;
    const newChildren = parseCriticContent(match.newContent, processor);
    if (!newChildren) return null;
    const del: CriticDelMdast = {
      type: 'criticDel',
      children: oldChildren,
      data: {
        sub: true,
        criticContent: match.oldContent,
        criticSubNew: match.newContent,
        ...flowData,
      },
      ...(position ? { position } : {}),
    };
    const add: CriticAddMdast = {
      type: 'criticAdd',
      children: newChildren,
      data: {
        sub: true,
        criticContent: match.newContent,
        criticSubConsumed: true,
        ...flowData,
      },
      ...(position ? { position } : {}),
    };
    return [del, add] as unknown as PhrasingContent[];
  }

  const children = parseCriticContent(match.content, processor);
  if (!children) return null;
  const type: CriticContainerType =
    match.kind === 'add' ? 'criticAdd' : match.kind === 'del' ? 'criticDel' : 'criticHighlight';
  const node: CriticContainerMdast = {
    type,
    children,
    data: { criticContent: match.content, ...flowData },
    ...(position ? { position } : {}),
  };
  return [node as unknown as PhrasingContent];
}

/**
 * `{++a++}{++b++}` — two byte-adjacent tags of the same type and same `sub`
 * flag produce PM marks that compare equal, so ProseMirror merges the runs
 * and the serializer would emit one fused `{++ab++}`. Demote the second tag
 * to a literal fallback instead (bytes win over richness).
 */
function conflictsWithPreviousSibling(
  parent: Parent,
  index: number,
  first: PhrasingContent,
): boolean {
  if (index === 0) return false;
  const firstType = (first as { type: string }).type;
  if (firstType !== 'criticAdd' && firstType !== 'criticDel' && firstType !== 'criticHighlight') {
    return false;
  }
  const prev = parent.children[index - 1] as { type?: string; data?: { sub?: boolean } };
  if (prev?.type !== firstType) return false;
  const prevSub = prev.data?.sub === true;
  const curSub = (first as unknown as CriticContainerMdast).data?.sub === true;
  return prevSub === curSub;
}

/**
 * Literal fallback for degenerate inline tags. Single-line raws ride the
 * sourceLiteral mechanism whole (serialize re-emits the exact bytes);
 * multi-line raws protect just the `{` (sourceLiteral rejects control
 * characters) so the serializer cannot escape it to `\{`.
 */
function literalCriticFallback(
  raw: string,
  position: MdxTextExpression['position'],
): PhrasingContent[] {
  if (!CONTROL_CHARS_RE.test(raw)) {
    const literal: Text = {
      type: 'text',
      value: raw,
      data: { sourceRaw: raw },
      ...(position ? { position } : {}),
    };
    return [literal];
  }
  const brace: Text = { type: 'text', value: '{', data: { sourceRaw: '{' } };
  const rest: Text = { type: 'text', value: raw.slice(1) };
  return [brace, rest];
}

function expressionRaw(node: MdxTextExpression | MdxFlowExpression): string {
  const raw = node.data?.sourceRaw;
  if (typeof raw === 'string' && raw.length > 0) return raw;
  return `{${node.value ?? ''}}`;
}

function promoteCriticExpressions(tree: Root, processor: Processor): void {
  visit(tree, (node, index, parent) => {
    if (parent === undefined || index === undefined || index === null) return;

    if (node.type === 'mdxTextExpression') {
      const raw = expressionRaw(node);
      if (!startsWithCriticOpener(raw)) return;
      const match = matchCriticTag(raw);
      let replacement = match
        ? buildCriticReplacement(match, { processor, position: node.position, flow: false })
        : null;
      if (replacement && conflictsWithPreviousSibling(parent as Parent, index, replacement[0])) {
        replacement = null;
      }
      replacement ||= literalCriticFallback(raw, node.position);
      (parent as Parent).children.splice(index, 1, ...(replacement as never[]));
      return [SKIP, index + replacement.length];
    }

    if (node.type === 'mdxFlowExpression') {
      const raw = expressionRaw(node);
      if (!startsWithCriticOpener(raw)) return;
      const match = matchCriticTag(raw);
      if (!match) return; // degenerate flow tag — the expression path is already byte-exact
      const replacement = buildCriticReplacement(match, {
        processor,
        position: node.position,
        flow: true,
      });
      if (!replacement) return; // unrepresentable content — same byte-exact expression path
      const paragraph: Paragraph = {
        type: 'paragraph',
        children: replacement,
        ...(node.position ? { position: node.position } : {}),
      };
      (parent as Parent).children[index] = paragraph as never;
      return [SKIP, index + 1];
    }

    return undefined;
  });
}

/**
 * Second pass: critic openers that never became expressions (unclosed tags,
 * tags broken across blocks) sit in plain text nodes, where the serializer
 * would escape the `{` to `\{`. Wrap each dangling opener's `{` in a
 * sourceLiteral text run so the bytes survive. Text nodes that already carry
 * escape/entity/source data are left alone — their offsets must not shift.
 */
function protectDanglingCriticOpeners(tree: Root, source: string): void {
  visit(tree, 'text', (node: Text, index, parent) => {
    if (parent === undefined || index === undefined || index === null) return;
    const data = node.data;
    if (
      data &&
      (typeof data.sourceRaw === 'string' ||
        (Array.isArray(data.escapedChars) && data.escapedChars.length > 0) ||
        (Array.isArray(data.entityRefSpans) && data.entityRefSpans.length > 0))
    ) {
      return;
    }

    const value = node.value;
    let openerIdx = findCriticOpener(value, 0);
    if (openerIdx === -1) return;

    const replacements: PhrasingContent[] = [];
    let cursor = 0;
    while (openerIdx !== -1) {
      if (openerIdx > cursor) {
        const lead: Text = { type: 'text', value: value.slice(cursor, openerIdx) };
        const pos = deriveFragmentPosition(source, node, cursor, openerIdx);
        if (pos) lead.position = pos;
        replacements.push(lead);
      }
      const brace: Text = { type: 'text', value: '{', data: { sourceRaw: '{' } };
      const bracePos = deriveFragmentPosition(source, node, openerIdx, openerIdx + 1);
      if (bracePos) brace.position = bracePos;
      replacements.push(brace);
      cursor = openerIdx + 1;
      openerIdx = findCriticOpener(value, cursor);
    }
    if (cursor < value.length) {
      const tail: Text = { type: 'text', value: value.slice(cursor) };
      const pos = deriveFragmentPosition(source, node, cursor, value.length);
      if (pos) tail.position = pos;
      replacements.push(tail);
    }

    (parent as { children: PhrasingContent[] }).children.splice(index, 1, ...replacements);
    return [SKIP, index + replacements.length];
  });
}

export function criticMarkupPromoterPlugin(this: Processor) {
  // `this` is the processor being configured — reused for the recursive
  // inner-content parse so tag content flows through the exact same plugin
  // stack (gfm, math, wiki-links, escape/entity guards, fidelity capture).
  const processor = this;
  return (tree: Root, file: VFile) => {
    if (innerParseDepth > 0) return; // no-op during the inner content parse
    const source = typeof file.value === 'string' ? file.value : '';
    if (source && findCriticOpener(source, 0) === -1) return; // fast path
    promoteCriticExpressions(tree, processor);
    protectDanglingCriticOpeners(tree, source);
  };
}
