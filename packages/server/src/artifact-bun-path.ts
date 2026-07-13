/**
 * Robustly locate the host `bun` binary for tier-2 renderer bundling.
 *
 * Both stages shell out to bun — `bun install` fetches the declared deps and
 * `bun build` bundles the renderer (installer + bundler in one binary).
 * A GUI-launched macOS `.app` inherits the truncated launchd PATH
 * (`/usr/bin:/bin:/usr/sbin:/sbin`) — NOT the user's shell PATH — so a bare
 * `spawn('bun')` fails to find bun in `~/.bun/bin` or `/opt/homebrew/bin` even
 * when it is installed (documented in desktop `main/index.ts`: GUI launches run
 * with `/opt/homebrew/bin` and `~/.nvm/…` off PATH). This resolves an ABSOLUTE
 * path across, in order:
 *   1. the inherited PATH (dev / terminal-launched — the common case)
 *   2. known install locations (`~/.bun/bin`, `/opt/homebrew/bin`, `/usr/local/bin`)
 *   3. a login-shell probe (`$SHELL -lic 'command -v bun'`) — picks up the PATH
 *      additions bun's installer appends to `~/.zshrc`/`~/.bashrc`, so a
 *      GUI-launched app still finds a user-installed bun.
 *
 * Cached for the process lifetime (the real, un-injected resolution only).
 * Returns `null` when bun is genuinely unavailable → tier-2 install degrades to
 * a `bun-missing` state the viewer surfaces.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

export interface ResolveBunPathOptions {
  /** Environment to read PATH/SHELL from. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Home dir for the `~/.bun/bin` probe. Defaults to `homedir()`. */
  home?: string;
  /** Login shell for the rc-file probe. Defaults to `$SHELL` or `/bin/zsh`. */
  shell?: string;
  /** Absolute install locations to probe after PATH + `~/.bun/bin`. Defaults to
   *  the common Homebrew / manual prefixes. Injectable for tests/overrides. */
  knownBunLocations?: readonly string[];
  /** Injectable login-shell probe (returns an absolute path or `null`). */
  loginShellProbe?: (shell: string) => string | null;
}

/** Common absolute locations bun installs to, off the truncated GUI PATH. */
const DEFAULT_KNOWN_BUN_LOCATIONS = ['/opt/homebrew/bin/bun', '/usr/local/bin/bun'] as const;

/** `$SHELL -lic 'command -v bun'` → absolute path, or `null`. */
function defaultLoginShellProbe(shell: string): string | null {
  try {
    const out = execFileSync(shell, ['-lic', 'command -v bun'], {
      encoding: 'utf-8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      // No-op on macOS/Linux; avoids a console flash on a console-less Windows
      // parent (repo lint invariant for every child_process spawn).
      windowsHide: true,
    });
    const line = out
      .split('\n')
      .map((s) => s.trim())
      .find(Boolean);
    if (!line) return null;
    if (!line.startsWith('/') || !existsSync(line)) return null;
    return line;
  } catch {
    return null;
  }
}

let cached: string | null | undefined;

function probeBunPath(opts: Required<ResolveBunPathOptions>): string | null {
  const candidates: string[] = [];

  // 1. Inherited PATH (dev / terminal-launched).
  for (const dir of (opts.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    candidates.push(join(dir, 'bun'));
  }
  // 2. Known install locations (off the truncated GUI PATH). `$BUN_INSTALL` is
  // bun's canonical install-dir env var (custom installs / reflex point it
  // elsewhere), so honour it before the default prefixes.
  if (opts.env.BUN_INSTALL) candidates.push(join(opts.env.BUN_INSTALL, 'bin', 'bun'));
  candidates.push(join(opts.home, '.bun', 'bin', 'bun'));
  candidates.push(...opts.knownBunLocations);

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  // 3. Login-shell probe — picks up rc-file PATH additions under a GUI launch.
  return opts.loginShellProbe(opts.shell);
}

/**
 * Absolute path to a usable `bun`, or `null`. See the module docstring for the
 * probe order and rationale. The un-injected call is cached for the process.
 */
export function resolveBunPath(opts: ResolveBunPathOptions = {}): string | null {
  const injected =
    opts.env !== undefined ||
    opts.home !== undefined ||
    opts.shell !== undefined ||
    opts.knownBunLocations !== undefined ||
    opts.loginShellProbe !== undefined;

  if (!injected && cached !== undefined) return cached;

  const resolved = probeBunPath({
    env: opts.env ?? process.env,
    home: opts.home ?? homedir(),
    shell: opts.shell ?? process.env.SHELL ?? '/bin/zsh',
    knownBunLocations: opts.knownBunLocations ?? DEFAULT_KNOWN_BUN_LOCATIONS,
    loginShellProbe: opts.loginShellProbe ?? defaultLoginShellProbe,
  });

  if (!injected) cached = resolved;
  return resolved;
}

/** Test seam: clear the process-lifetime cache. */
export function __resetBunPathCacheForTest(): void {
  cached = undefined;
}
