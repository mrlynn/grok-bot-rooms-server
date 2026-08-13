import type { AuthInfo } from '@modelcontextprotocol/server';

declare global {
  namespace Express {
    interface Request {
      auth?: AuthInfo;
    }
  }
}

export {};
