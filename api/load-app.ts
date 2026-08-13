import type { RegistryApp } from '../src/app.js';

type AppModule = {
  getRegistryApp: () => Promise<RegistryApp>;
};

/**
 * Dynamically load the shared app module.
 *
 * Relative imports use `.js` specifiers (TypeScript NodeNext / emit convention).
 * On Vercel, `src/app.ts` compiles to `src/app.js`; a `.ts` specifier would
 * crash the isolate with ERR_MODULE_NOT_FOUND. Local `tsx` remaps `.js` → `.ts`.
 *
 * Call from inside a handler try/catch so a resolve failure returns JSON 500
 * instead of crashing the isolate at module evaluation time.
 */
export async function importRegistryApp(): Promise<AppModule> {
  return (await import('../src/app.js')) as AppModule;
}
