import { useQuery } from '@tanstack/react-query';
import { useTRPC } from './trpc';

/** Settings › Diffs as the diff views read them (forge.json, shared across browsers). */
export interface DiffPrefs {
    layout: 'stacked' | 'split';
    ignoreWhitespace: boolean;
    colors: 'red-green' | 'blue-orange';
}

const DEFAULTS: DiffPrefs = { layout: 'stacked', ignoreWhitespace: false, colors: 'red-green' };

/** The diff settings (defaults until the settings query answers). */
export function useDiffPrefs(): DiffPrefs {
    const trpc = useTRPC();
    const s = useQuery(trpc.settings.get.queryOptions());
    return { ...DEFAULTS, ...((s.data as any)?.diffs || {}) };
}
