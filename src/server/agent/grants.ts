import type { ForgeContext } from '#src/server/context.ts';

/**
 * A chat's "Allow for this chat" grants on disk (chat.grants): added from an approval card, removed from the composer's
 * "Allowed in this chat" list. The gates read them on every call, so a change applies to the next call.
 */

/**
 * Adds a grant to a chat (once).
 * @param ctx the server context
 * @param projectId the project
 * @param chatId the chat
 * @param key the rule's key (`shell:edit`, `tool:create_page`, …)
 */
export function addGrant(ctx: ForgeContext, projectId: string, chatId: string, key: string): void {
    const c = ctx.store.chat(projectId, chatId);
    if (!c || (c.grants || []).some((g) => g.key === key)) return;
    c.grants = [...(c.grants || []), { key, at: new Date().toISOString() }];
    ctx.store.saveChat(projectId, c);
    ctx.bus.emit({ type: 'chats', projectId });
}

/**
 * Removes one grant, or all of them.
 * @param ctx the server context
 * @param projectId the project
 * @param chatId the chat
 * @param key the grant to remove (absent: all)
 * @returns the grants left
 */
export function removeGrant(ctx: ForgeContext, projectId: string, chatId: string, key?: string) {
    const c = ctx.store.chat(projectId, chatId);
    if (!c) return [];
    c.grants = key ? (c.grants || []).filter((g) => g.key !== key) : [];
    ctx.store.saveChat(projectId, c);
    ctx.bus.emit({ type: 'chats', projectId });
    return c.grants;
}

/**
 * The port of a DevTools endpoint (`ws://127.0.0.1:51703/devtools/browser/…`), as a list for the shell rules.
 * @param endpoint the agent browser's endpoint ('' when it isn't running)
 */
export function debugPorts(endpoint: string): number[] {
    try {
        const port = Number(new URL(endpoint).port);
        return port ? [port] : [];
    } catch {
        return [];
    }
}
