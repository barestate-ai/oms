import { execFileSync, spawn as nodeSpawn } from 'node:child_process';

type Spawn = (
  command: string,
  args: string[],
  options: { stdio: 'ignore'; detached: boolean },
) => {
  on(event: 'error', listener: (error: NodeJS.ErrnoException) => void): unknown;
  on(event: 'exit', listener: (code: number | null) => void): unknown;
  unref(): void;
};

/**
 * Whether the tmux session OMS runs in is attached over SSH now. A pane keeps the environment it started with, so one
 * made at the desk and attached later from another computer has no SSH variables; tmux updates its session's own.
 */
function tmuxOverSsh(): boolean {
  try {
    const shown = execFileSync('tmux', ['show-environment', 'SSH_CONNECTION'], {
      encoding: 'utf8',
      timeout: 500,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return shown.startsWith('SSH_CONNECTION=');
  } catch {
    return false;
  }
}

/**
 * Whether a browser opened here would be in front of the person. Over SSH it would open on the far machine, and Linux
 * without a display has nowhere to show one. WSL opens the Windows browser.
 */
export function browserReachable(
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
  attachedOverSsh: () => boolean = tmuxOverSsh,
): boolean {
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return false;
  if (env.TMUX && attachedOverSsh()) return false;
  if (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY && !env.WSL_DISTRO_NAME) return false;
  return true;
}

/** The launchers to try in order. None goes through a shell, so nothing in the address is ever parsed as a command. */
function launchers(url: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): [string, string[]][] {
  if (platform === 'darwin') return [['open', [url]]];
  if (platform === 'win32') return [['rundll32', ['url.dll,FileProtocolHandler', url]]];
  if (env.WSL_DISTRO_NAME)
    return [
      ['wslview', [url]],
      ['rundll32.exe', ['url.dll,FileProtocolHandler', url]],
    ];
  return [['xdg-open', [url]]];
}

/**
 * Open an http or https address in the default browser. False when it was not tried: another scheme, credentials in
 * the address, or no browser in front of the person. `failed` runs when every launcher failed to start or said no.
 */
export function openInBrowser(
  url: string,
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; spawn?: Spawn; failed?: () => void } = {},
): boolean {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return false;
  if (/[\s\p{Cc}\p{Cf}]/u.test(url) || !browserReachable(env, platform)) return false;
  const spawn = options.spawn ?? (nodeSpawn as unknown as Spawn);
  const queue = launchers(url, env, platform);
  const next = (): void => {
    const launcher = queue.shift();
    if (!launcher) return options.failed?.();
    let settled = false;
    const fail = () => {
      if (settled) return;
      settled = true;
      next();
    };
    try {
      const child = spawn(launcher[0], launcher[1], { stdio: 'ignore', detached: true });
      child.on('error', fail);
      child.on('exit', (code) => {
        if (code !== 0) fail();
        else settled = true;
      });
      child.unref();
    } catch {
      fail();
    }
  };
  next();
  return true;
}
