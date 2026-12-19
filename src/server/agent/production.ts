import type { ForgeContext } from '#src/server/context.ts';

/**
 * Whether a project's instance is production, by the instance's own verdict (React Portal's `dev/status`, read through
 * rpf-core): the approval policy never lets a write to production run without a card. Cached per project folder for
 * five minutes; a failed or missing answer is `null` (unknown), which the policy treats as production.
 */

/** How long a verdict is kept. */
const TTL_MS = 5 * 60_000;

/** project folder → the verdict and when it was read. */
const cache = new Map<string, { at: number; value: Promise<boolean | null> }>();

/**
 * The instance's production verdict for a project.
 * @param ctx the server context (its core reads the instance)
 * @param dir the project folder
 * @returns true / false as the instance said, or null when it couldn't say
 */
export function instanceProduction(ctx: ForgeContext, dir: string): Promise<boolean | null> {
    const hit = cache.get(dir);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
    const read = ctx.core.instanceProduction;
    const value = read ? read(dir).catch(() => null) : Promise.resolve(null);
    cache.set(dir, { at: Date.now(), value });
    return value;
}

/** Forgets every cached verdict (tests). */
export function clearProductionCache(): void {
    cache.clear();
}
