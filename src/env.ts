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

/**
 * Host allowlist for MCP Express DNS-rebinding protection.
 * On Vercel, default to VERCEL_URL (hostname without protocol) plus localhost for `vercel dev`.
 */
export function resolveAllowedHosts(env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  const explicit = parseCsv(env.ALLOWED_HOSTS);
  if (explicit) return explicit;

  const hosts = new Set<string>();
  const vercelUrl = env.VERCEL_URL?.trim();
  if (vercelUrl) {
    hosts.add(stripProtocol(vercelUrl));
  }
  if (env.VERCEL === '1' || env.VERCEL_ENV) {
    hosts.add('localhost');
    hosts.add('127.0.0.1');
  }
  return hosts.size > 0 ? [...hosts] : undefined;
}

export function resolveAllowedOrigins(env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  return parseCsv(env.ALLOWED_ORIGINS);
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
