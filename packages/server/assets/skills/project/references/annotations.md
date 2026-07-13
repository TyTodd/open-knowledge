# Suggestions & comments — depth

(Core carries the MUSTs: the suggest-vs-edit decision, verbatim targets, one-block tags, small bursts. This file carries the full grammar, placement rules, and the review lifecycle.)

## The five constructs

Suggestions and comments live IN the markdown source as CriticMarkup tags — no sidecar files, no separate review system. The editor renders them natively.

| Construct | Syntax | Meaning |
| --- | --- | --- |
| Insertion | `{++new text++}` | Propose adding text |
| Deletion | `{--old text--}` | Propose removing text |
| Substitution | `{~~old~>new~~}` | Propose replacing `old` with `new` — **prefer this for replacements** over a deletion + insertion pair (one reviewable unit, one ✓) |
| Comment | `{>>note<<}` | Review note; placed immediately after a suggestion tag it reads as that suggestion's rationale |
| Anchored comment | `{==exact text==}{>>note<<}` | Comment attached to highlighted text — the pair is one unit; the highlighted text must be quoted verbatim |

## Authoring rules

- **Quote targets VERBATIM.** The text inside `{--…--}`, the old side of `{~~old~>new~~}`, and the text inside `{==…==}` must match the document's markdown source byte-for-byte — read it first with `exec("cat <path>")`. Paraphrased targets produce suggestions that propose the wrong change.
- **One block per tag.** A tag opens and closes within a single paragraph / list item / heading — never spanning a paragraph break. To propose changes across several blocks, write one tag per block.
- **Off-limits zones.** Never place tags inside code fences, inline code spans, YAML frontmatter, or math. The tag delimiters would land as literal text (or corrupt the block). For a frontmatter change, use `edit({ document: { path, frontmatter } })` directly — or flag it in a doc-level `{>>…<<}` if it needs review first.
- **Never nest tags.** A tag inside another tag is not a valid construct and will not render as one.
- **Rationale rides with the suggestion.** Put the WHY in a `{>>…<<}` immediately after the suggestion tag (the `suggest` tool's `summary` field does this for you). A reviewer facing bare red/green with no rationale can only guess.
- **Small, reviewable bursts.** A handful of suggestions per doc per turn — not a wall of red. Each pending tag is a decision you're asking a human to make; batch related ones, don't flood.

## Review lifecycle

- **In the editor** the human sees the diff inline — insertions green (editable), deletions red (read-only) — with ✓/✗ controls on each. **Accept (✓)** applies the proposed change and strips the tags; **reject (✗)** restores the original text and strips the tags. Comments render as margin/inline notes until resolved.
- **From MCP**, `annotations` lists every pending construct in a doc (exact tag bytes + `offset`/`line`/`occurrence` — the addressing handles), and `resolve_suggestion` / `resolve_comment` accept/reject programmatically. **Accept applies the change IMMEDIATELY — treat resolving as destructive.** Resolving is the human's call by default; only resolve when the user asked you to, or delegated review to you. A `{>>rationale<<}` sitting immediately after a suggestion tag is swept away with it.
- Resolved writes go through the same attributed, versioned path as `edit`, so a resolved comment is recoverable via `history`. After any resolve, re-read the doc before composing further edits — offsets have shifted.

## Structured tools vs hand-written tags

Two equally valid ways to author the tags:

- **The structured tools** — `suggest` (builds `{~~…~>…~~}` / `{--…--}` / `{++…++}` + rationale from find/replace pairs), `comment` (anchored, positional, or doc-level notes; reply to a comment by passing its tag bytes as `before`). They guarantee well-formed tags and unambiguous targeting (`before`/`after` context + `occurrence` for duplicated text), and return the exact tag bytes for later `resolve_*` calls. Default to them for a review pass or anything multi-item.
- **Hand-writing via `edit`** — fine when you're already editing nearby text and dropping in a tag is the natural move. Same rules apply: verbatim targets, one block, no off-limits zones, rationale comment after the tag.

Either way the result is identical markdown — a human in the editor and `annotations` see no difference.
