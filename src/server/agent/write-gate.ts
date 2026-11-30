import { randomUUID } from 'node:crypto';
import type { ForgeContext } from '#src/server/context.ts';

/**
 * "Browser writes" (decision 7, design §11): the agent's browser is read-only, so rpf refuses its instance writes.
 * When the chat that drives the browser has Browser writes on, the project's dev server parks each such write and asks
 * here instead; the chat shows an approval card, and the write goes to the instance only on Approve. Decline, or two
 * minutes without an answer, refuses it (`rpf_write_declined`). Writes from the user's own Preview never come here.
 */

/** What the dev server reports about a parked write (forge-core's BrowserWrite). */
export interface BrowserWriteInfo {
    method: string;
    path: string;
    table?: string;
    sysId?: string;
    fields?: string[];
    action?: string;
    reason: string;
}

export interface PendingWrite extends BrowserWriteInfo {
    id: string;
    projectId: string;
    chatId: string;
    at: string;
    expiresAt: string;
}

/** How long a parked write waits for the user. */
export const WRITE_TIMEOUT_MS = 2 * 60_000;

export class WriteGate {
    private pending = new Map<string, { write: PendingWrite; resolve: (ok: boolean) => void; timer: NodeJS.Timeout }>();
    /** The chat that last used each project's agent browser (its `dev_*` tools). */
    readonly browserChat = new Map<string, string>();

    constructor(private readonly ctx: ForgeContext) {}

    /**
     * The dev server's question about a write from the agent's browser.
     * @returns true (approved), false (declined or timed out), or null (keep the read-only refusal: no chat drives the
     *   browser, or its Browser writes switch is off)
     */
    async decide(projectId: string, w: BrowserWriteInfo): Promise<boolean | null> {
        const chatId = this.browserChat.get(projectId);
        if (!chatId) return null;
        const chat = this.ctx.store.chat(projectId, chatId);
        if (!chat?.safety?.browserWrites) return null;
        const now = Date.now();
        const write: PendingWrite = {
            ...w,
            id: randomUUID(),
            projectId,
            chatId,
            at: new Date(now).toISOString(),
            expiresAt: new Date(now + WRITE_TIMEOUT_MS).toISOString(),
        };
        return new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => this.answer(write.id, false), WRITE_TIMEOUT_MS);
            this.pending.set(write.id, { write, resolve, timer });
            this.ctx.bus.emit({ type: 'browserWrite', projectId, chatId, id: write.id, state: 'pending' });
        });
    }

    /** The parked writes of a chat (oldest first). */
    list(chatId: string): PendingWrite[] {
        return [...this.pending.values()].map((p) => p.write).filter((w) => w.chatId === chatId);
    }

    /**
     * The user's answer (or the timeout's).
     * @returns false when the write is no longer waiting
     */
    answer(id: string, approved: boolean): boolean {
        const p = this.pending.get(id);
        if (!p) return false;
        this.pending.delete(id);
        clearTimeout(p.timer);
        p.resolve(approved);
        this.ctx.bus.emit({
            type: 'browserWrite',
            projectId: p.write.projectId,
            chatId: p.write.chatId,
            id,
            state: approved ? 'approved' : 'declined',
        });
        return true;
    }

    /** Declines everything still waiting (Forge exiting). */
    closeAll(): void {
        for (const id of [...this.pending.keys()]) this.answer(id, false);
    }
}
