import { createMcpHandler } from '@modelcontextprotocol/server';
import { createMcpExpressApp } from '@modelcontextprotocol/express';
import { toNodeHandler } from '@modelcontextprotocol/node';
import type { Express } from 'express';
import { createAuthMiddleware, loadTokenMap } from './auth.ts';
import {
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
 */
export function getRegistryApp(): Promise<RegistryApp> {
  if (!bootPromise) {
    bootPromise = createRegistryApp();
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
  const app = createMcpExpressApp({
    host,
    allowedHosts: resolveAllowedHosts(env),
    allowedOrigins: resolveAllowedOrigins(env),
  });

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

  return {
    app,
    store,
    close: async () => {
      await store.close();
      await mcpHandler.close();
    },
  };
}
