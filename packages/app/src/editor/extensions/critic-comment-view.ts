/**
 * App-side criticComment atom — extends core's `CriticCommentNode` with a
 * plain-DOM NodeView rendering an INVISIBLE zero-width marker. The atom
 * stays real doc content (selection/serialization see it; the compose flow
 * inserts it), but the doc shows only the paired `{==highlight==}` styling —
 * comments read and resolve in the doc panel's Comments tab
 * (CriticCommentsPanel), which CriticCommentLayer navigates to on highlight
 * clicks. The comment text lives in the `text` attr (never inline prose).
 *
 * Plain-DOM NodeView (not React) mirrors the imperative precedents
 * (BlockDragHandle, TableInsertControls): the atom is a leaf with no
 * interactive subtree. The `data-critic-comment` attribute mirrors core's
 * renderHTML shape so click delegation, tests, and CSS hooks are identical
 * whether the NodeView or the raw renderHTML produced the DOM (clipboard
 * HTML, tests); `.critic-comment` is collapsed to zero width in globals.css.
 */

import { CriticCommentNode } from '@inkeep/open-knowledge-core';

export const CriticComment = CriticCommentNode.extend({
  addNodeView() {
    return ({ node }) => {
      const dom = document.createElement('span');
      dom.className = 'critic-comment';
      // Invisible inline anchor — nothing to read or interact with here.
      dom.setAttribute('aria-hidden', 'true');
      dom.setAttribute('data-critic-comment', String(node.attrs.text ?? ''));
      return {
        dom,
        update: (updated) => {
          if (updated.type.name !== node.type.name) return false;
          dom.setAttribute('data-critic-comment', String(updated.attrs.text ?? ''));
          return true;
        },
      };
    };
  },
});
