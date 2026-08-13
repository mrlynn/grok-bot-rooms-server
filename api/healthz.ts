import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendJsonError } from './json-error.js';
import { importRegistryApp } from './load-app.js';

/**
 * Lightweight health check. Ensures store can boot (migrate + seed lobby).
 * Never throws out of the handler — missing env / Turso errors return JSON 500.
 */
export default async function handler(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  try {
    const { getRegistryApp } = await importRegistryApp();
    await getRegistryApp();
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: true, service: 'grok-bot-registry' }));
  } catch (error) {
    sendJsonError(res, 500, error);
  }
}

export const config = {
  maxDuration: 10,
};
