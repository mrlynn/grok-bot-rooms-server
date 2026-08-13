import { createMcpHandler } from '@modelcontextprotocol/server';
import { createMcpExpressApp } from '@modelcontextprotocol/express';
import { toNodeHandler } from '@modelcontextprotocol/node';
import type { ErrorRequestHandler, Express, RequestHandler } from 'express';
import { createAuthMiddleware, loadTokenMap } from './auth.ts';
import {
  isHostnameAllowed,
  resolveAllowedHosts,
  resolveAllowedOrigins,
  resolveLibsqlConfig,
} from './env.ts';
import { createRegistryMcpServer } from './mcp.ts';
import { RegistryStore } from './store.ts';

export type RegistryApp = {
  app: Express;
  store: RegistryStore;
  close: () => Promise<void>;
};

let bootPromise: Promise<RegistryApp> | null = null;

/**
 * Lazy singleton so Vercel cold starts migrate/seed on first request,
 * and local `npm start` shares the same wiring.
 *
 * Failed boots clear the cache so the next request can retry after env fixes.
 */
export function getRegistryApp(): Promise<RegistryApp> {
  if (!bootPromise) {
    bootPromise = createRegistryApp().catch((error) => {
      bootPromise = null;
      throw error;
    });
  }
  return bootPromise;
}

export async function createRegistryApp(
  env: NodeJS.ProcessEnv = process.env,
): Promise<RegistryApp> {
  const tokenMap = loadTokenMap(env);
  const sharedToken = env.REGISTRY_TOKEN?.trim() || undefined;

  if (tokenMap.size === 0 && !sharedToken) {
    throw new Error(
      'Set REGISTRY_TOKENS (preferred JSON map) and/or REGISTRY_TOKEN (shared + X-Grok-User) before starting.',
    );
  }

  const libsql = resolveLibsqlConfig(env);
  const store = await RegistryStore.create(libsql);

  const mcpHandler = createMcpHandler(
    (ctx) => createRegistryMcpServer(store, ctx.authInfo),
    {
      // Stateless Streamable HTTP — required for Vercel serverless.
      legacy: 'stateless',
    },
  );

  const host = env.HOST ?? '0.0.0.0';
  const allowedHosts = resolveAllowedHosts(env);
  // MCP SDK host validation is exact-match only (no `*.vercel.app`).
  // Apply our flexible allowlist middleware instead when hosts are configured.
  const app = createMcpExpressApp({
    host,
    allowedHosts: undefined,
    allowedOrigins: resolveAllowedOrigins(env),
  });

  if (allowedHosts) {
    app.use(flexibleHostAllowlist(allowedHosts));
  }

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true, service: 'grok-bot-registry' });
  });

  app.use(
    '/mcp',
    createAuthMiddleware({
      tokenMap,
      sharedToken,
    }),
  );

  app.all('/mcp', (req, res) => {
    const nodeHandler = toNodeHandler(mcpHandler);
    return nodeHandler(req, res, req.body);
  });

  app.use(jsonErrorHandler);

  return {
    app,
    store,
    close: async () => {
      await store.close();
      await mcpHandler.close();
    },
  };
}

/**
 * DNS-rebinding Host check that accepts `*.suffix` entries (for Vercel previews).
 */
function flexibleHostAllowlist(allowedHosts: string[]): RequestHandler {
  return (req, res, next) => {
    const hostHeader = req.headers.host;
    if (!hostHeader) {
      res.status(403).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Missing Host header' },
        id: null,
      });
      return;
    }

    const hostname = hostHeader.split(':')[0]?.trim().toLowerCase() ?? '';
    if (isHostnameAllowed(hostname, allowedHosts)) {
      next();
      return;
    }

    res.status(403).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: `Invalid Host: ${hostname}` },
      id: null,
    });
  };
}

const jsonErrorHandler: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  const message = err instanceof Error ? err.message : String(err);
  res.status(500).json({ ok: false, error: message });
};
