import type { ServerResponse } from 'node:http';

/** Write a JSON error body when the response has not started yet. */
export function sendJsonError(res: ServerResponse, statusCode: number, error: unknown): void {
  if (res.headersSent) return;
  const message = error instanceof Error ? error.message : String(error);
  res.statusCode = statusCode;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify({ ok: false, error: message }));
}
