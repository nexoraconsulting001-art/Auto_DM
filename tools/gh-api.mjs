/**
 * GitHub API access for the tools that read CI results (tools/gh-results.mjs, tools/stryker-results.mjs).
 *
 * Sign-in: the token comes from Git Credential Manager at run time (`git credential fill` for github.com). It stays in
 * memory and is sent only in the Authorization header to api.github.com; a download's redirect (a signed storage URL)
 * is followed without it. With no token the public API is used, which cannot read job logs or artifacts.
 */
import { execFileSync, spawnSync } from 'node:child_process';

export const API = 'https://api.github.com';

/** The value after --name in the command line, or the fallback. */
export function option(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : fallback;
}

/** The command line's arguments that are neither an --option nor its value. */
export const positional = () => process.argv.slice(2).filter((arg, i, all) => !arg.startsWith('--') && !(i > 0 && all[i - 1].startsWith('--')));

/** owner/name from --repo, GITHUB_REPOSITORY, or the origin remote's URL. */
export function repoName() {
  const given = option('repo', process.env.GITHUB_REPOSITORY || '');
  if (given) return given;
  try {
    const url = execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return url.match(/github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?$/)?.[1] ?? '';
  } catch {
    return '';
  }
}

/** The account named in the origin remote's URL (https://user@github.com/...), so GCM can pick its saved sign-in. */
function originUser() {
  try {
    const url = new URL(execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim());
    return url.hostname === 'github.com' && url.username ? decodeURIComponent(url.username) : null;
  } catch {
    return null;
  }
}

/** The saved github.com sign-in, or null. Never printed and never written anywhere. */
export function readToken() {
  // With several saved accounts GCM needs the user name; without one it would ask, which it may not do here.
  const users = [...new Set([option('user', null), originUser(), null])];
  for (const user of users) {
    const res = spawnSync('git', ['credential', 'fill'], {
      input: `protocol=https\nhost=github.com\n${user ? `username=${user}\n` : ''}\n`,
      encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
      timeout: 60_000,
      windowsHide: true,
    });
    const line = res.status === 0 ? String(res.stdout).split(/\r?\n/).find((l) => l.startsWith('password=')) : null;
    if (line && line.length > 'password='.length) return line.slice('password='.length);
  }
  return null;
}

/** A small client: get(path), getAll(path, key), download(path) (follows the storage redirect without the token). */
export function githubClient({ token, userAgent = 'ci-results' }) {
  const headers = (withToken = true) => ({
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': userAgent,
    ...(withToken && token ? { authorization: `Bearer ${token}` } : {}),
  });

  async function get(pathname) {
    const res = await fetch(`${API}${pathname}`, { headers: headers(), signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`GitHub API ${res.status} for ${pathname.split('?')[0]}`);
    return res.json();
  }

  async function getAll(pathname, key) {
    const rows = [];
    for (let page = 1; page < 20; page++) {
      const body = await get(`${pathname}${pathname.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      rows.push(...(body[key] ?? []));
      if ((body[key] ?? []).length < 100) break;
    }
    return rows;
  }

  /** The response of an API path that answers with a redirect to signed storage (logs, artifact zips); not ok is returned as is. */
  async function download(pathname) {
    const first = await fetch(`${API}${pathname}`, { headers: headers(), redirect: 'manual', signal: AbortSignal.timeout(60_000) });
    if (first.status < 300 || first.status >= 400) return first;
    const location = first.headers.get('location');
    if (!location) return first;
    return fetch(location, { headers: { 'user-agent': userAgent }, signal: AbortSignal.timeout(120_000) });
  }

  return { get, getAll, download };
}
