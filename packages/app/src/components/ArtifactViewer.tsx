/**
 * Renders a mapped data file (`.json`/`.csv`) through its custom renderer with
 * two-way sync.
 *
 * The data file is bound as a standalone `Y.Text('source')` CRDT doc
 * (`__artifactdata__/<path>`) — a bridgeless provider (NOT `ProviderPool`, which
 * would attach the markdown observer bridge). The renderer HTML runs in a
 * null-origin sandboxed iframe under a no-network CSP; this component is the
 * broker between the two:
 *
 *   Y.Text change → parse via the format adapter → postMessage the data in.
 *   renderer edit (JSON-Patch / setData) → apply → serialize → splice Y.Text
 *     (→ persisted to disk by the server, → external edits round-trip back).
 *   renderer fs calls (read/write/list) → fulfilled against the HTTP API.
 *
 * JSX/TSX renderers need vendored React inside the iframe (a later slice); until
 * then they show a placeholder. HTML renderers work end-to-end.
 */

import { HocuspocusProvider } from '@hocuspocus/provider';
import {
  artifactDataDocName,
  getDataFormatAdapter,
  isTranspiledRenderer,
} from '@inkeep/open-knowledge-core';
import { Trans } from '@lingui/react/macro';
import { useTheme } from 'next-themes';
import { useEffect, useRef, useState } from 'react';
import * as Y from 'yjs';
import { replaceYText } from '@/components/MermaidDocEditor';
import { Button } from '@/components/ui/button';
import { useDocumentContext } from '@/editor/DocumentContext';
import {
  type ArtifactTheme,
  buildArtifactDataMessage,
  buildArtifactErrorMessage,
  buildArtifactFsResponseMessage,
  buildArtifactIframeHeader,
  buildArtifactModuleIframeHeader,
  buildArtifactThemeMessage,
  parseArtifactFsRequestMessage,
  parseArtifactPatchMessage,
  parseArtifactSetDataMessage,
} from '@/editor/extensions/artifact-iframe-header';
import { buildAuthToken } from '@/lib/auth-token';
import { applyJsonPatch, isJsonPatchOps } from '@/lib/json-patch';
import { useServerInstanceId } from '@/lib/server-instance-store';

/** Edits made in the renderer carry this origin so they can be told apart from
 *  external (disk/agent) edits when echoed back to the iframe. */
const ARTIFACT_RENDERER_EDIT_ORIGIN = Symbol('artifact-renderer-edit');

interface ArtifactViewerProps {
  assetPath: string;
  /** Renderer path relative to `.ok/artifacts` (from the manifest). */
  rendererPath: string;
}

function extOf(path: string): string {
  const lastDot = path.lastIndexOf('.');
  return lastDot < 0 ? '' : path.slice(lastDot + 1).toLowerCase();
}

/** Bind a standalone (bridgeless) provider to the artifact-data doc and observe
 *  its `Y.Text('source')`. Returns the live source string + the Y.Text handle. */
function useArtifactDataText(assetPath: string): { ytext: Y.Text | null; source: string } {
  const { collabUrl } = useDocumentContext();
  const serverInstanceId = useServerInstanceId();
  const [ytext, setYtext] = useState<Y.Text | null>(null);
  const [source, setSource] = useState('');

  useEffect(() => {
    if (collabUrl === null) return;
    const docName = artifactDataDocName(assetPath);
    const ydoc = new Y.Doc();
    const provider = new HocuspocusProvider({
      url: collabUrl,
      name: docName,
      document: ydoc,
      token: buildAuthToken(null, serverInstanceId, null),
      onClose: ({ event }) =>
        console.warn(`[artifact-viewer] ${docName} closed`, event.code, event.reason),
    });
    const text = ydoc.getText('source');
    setYtext(text);
    const sync = () => setSource(text.toString());
    text.observe(sync);
    sync();
    return () => {
      text.unobserve(sync);
      provider.destroy();
      ydoc.destroy();
      setYtext(null);
    };
  }, [assetPath, collabUrl, serverInstanceId]);

  return { ytext, source };
}

