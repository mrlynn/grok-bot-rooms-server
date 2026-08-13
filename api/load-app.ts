import type { RegistryApp } from '../src/app.ts';

type AppModule = {
  getRegistryApp: () => Promise<RegistryApp>;
};

/**
 * Load the shared app module in a way that works both:
 * - locally under `node --experimental-strip-types` (`.ts` imports)
 * - on Vercel after compile (often `.js` only)
 *
 * Call from inside a handler try/catch so a resolve failure returns JSON 500
 * instead of crashing the isolate at module evaluation time.
 */
export async function importRegistryApp(): Promise<AppModule> {
  try {
    return (await import('../src/app.ts')) as AppModule;
  } catch (error) {
    if (!isModuleResolveError(error)) throw error;
    return (await import('../src/app.js')) as AppModule;
  }
}

function isModuleResolveError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: string }).code;
  return (
    code === 'ERR_MODULE_NOT_FOUND' ||
    code === 'ERR_UNKNOWN_FILE_EXTENSION' ||
    code === 'MODULE_NOT_FOUND'
  );
}
