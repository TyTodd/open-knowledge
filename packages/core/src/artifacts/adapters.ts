// Data-format adapters — parse a data file's text into a structured value the
// renderer consumes, and serialize an edited value back to canonical text for
// write-back. Browser-safe (used by the client broker and by server-side
// ingest validation), so no `node:path`/`node:fs`.

import Papa from 'papaparse';

/** Parsed representation handed to a renderer. Shape depends on the format. */
export type ArtifactData = unknown;

/** Tabular shape produced by the CSV adapter. */
export interface CsvData {
  readonly columns: string[];
  readonly rows: Array<Record<string, unknown>>;
}

export interface DataFormatAdapter {
  /** Lowercased extension without a dot (e.g. `json`). */
  readonly ext: string;
  /** Whether edits can be serialized back to disk (both v1 adapters can). */
  readonly canWriteBack: boolean;
  /** Parse text → structured value. Throws on invalid input. */
  parse(text: string): ArtifactData;
  /** Serialize a value → canonical text (stable formatting for write-back). */
  serialize(value: ArtifactData): string;
}

const jsonAdapter: DataFormatAdapter = {
  ext: 'json',
  canWriteBack: true,
  parse(text: string): ArtifactData {
    // Empty file → null (a fresh data file the renderer can populate).
    if (text.trim() === '') return null;
    return JSON.parse(text);
  },
  serialize(value: ArtifactData): string {
    return `${JSON.stringify(value, null, 2)}\n`;
  },
};

const csvAdapter: DataFormatAdapter = {
  ext: 'csv',
  canWriteBack: true,
  parse(text: string): CsvData {
    const result = Papa.parse<Record<string, unknown>>(text, {
      header: true,
      dynamicTyping: true,
      skipEmptyLines: true,
    });
    if (result.errors.length > 0) {
      const first = result.errors[0];
      throw new Error(`CSV parse error (row ${first.row ?? '?'}): ${first.message}`);
    }
    const columns = result.meta.fields ?? [];
    return { columns, rows: result.data };
  },
  serialize(value: ArtifactData): string {
    const data = value as CsvData;
    const text = Papa.unparse({ fields: data.columns, data: data.rows }, { newline: '\n' });
    return text.endsWith('\n') ? text : `${text}\n`;
  },
};

const ADAPTERS: ReadonlyMap<string, DataFormatAdapter> = new Map([
  [jsonAdapter.ext, jsonAdapter],
  [csvAdapter.ext, csvAdapter],
]);

/** Adapter for a data-file extension (lowercased, no dot), or undefined. */
export function getDataFormatAdapter(ext: string): DataFormatAdapter | undefined {
  return ADAPTERS.get(ext.toLowerCase());
}

/**
 * Validate that `text` parses under the adapter for `ext`. Returns a
 * discriminated result (never throws) for the ingest validate/revert loop.
 */
export function validateArtifactData(
  ext: string,
  text: string,
): { ok: true } | { ok: false; error: string } {
  const adapter = getDataFormatAdapter(ext);
  if (!adapter) return { ok: false, error: `no data adapter for .${ext}` };
  try {
    adapter.parse(text);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err instanceof Error ? err.message : err) };
  }
}
