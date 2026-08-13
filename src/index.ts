import { loadLocalEnv } from './load-env.js';
import { getRegistryApp } from './app.js';
import { resolveLibsqlConfig } from './env.js';

loadLocalEnv();

const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? '0.0.0.0';

const { app, close } = await getRegistryApp();
const libsql = resolveLibsqlConfig();

const server = app.listen(PORT, HOST, () => {
  console.log(`Grok Bot registry MCP listening on http://${HOST}:${PORT}/mcp`);
  console.log(`libSQL: ${libsql.url}`);
  const tokenMapSize = process.env.REGISTRY_TOKENS ? 'REGISTRY_TOKENS map' : 'shared REGISTRY_TOKEN';
  console.log(`Auth: ${tokenMapSize}`);
});

function shutdown() {
  server.close(() => {
    void close().finally(() => process.exit(0));
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
