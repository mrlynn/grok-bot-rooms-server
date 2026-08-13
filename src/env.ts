import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type LibsqlConfig = {
  url: string;
  authToken?: string;
};

/**
 * Resolve Turso / libSQL connection settings.
 * Prefer TURSO_DATABASE_URL, accept LIBSQL_URL alias.
 * Local offline: file:./data/registry.db (no auth token).
 */
export function resolveLibsqlConfig(env: NodeJS.ProcessEnv = process.env): LibsqlConfig {
  const url = env.TURSO_DATABASE_URL?.trim() || env.LIBSQL_URL?.trim();
  if (!url) {
    throw new Error(
      'Set TURSO_DATABASE_URL (or LIBSQL_URL). For local offline use LIBSQL_URL=file:./data/registry.db',
    );
  }

  if (url.startsWith('file:')) {
    const filePath = url.slice('file:'.length);
    if (filePath && filePath !== ':memory:' && !filePath.startsWith(':memory:')) {
      mkdirSync(dirname(filePath), { recursive: true });
    }
    return { url };
  }

  const authToken = env.TURSO_AUTH_TOKEN?.trim();
  if (!authToken && (url.startsWith('libsql://') || url.startsWith('https://'))) {
    throw new Error('TURSO_AUTH_TOKEN is required for remote Turso / libSQL URLs');
  }

  return { url, authToken: authToken || undefined };
}

/** True for remote Turso / libSQL URLs that must use the HTTP/web client on Vercel. */
export function isRemoteLibsqlUrl(url: string): boolean {
  return (
    url.startsWith('libsql://') ||
    url.startsWith('https://') ||
    url.startsWith('http://') ||
    url.startsWith('wss://') ||
    url.startsWith('ws://')
  );
}

/**
 * Host allowlist for MCP Express DNS-rebinding protection.
 *
 * On Vercel (when ALLOWED_HOSTS is unset), includes:
 * - `VERCEL_URL`, `VERCEL_BRANCH_URL`, `VERCEL_PROJECT_PRODUCTION_URL`
 * - `*.vercel.app` (preview deployment hosts often differ from `VERCEL_URL`)
 * - `localhost` / `127.0.0.1` for `vercel dev`
 *
 * The MCP SDK matches hostnames exactly and does not understand `*.vercel.app`;
 * use {@link isHostnameAllowed} (or the app middleware) for wildcard checks.
 */
export function resolveAllowedHosts(env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  const explicit = parseCsv(env.ALLOWED_HOSTS);
  if (explicit) return explicit;

  const hosts = new Set<string>();
  for (const key of [
    'VERCEL_URL',
    'VERCEL_BRANCH_URL',
    'VERCEL_PROJECT_PRODUCTION_URL',
  ] as const) {
    const value = env[key]?.trim();
    if (value) hosts.add(stripProtocol(value));
  }

  if (env.VERCEL === '1' || env.VERCEL_ENV) {
    // Preview URLs like `<project>-<hash>-<team>.vercel.app` are not always
    // equal to VERCEL_URL; allow any vercel.app deployment host.
    hosts.add('*.vercel.app');
    hosts.add('localhost');
    hosts.add('127.0.0.1');
  }

  return hosts.size > 0 ? [...hosts] : undefined;
}

export function resolveAllowedOrigins(env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  return parseCsv(env.ALLOWED_ORIGINS);
}

/**
 * Host allowlist check with optional `*.suffix` patterns (e.g. `*.vercel.app`).
 * Hostname must already be port-stripped and lowercased by the caller, or we normalize.
 */
export function isHostnameAllowed(hostname: string, allowedHosts: string[]): boolean {
  const host = hostname.trim().toLowerCase();
  if (!host) return false;

  for (const entry of allowedHosts) {
    const allowed = entry.trim().toLowerCase();
    if (!allowed) continue;
    if (allowed.startsWith('*.')) {
      const suffix = allowed.slice(1); // ".vercel.app"
      const bare = allowed.slice(2); // "vercel.app"
      if (host === bare || host.endsWith(suffix)) return true;
      continue;
    }
    if (host === allowed) return true;
  }
  return false;
}

function parseCsv(value: string | undefined): string[] | undefined {
  if (!value?.trim()) return undefined;
  return value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

function stripProtocol(value: string): string {
  return value.replace(/^https?:\/\//i, '').replace(/\/$/, '');
}
