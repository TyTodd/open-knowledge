/**
 * Minimal, dependency-free RFC 6902 JSON-Patch applier for the artifacts
 * bridge. A renderer emits patch ops (`ok.patch(ops)`); the parent broker
 * applies them to the parsed data value before re-serializing to the data
 * file. Supports `add` / `remove` / `replace` / `move` / `copy` / `test`.
 *
 * Operates on a structuredClone of the input so the caller's value is never
 * mutated in place. Throws on a malformed op or a path that doesn't resolve —
 * the broker maps that to an `ok.onError` notice and skips the write.
 */

export interface JsonPatchOp {
  op: 'add' | 'remove' | 'replace' | 'move' | 'copy' | 'test';
  path: string;
  from?: string;
  value?: unknown;
}

/** Decode one JSON Pointer reference token (`~1`→`/`, `~0`→`~`). */
function decodeToken(token: string): string {
  return token.replace(/~1/g, '/').replace(/~0/g, '~');
}

/** Split a JSON Pointer into decoded tokens. '' → [] (whole document). */
function parsePointer(pointer: string): string[] {
  if (pointer === '') return [];
  if (pointer[0] !== '/') throw new Error(`Invalid JSON Pointer: ${pointer}`);
  return pointer.slice(1).split('/').map(decodeToken);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Navigate to the parent container of `tokens`, returning it + the last key. */
function resolveParent(
  root: unknown,
  tokens: string[],
): { parent: unknown[] | Record<string, unknown>; key: string } {
  let node: unknown = root;
  for (let i = 0; i < tokens.length - 1; i++) {
    const key = tokens[i];
    if (Array.isArray(node)) node = node[Number(key)];
    else if (isRecord(node)) node = node[key];
    else throw new Error(`JSON Pointer path does not resolve at "${key}"`);
  }
  if (!Array.isArray(node) && !isRecord(node)) {
    throw new Error('JSON Pointer parent is not a container');
  }
  return { parent: node, key: tokens[tokens.length - 1] };
}

function getAt(root: unknown, pointer: string): unknown {
  const tokens = parsePointer(pointer);
  let node: unknown = root;
  for (const token of tokens) {
    if (Array.isArray(node)) node = node[Number(token)];
    else if (isRecord(node)) node = node[token];
    else throw new Error(`JSON Pointer path does not resolve at "${token}"`);
  }
  return node;
}

function setAt(root: unknown, pointer: string, value: unknown, insert: boolean): unknown {
  const tokens = parsePointer(pointer);
  if (tokens.length === 0) return value; // replace whole document
  const { parent, key } = resolveParent(root, tokens);
  if (Array.isArray(parent)) {
    const idx = key === '-' ? parent.length : Number(key);
    if (Number.isNaN(idx)) throw new Error(`Invalid array index "${key}"`);
    if (insert) parent.splice(idx, 0, value);
    else parent[idx] = value;
  } else {
    parent[key] = value;
  }
  return root;
}

function removeAt(root: unknown, pointer: string): unknown {
  const tokens = parsePointer(pointer);
  if (tokens.length === 0) throw new Error('Cannot remove the whole document');
  const { parent, key } = resolveParent(root, tokens);
  if (Array.isArray(parent)) {
    const idx = Number(key);
    if (Number.isNaN(idx) || idx < 0 || idx >= parent.length) {
      throw new Error(`Array index out of range for remove: "${key}"`);
    }
    parent.splice(idx, 1);
  } else {
    delete parent[key];
  }
  return root;
}

/** Apply an ordered list of JSON-Patch ops to `doc`, returning a new value. */
export function applyJsonPatch(doc: unknown, ops: readonly JsonPatchOp[]): unknown {
  let root: unknown = structuredClone(doc);
  for (const op of ops) {
    switch (op.op) {
      case 'add':
        root = setAt(root, op.path, op.value, true);
        break;
      case 'replace':
        root = setAt(root, op.path, op.value, false);
        break;
      case 'remove':
        root = removeAt(root, op.path);
        break;
      case 'move': {
        if (op.from === undefined) throw new Error('move op requires "from"');
        const moved = getAt(root, op.from);
        root = removeAt(root, op.from);
        root = setAt(root, op.path, moved, true);
        break;
      }
      case 'copy': {
        if (op.from === undefined) throw new Error('copy op requires "from"');
        const copied = structuredClone(getAt(root, op.from));
        root = setAt(root, op.path, copied, true);
        break;
      }
      case 'test': {
        const actual = getAt(root, op.path);
        if (JSON.stringify(actual) !== JSON.stringify(op.value)) {
          throw new Error(`test op failed at ${op.path}`);
        }
        break;
      }
      default:
        throw new Error(`Unsupported JSON-Patch op: ${(op as { op: string }).op}`);
    }
  }
  return root;
}

/** Validate that `value` is a well-formed JSON-Patch op array. */
export function isJsonPatchOps(value: unknown): value is JsonPatchOp[] {
  if (!Array.isArray(value)) return false;
  return value.every(
    (op) =>
      isRecord(op) &&
      typeof op.op === 'string' &&
      typeof op.path === 'string' &&
      ['add', 'remove', 'replace', 'move', 'copy', 'test'].includes(op.op),
  );
}
