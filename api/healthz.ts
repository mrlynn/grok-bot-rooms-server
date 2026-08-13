import type { IncomingMessage, ServerResponse } from 'node:http';
import { getRegistryApp } from '../src/app.ts';

/**
 * Lightweight health check. Ensures store can boot (migrate + seed lobby).
 */
export default async function handler(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  try {
    await getRegistryApp();
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: true, service: 'grok-bot-registry' }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    res.statusCode = 500;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: message }));
  }
}

export const config = {
  maxDuration: 10,
};
