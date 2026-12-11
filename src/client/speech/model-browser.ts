import { recommendSpeechModels, type SpeechBenchmarkTier, type SpeechModelInfo } from '#src/shared/speech';

/**
 * Settings › Voice's model browser order and filters: search,
 * languages, downloaded only, and four sorts. "Recommended" puts the selected model first, then installed ones, then
 * downloads in progress, then the rest, each group led by the benchmark picks for the chosen languages.
 */

/** The sorts. */
export type SpeechModelSort = 'recommended' | 'size' | 'accuracy' | 'speed';

/**
 * A model's group in the Recommended sort.
 * @param model the model
 */
function group(model: SpeechModelInfo): number {
    if (model.active) return 0;
    if (model.state === 'installed') return 1;
    if (model.state === 'downloading' || model.state === 'verifying') return 2;
    return 3;
}

/**
 * The models to show, in order.
 * @param models the catalog
 * @param o the search text, the languages every model must speak, downloaded only, the sort, the language the
 *          accuracy sort uses, and the benchmark tier the speed sort uses
 * @param picks the benchmark picks (recommendSpeechModels for the same languages)
 */
export function browseSpeechModels(
    models: readonly SpeechModelInfo[],
    o: {
        search: string;
        languages: readonly string[];
        downloadedOnly: boolean;
        sort: SpeechModelSort;
        accuracyLanguage: string;
        tier: SpeechBenchmarkTier | undefined;
    },
    picks = recommendSpeechModels(models, o.languages, o.tier)
): SpeechModelInfo[] {
    const query = o.search.trim().toLowerCase();
    const rank = new Map([...picks.keys()].map((id, i) => [id, i]));
    /**
     * A model's sort score (lower first).
     * @param m the model
     */
    const score = (m: SpeechModelInfo): number => {
        if (o.sort === 'size') return m.size;
        if (o.sort === 'accuracy') return m.benchmark?.accuracy[o.accuracyLanguage]?.errorPercent ?? Infinity;
        if (o.sort === 'speed') return o.tier ? (m.benchmark?.secondsPer30s[o.tier] ?? Infinity) : Infinity;
        return group(m) * 4 + (rank.get(m.id) ?? 3);
    };
    return models
        .filter(
            (m) =>
                o.languages.every((l) => m.languages.includes(l)) &&
                (!o.downloadedOnly || m.state === 'installed') &&
                (!query || `${m.name} ${m.description}`.toLowerCase().includes(query))
        )
        .map((m, i) => ({ m, i, s: score(m) }))
        .sort((a, b) => a.s - b.s || group(a.m) - group(b.m) || a.i - b.i)
        .map(({ m }) => m);
}
