import { config } from 'zod';

/**
 * Zod speeds up its checks by building functions from text, and tries that once even where it isn't allowed. The page's
 * policy forbids it (server/csp.ts), so it's turned off before anything is checked: main.tsx imports this first.
 */
config({ jitless: true });
