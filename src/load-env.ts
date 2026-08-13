import { resolve } from 'node:path';
import { config } from 'dotenv';

/**
 * Load local env files for `npm start` / `npm run dev` / smoke-spawned Node.
 *
 * Order (later file wins among files; existing process.env always wins):
 * 1. `.env`
 * 2. `.env.local` (overrides `.env`)
 *
 * Not used by Vercel serverless handlers — those rely on project env, not
 * files under `/var/task`.
 */
export function loadLocalEnv(cwd: string = process.cwd()): void {
  // Defense in depth if this module is ever imported from a Vercel handler path.
  if (process.env.VERCEL === '1' || process.env.VERCEL_ENV) {
    return;
  }

  // dotenv: first path wins unless override; list `.env.local` first so it
  // overrides `.env`. Shell / smoke inline env is never overwritten.
  config({
    path: [resolve(cwd, '.env.local'), resolve(cwd, '.env')],
    quiet: true,
  });
}
