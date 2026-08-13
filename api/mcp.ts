import type { IncomingMessage, ServerResponse } from 'node:http';
import { getRegistryApp } from '../src/app.ts';

/**
 * Vercel Node serverless handler for Streamable HTTP MCP.
 * Runtime is Node (not Edge). Rewritten from /mcp via vercel.json.
 *
 * After rewrite, Node sees `/api/mcp`; normalize to `/mcp` so the Express
 * routes from the shared app match (same paths as local `npm start`).
 */
export default async function handler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const { app } = await getRegistryApp();
  rewriteApiPrefix(req, '/api/mcp', '/mcp');
  app(req, res);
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