/** Fulfil a renderer filesystem request against the HTTP API. */
async function fulfilFsRequest(
  op: 'read' | 'write' | 'list',
  path: string | undefined,
  content: string | undefined,
): Promise<unknown> {
  if (op === 'read') {
    const res = await fetch(`/api/asset-text?path=${encodeURIComponent(path ?? '')}`);
    if (!res.ok) throw new Error(`read failed (${res.status})`);
    return res.text();
  }
  if (op === 'write') {
    const res = await fetch('/api/artifacts/write', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, content }),
    });
    if (!res.ok) throw new Error(`write failed (${res.status})`);
    return true;
  }
  // list
  const res = await fetch('/api/documents');
  if (!res.ok) throw new Error(`list failed (${res.status})`);
  const body = (await res.json()) as unknown;
  const entries = Array.isArray(body)
    ? body
    : ((body as { entries?: unknown[]; documents?: unknown[] }).entries ??
      (body as { documents?: unknown[] }).documents ??
      []);
  return (entries as unknown[])
    .map((e) => (e && typeof e === 'object' ? (e as { path?: string }).path : undefined))
    .filter((p): p is string => typeof p === 'string');
}

export function ArtifactViewer({ assetPath, rendererPath }: ArtifactViewerProps) {
  const { ytext, source } = useArtifactDataText(assetPath);
  const { resolvedTheme } = useTheme();
  const theme: ArtifactTheme = resolvedTheme === 'dark' ? 'dark' : 'light';
  const frameRef = useRef<HTMLIFrameElement>(null);
  const dataExt = extOf(assetPath);

  const [rendererHtml, setRendererHtml] = useState<string | null>(null);
  const [rendererError, setRendererError] = useState<string | null>(null);
  const isModuleRenderer = isTranspiledRenderer(rendererPath);
  const [showRaw, setShowRaw] = useState(false);
  const [frameReady, setFrameReady] = useState(false);

  // Parse the current source into the structured value the renderer consumes.
  // Plain compute (no useMemo — the React Compiler memoizes on source/dataExt).
  const parsed: { value: unknown; error: string | null } = (() => {
    const adapter = getDataFormatAdapter(dataExt);
    if (!adapter) return { value: null, error: `No adapter for .${dataExt}` };
    try {
      return { value: adapter.parse(source), error: null };
    } catch (e) {
      return { value: null, error: e instanceof Error ? e.message : String(e) };
    }
  })();

  // Latest value in a ref so the message handler applies patches against current
  // state without re-subscribing on every change. Written in an effect, never
  // during render (the React Compiler forbids ref writes in render).
  const valueRef = useRef<unknown>(parsed.value);
  useEffect(() => {
    valueRef.current = parsed.value;
  }, [parsed.value]);

  // Fetch the renderer source — raw HTML for html renderers, transpiled JS
  // (kind:'module') for jsx/tsx. Same endpoint; the viewer branches on the
  // renderer extension when building the srcDoc below.
  useEffect(() => {
    let cancelled = false;
    setRendererError(null);
    (async () => {
      try {
        const res = await fetch(`/api/artifact-renderer?path=${encodeURIComponent(rendererPath)}`);
        if (!res.ok) {
          if (!cancelled) setRendererError(`renderer fetch failed (${res.status})`);
          return;
        }
        const html = await res.text();
        if (!cancelled) setRendererHtml(html);
      } catch (e) {
        if (!cancelled) setRendererError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [rendererPath]);

  // Absolute URL for the vendored React bundle — the null-origin iframe cannot
  // use relative URLs, so the import map / CSP need an explicit origin. Desktop
  // serves the API from a dedicated origin; web is same-origin.
  const apiOrigin =
    (typeof window !== 'undefined' && window.okDesktop?.config?.apiOrigin) ||
    (typeof window !== 'undefined' ? window.location.origin : '');
  const reactRuntimeUrl = `${apiOrigin}/api/artifacts/vendor/react-runtime.js`;

  // Theme is baked into the header at build time; a live toggle also re-skins
  // via postMessage below, so a rebuild (iframe reload) on theme change is fine.
  // JSX/TSX renderers get the import-map + React mount shim; HTML is inlined.
  const srcDoc =
    rendererHtml === null
      ? null
      : isModuleRenderer
        ? buildArtifactModuleIframeHeader(theme, reactRuntimeUrl, rendererHtml)
        : buildArtifactIframeHeader(theme) + rendererHtml;

  // Reset the "loaded" flag whenever the iframe is unmounted (raw view, load
  // error, or still loading). Without this, toggling Raw → Rendered remounts a
  // fresh iframe while `frameReady` stays `true`, so the data-push effect below
  // never re-fires and the new iframe renders empty.
  const iframeShown = !showRaw && rendererError === null && srcDoc !== null;
  useEffect(() => {
    if (!iframeShown) setFrameReady(false);
  }, [iframeShown]);

  // Push data into the iframe on ready + whenever the parsed value changes.
  useEffect(() => {
    if (!frameReady || parsed.error !== null) return;
    frameRef.current?.contentWindow?.postMessage(
      buildArtifactDataMessage(parsed.value, {
        origin: 'external',
        path: assetPath,
        format: dataExt,
      }),
      '*',
    );
  }, [frameReady, parsed.value, parsed.error, assetPath, dataExt]);

  // Surface a data parse error into the renderer too.
  useEffect(() => {
    if (!frameReady || parsed.error === null) return;
    frameRef.current?.contentWindow?.postMessage(buildArtifactErrorMessage(parsed.error), '*');
  }, [frameReady, parsed.error]);

  // Re-skin on theme toggle without a srcDoc rebuild.
  useEffect(() => {
    if (!frameReady) return;
    frameRef.current?.contentWindow?.postMessage(buildArtifactThemeMessage(theme), '*');
  }, [frameReady, theme]);

  // Broker inbound renderer messages: edits (patch/setData) + fs requests.
  useEffect(() => {
    function onMessage(e: MessageEvent) {
      if (e.source !== frameRef.current?.contentWindow) return;

      const ops = parseArtifactPatchMessage(e.data);
      if (ops !== null) {
        if (!ytext) return;
        const adapter = getDataFormatAdapter(dataExt);
        if (!adapter) return;
        if (!isJsonPatchOps(ops)) {
          frameRef.current?.contentWindow?.postMessage(
            buildArtifactErrorMessage('invalid patch ops'),
            '*',
          );
          return;
        }
        try {
          const next = applyJsonPatch(valueRef.current, ops);
          replaceYText(ytext, adapter.serialize(next), ARTIFACT_RENDERER_EDIT_ORIGIN);
        } catch (err) {
          frameRef.current?.contentWindow?.postMessage(
            buildArtifactErrorMessage(err instanceof Error ? err.message : 'patch failed'),
            '*',
          );
        }
        return;
      }

      const setData = parseArtifactSetDataMessage(e.data);
      if (setData !== null) {
        if (!ytext) return;
        const adapter = getDataFormatAdapter(dataExt);
        if (!adapter) return;
        try {
          replaceYText(ytext, adapter.serialize(setData.value), ARTIFACT_RENDERER_EDIT_ORIGIN);
        } catch (err) {
          frameRef.current?.contentWindow?.postMessage(
            buildArtifactErrorMessage(err instanceof Error ? err.message : 'setData failed'),
            '*',
          );
        }
        return;
      }

      const fsReq = parseArtifactFsRequestMessage(e.data);
      if (fsReq !== null) {
        void fulfilFsRequest(fsReq.op, fsReq.path, fsReq.content).then(
          (result) =>
            frameRef.current?.contentWindow?.postMessage(
              buildArtifactFsResponseMessage(fsReq.id, true, result),
              '*',
            ),
          (err: unknown) =>
            frameRef.current?.contentWindow?.postMessage(
              buildArtifactFsResponseMessage(
                fsReq.id,
                false,
                null,
                err instanceof Error ? err.message : String(err),
              ),
              '*',
            ),
        );
      }
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [ytext, dataExt]);

  const fileName = assetPath.split('/').pop() ?? assetPath;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1.5">
        <span className="truncate font-mono text-2xs text-muted-foreground/80">
          {fileName} → {rendererPath}
        </span>
        <Button
          variant="outline"
          size="sm"
          className="font-mono uppercase"
          onClick={() => setShowRaw((v) => !v)}
        >
          {showRaw ? <Trans>Rendered</Trans> : <Trans>Raw</Trans>}
        </Button>
      </div>

      {parsed.error !== null && (
        <div className="shrink-0 border-b bg-destructive/10 px-3 py-1.5 text-destructive text-xs">
          <Trans>Data file could not be parsed:</Trans> {parsed.error}
        </div>
      )}

      <div className="min-h-0 flex-1">
        {showRaw ? (
          <pre className="h-full overflow-auto p-3 text-xs">{source}</pre>
        ) : rendererError !== null ? (
          <div className="flex h-full items-center justify-center p-4 text-center text-destructive text-sm">
            <Trans>Renderer failed to load:</Trans> {rendererError}
          </div>
        ) : srcDoc === null ? (
          <div className="flex h-full items-center justify-center p-4 text-muted-foreground text-sm">
            <Trans>Loading renderer</Trans>
          </div>
        ) : (
          <iframe
            title={fileName}
            ref={frameRef}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            srcDoc={srcDoc}
            className="h-full w-full border-0"
            onLoad={() => setFrameReady(true)}
          />
        )}
      </div>
    </div>
  );
}
