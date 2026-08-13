import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendJsonError } from './json-error.ts';
import { importRegistryApp } from './load-app.ts';

/**
 * Vercel Node serverless handler for Streamable HTTP MCP.
 * Runtime is Node (not Edge). Rewritten from /mcp via vercel.json.
 *
 * After rewrite, Node sees `/api/mcp`; normalize to `/mcp` so the Express
 * routes from the shared app match (same paths as local `npm start`).
 *
 * Boot / import failures return JSON 500 — never an uncaught isolate crash.
 */
export default async function handler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  try {
    const { getRegistryApp } = await importRegistryApp();
    const { app } = await getRegistryApp();
    rewriteApiPrefix(req, '/api/mcp', '/mcp');
    app(req, res);
  } catch (error) {
    sendJsonError(res, 500, error);
  }
}

function rewriteApiPrefix(
  req: IncomingMessage,
  fromPrefix: string,
  toPrefix: string,
): void {
  const url = req.url ?? '/';
  if (url === fromPrefix || url.startsWith(`${fromPrefix}?`) || url.startsWith(`${fromPrefix}/`)) {
    req.url = toPrefix + url.slice(fromPrefix.length);
  }
}

export const config = {
  api: {
    bodyParser: false,
  },
  maxDuration: 60,
};
