/**
 * The writes of a push dry run, each record once. The instance's dry run lists a deactivation twice: as an update
 * (its `active` field goes to false, with whatever else changes in the same write) and again under `deactivates`.
 * It is one write, so the push dialog and the plan card show it once, as a deactivation that keeps the update's
 * changes, and count it once (B9 hr2: "Push 78 changes" counted 7 deactivations twice).
 */

/** One planned write as the dry run lists it (forge-core apply_workspace plan items). */
export interface PushPlanItem {
    table?: string;
    id?: string;
    display?: string;
    path?: string;
    fields?: Record<string, unknown>;
    changes?: Record<string, { from: unknown; to: unknown }>;
}

/** A dry run chunk's write lists (other keys are left alone). */
export interface PushPlanLists {
    creates?: PushPlanItem[];
    updates?: PushPlanItem[];
    deactivates?: PushPlanItem[];
    deletes?: PushPlanItem[];
}

/** A chunk's writes with every record once. */
export interface PushPlanWrites {
    creates: PushPlanItem[];
    /** Updates that don't deactivate their record. */
    updates: PushPlanItem[];
    /** Deactivations, carrying the update's changes when the dry run listed one for the same record. */
    deactivates: PushPlanItem[];
    deletes: PushPlanItem[];
}

/** The identity of a record in the plan. */
const keyOf = (x: PushPlanItem) => `${x.table || ''}\u0000${x.id || x.display || ''}`;

/**
 * Splits a chunk's lists so each record shows once.
 * @param chunk the dry run chunk
 * @returns the creates, the updates that aren't deactivations, the deactivations and the source file deletions
 */
export function pushPlanWrites(chunk: PushPlanLists): PushPlanWrites {
    const updates = chunk.updates || [];
    const byKey = new Map(updates.map((u) => [keyOf(u), u]));
    const deactivated = new Set<string>();
    const deactivates = (chunk.deactivates || []).map((d) => {
        const k = keyOf(d);
        deactivated.add(k);
        const u = byKey.get(k);
        return u ? { ...u, ...d, changes: u.changes } : d;
    });
    return {
        creates: chunk.creates || [],
        updates: updates.filter((u) => !deactivated.has(keyOf(u))),
        deactivates,
        deletes: chunk.deletes || [],
    };
}

/**
 * How many writes a dry run makes, each record once.
 * @param chunks the dry run's chunks
 */
export function pushPlanCount(chunks: readonly PushPlanLists[]): number {
    return chunks.reduce((n, c) => {
        const w = pushPlanWrites(c);
        return n + w.creates.length + w.updates.length + w.deactivates.length + w.deletes.length;
    }, 0);
}
