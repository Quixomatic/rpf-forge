/**
 * The file tree's folder listings (files/file-browser.tsx): one stable value for its useQueries call.
 */

/**
 * The listed folders' queries as one value that keeps its identity while nothing in them changed. useQueries' own
 * result is a new array on every render; the entries, kinds and folders built from it then changed every render,
 * the effects that load the open file's folders ran again each time, and their (no-op) state updates rendered the
 * tree again: a render loop whenever the open file sat in a folder. It kept React busy enough that other parts
 * waiting to finish loading (the terminal drawer's view) never got their turn. A combine passed as a stable
 * reference is structurally shared by TanStack Query.
 * @param results the folder queries, in `loaded` order
 * @returns each folder's entries, whether the root is listed, the first error and whether any is refreshing
 */
export function levelState<T>(
    results: { data?: T; isSuccess: boolean; isFetching: boolean; error: { message: string } | null }[]
): { data: (T | undefined)[]; ready: boolean; error: string; refreshing: boolean } {
    return {
        data: results.map((r) => r.data),
        ready: results[0]?.isSuccess ?? false,
        error: results.find((r) => r.error)?.error?.message || '',
        refreshing: results.some((r) => r.isFetching),
    };
}
