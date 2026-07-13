/**
 * CriticMarkup PM schema — first-class review syntax in the editor.
 *
 * Source forms (see `../markdown/critic-markup-grammar.ts`):
 *   `{++text++}`      → criticAdd mark        (pending insertion)
 *   `{--text--}`      → criticDel mark        (pending deletion)
 *   `{==text==}`      → criticHighlight mark  (highlighted range)
 *   `{>>text<<}`      → criticComment atom    (reviewer note, text in attr)
 *   `{~~old~>new~~}`  → criticDel("old") + criticAdd("new"), both `sub: true`
 *
 * Marks carry markdown-formatted content (bold/code/links inside a tag parse
 * as real inline structure under the mark). The comment is an inline ATOM
 * node — its text lives in the `text` attr so it never renders as prose.
 *
 * Priority 701 is load-bearing: it must outrank @tiptap/extension-code
 * (priority 700) so the critic marks take the LOWEST schema rank. ProseMirror
 * sorts each node's mark array by rank, and the patched
 * remark-prosemirror serializer peels shared marks outside-in starting from
 * the first mark — a critic mark must therefore rank before code/strong/
 * emphasis so `{++**bold**++}` regroups as criticAdd(strong(…)), emitting
 * `{++**bold**++}` and not `**{++bold++}**`. Ranking before `code` also keeps
 * the code markHandler (which flattens children to a text-only inlineCode)
 * from swallowing the critic wrapper on `{++`code`++}`.
 *
 * Inclusivity:
 *   criticAdd  inclusive:true  — typing at the end of a pending insertion
 *                                extends the suggestion (the natural editing
 *                                gesture while drafting an addition).
 *   criticDel  inclusive:false — deleted ranges are frozen evidence; typing
 *                                at their edge must not grow them.
 *   criticHighlight inclusive:false — highlights are anchors for comments;
 *                                trailing typed input stays outside.
 *
 * `excludes: ''` everywhere — critic marks coexist with formatting marks and
 * with each other (mirrors `comment` / `sourceLiteral` precedent).
 *
 * Styling hooks: `data-critic-add` / `data-critic-del` / `data-critic-highlight`
 * / `data-critic-comment` (+ `data-critic-sub` on substitution halves) so the
 * app CSS layer can theme without touching the schema.
 */

import { Mark, Node } from '@tiptap/core';

/**
 * Must beat @tiptap/extension-code's 700 so critic marks rank first in
 * PM mark arrays (see module docs above).
 */
const CRITIC_MARK_PRIORITY = 701;

/** Shared `sub` attribute definition for the substitution halves. */
function subAttribute() {
  return {
    sub: {
      default: false,
      parseHTML: (element: HTMLElement) => element.getAttribute('data-critic-sub') === 'true',
      renderHTML: (attrs: { sub?: boolean }) =>
        attrs.sub === true ? { 'data-critic-sub': 'true' } : {},
    },
  };
}

export const CriticAddMark = Mark.create({
  name: 'criticAdd',
  priority: CRITIC_MARK_PRIORITY,
  excludes: '',
  inclusive: true,

  addAttributes() {
    return subAttribute();
  },

  parseHTML() {
    return [{ tag: 'span[data-critic-add]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['span', { 'data-critic-add': '', class: 'critic-add', ...HTMLAttributes }, 0];
  },
});

export const CriticDelMark = Mark.create({
  name: 'criticDel',
  priority: CRITIC_MARK_PRIORITY,
  excludes: '',
  inclusive: false,

  addAttributes() {
    return subAttribute();
  },

  parseHTML() {
    return [{ tag: 'span[data-critic-del]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['span', { 'data-critic-del': '', class: 'critic-del', ...HTMLAttributes }, 0];
  },
});

export const CriticHighlightMark = Mark.create({
  name: 'criticHighlight',
  priority: CRITIC_MARK_PRIORITY,
  excludes: '',
  inclusive: false,

  parseHTML() {
    return [{ tag: 'span[data-critic-highlight]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'span',
      { 'data-critic-highlight': '', class: 'critic-highlight', ...HTMLAttributes },
      0,
    ];
  },
});

export const CriticCommentNode = Node.create({
  name: 'criticComment',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  // Above StarterKit defaults so the parseHTML rule registers first —
  // mirrors the `tag` / `wikiLink` inline-atom precedent.
  priority: 60,

  addAttributes() {
    return {
      // Raw comment bytes between `{>>` and `<<}` — kept verbatim (comments
      // are reviewer notes, not markdown-rendered prose).
      text: {
        default: '',
        parseHTML: (element: HTMLElement) => element.getAttribute('data-critic-comment') ?? '',
        renderHTML: (attrs: { text?: string }) => ({
          'data-critic-comment': String(attrs.text ?? ''),
        }),
      },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'span[data-critic-comment]',
        getAttrs: (node) => {
          if (typeof node === 'string') return false;
          return { text: node.getAttribute('data-critic-comment') ?? '' };
        },
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    // Atom with no content hole — the comment text is deliberately NOT
    // rendered as prose. The app layer styles the marker (e.g. a bubble
    // icon) off `data-critic-comment` / the class.
    return [
      'span',
      {
        ...HTMLAttributes,
        'data-critic-comment': String(node.attrs.text ?? ''),
        class: 'critic-comment',
      },
    ];
  },
});
