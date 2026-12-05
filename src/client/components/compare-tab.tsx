import * as React from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { CheckIcon, CodeXmlIcon, GitCompareArrowsIcon, Loader2Icon, MoonIcon, SunIcon, XIcon } from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { openFileTab, setUi, useUi, type CompareTarget } from '@/lib/ui-state';
import { cn } from '@/lib/utils';
import { Empty } from './empty';
import { Button } from './ui/button';
import { Input, Select } from './ui/form';
import { Badge, Tip } from './ui/primitives';
import { usePanelPlans } from './build-plan-tab';
import { LoadError, SkeletonForm, SkeletonGrid, SkeletonLines } from './ui/loading';

/**
 * The Compare tab (.plans/forge-portal-builder.md §9.2): a reference against our live page at the reference's width
 * and mode. The reference app has no comparison view (it has screenshots and an annotation tool in its preview), so
 * this surface is Forge's own, built in its right panel patterns: the preview chrome's h-10 toolbar
 * (PreviewChromeRow.tsx), the diff panel's segmented toggles, the work log's quiet rows.
 *
 * Views: Side by side · Overlay (an opacity slider) · Diff (changed pixels in the diff color, the largest areas
 * outlined and numbered) · Source (the reference's own values that differ, each with its file:line, then the
 * styles.json table). "Compare" runs ref_compare (the same function as the MCP tool and `rpf refs compare`) in a page
 * of Forge's agent browser and saves the result under .forge/compare/. The parity item in view (from the Build plan
 * tab) can be marked passed or failed with that result as evidence (plan_check's function).
 */

/** A saved result as compare.get returns it (result.json). */
type Result = Record<string, any>;

/** The views. */
type View = 'side' | 'overlay' | 'diff' | 'source';

/** Widths offered besides the reference's own. */
const PRESETS = [1440, 1280, 1024, 820, 390];

/** An image of a saved result. */
const resultImage = (projectId: string, id: string, file: string) =>
    `/api/compare/${encodeURIComponent(projectId)}/${encodeURIComponent(id)}/${file}`;

/** A segmented toggle (the diff panel's look). */
function Segmented<T extends string>({
    value,
    options,
    onChange,
    label,
}: {
    value: T;
    options: { id: T; label: React.ReactNode; title?: string; disabled?: boolean }[];
    onChange: (v: T) => void;
    label: string;
}) {
    return (
        <div role="group" aria-label={label} className="inline-flex shrink-0 rounded-md bg-accent p-0.5">
            {options.map((o) => (
                <button
                    key={o.id}
                    type="button"
                    title={o.title}
                    disabled={o.disabled}
                    aria-pressed={value === o.id}
                    onClick={() => onChange(o.id)}
                    className={cn(
                        'inline-flex h-5 items-center gap-1 rounded px-2 text-2xs disabled:opacity-40 [&_svg]:size-3',
                        value === o.id
                            ? 'bg-background font-medium text-foreground shadow-xs/5'
                            : 'text-muted-foreground hover:text-foreground'
                    )}
                >
                    {o.label}
                </button>
            ))}
        </div>
    );
}

/** Whether the open chat's model can't take images (§10: the tab says comparison uses measurements). */
function useNoVision(projectId: string): boolean {
    const trpc = useTRPC();
    const { chatId } = useParams({ strict: false }) as { chatId?: string };
    const chat = useQuery({ ...trpc.chats.get.queryOptions({ projectId, chatId: chatId || '' }), enabled: !!chatId });
    const models = useQuery(trpc.models.queryOptions());
    const sel: any = (chat.data as any)?.model;
    if (!sel) return false;
    const m: any = models.data
        ?.find((g) => g.connectionId === sel.connectionId)
        ?.models.find((x: any) => x.id === sel.model);
    return m?.vision === false;
}

/**
 * The tab.
 * @param props.projectId the project
 */
export function CompareTab({ projectId }: { projectId: string }) {
    const trpc = useTRPC();
    const ui = useUi();
    const target = ui.compareTarget;
    const refs = useQuery(trpc.refs.list.queryOptions({ projectId }));
    const routes = useQuery(trpc.compare.routes.queryOptions({ projectId }));
    const list = (refs.data?.refs || []) as any[];
    const refId = target?.ref && list.some((r) => r.id === target.ref) ? target.ref : list[0]?.id || '';
    const ref = list.find((r) => r.id === refId);
    const results = useQuery({ ...trpc.compare.list.queryOptions({ projectId, ref: refId }), enabled: !!refId });
    const saved = (results.data || []).filter((r: any) => r.kind === 'compare');
    const resultId =
        target?.resultId && saved.some((r: any) => r.id === target.resultId) ? target.resultId : saved[0]?.id || '';
    const result = useQuery({ ...trpc.compare.get.queryOptions({ projectId, id: resultId }), enabled: !!resultId });
    const r = result.data as Result | undefined;
    const width = target?.width || r?.width || ref?.widths?.[0] || 1440;
    const mode = target?.mode || r?.mode || 'light';
    const route = target?.route ?? r?.route ?? routes.data?.[0] ?? '';
    const run = useMutation(trpc.compare.run.mutationOptions());
    const noVision = useNoVision(projectId);
    const set = (patch: Partial<CompareTarget>) =>
        setUi({ compareTarget: { ref: refId, route, width, mode, ...target, ...patch } });
    const hasPixels = !!r?.pixels && 'percent' in r.pixels;
    const hasTables = !!(r?.source && 'mismatches' in r.source) || !!(r?.styles && 'mismatches' in r.styles);
    const [view, setView] = React.useState<View>('side');
    // A result without images opens on its tables (a source folder has nothing to look at side by side).
    React.useEffect(() => {
        if (r && !hasPixels && view !== 'source') setView('source');
    }, [r?.id]);
    const [opacity, setOpacity] = React.useState(50);

    if (refs.isLoading)
        return (
            <div className="flex h-full flex-col gap-3 p-3">
                <SkeletonForm fields={2} label="Loading the references…" />
                <SkeletonGrid count={2} className="grid-cols-2" media="aspect-[4/3] w-full rounded-md" />
            </div>
        );
    if (refs.error && !refs.data)
        return (
            <LoadError title="Couldn't load the references" error={refs.error} onRetry={() => void refs.refetch()} />
        );
    if (!list.length)
        return (
            <Empty icon={GitCompareArrowsIcon} title="Nothing to compare yet">
                Add a reference in the References tab (a screenshot, a captured page or a source folder), then compare
                it with a page of the portal here.
            </Empty>
        );
    const widths = [...new Set([...(ref?.widths || []), width, ...PRESETS])].sort((a, b) => b - a);
    const compare = () =>
        run.mutate(
            { projectId, ref: refId, route, width, mode },
            { onSuccess: (res: any) => set({ resultId: res.id }) }
        );
    return (
        <div className="flex h-full min-h-0 flex-col bg-background">
            <div className="flex h-10 min-h-10 shrink-0 items-center gap-1.5 border-b border-border/60 bg-background px-2">
                <GitCompareArrowsIcon className="ms-1 size-3.5 shrink-0 text-icon-muted" />
                <Select
                    size="xs"
                    aria-label="Reference"
                    className="w-auto max-w-40 min-w-28"
                    value={refId}
                    onChange={(v) => setUi({ compareTarget: { ref: v } })}
                    options={list.map((x) => ({ value: x.id, label: x.title || x.id }))}
                />
                <span className="text-2xs text-muted-foreground">vs</span>
                <Select
                    size="xs"
                    aria-label="Route"
                    className="w-auto max-w-36 min-w-24"
                    value={route}
                    onChange={(v) => set({ route: v, resultId: undefined })}
                    placeholder="home"
                    options={[...new Set(['', ...(routes.data || []), route])].map((x) => ({
                        value: x,
                        label: x ? `/${x}` : '/ (home)',
                    }))}
                />
                <Select
                    size="xs"
                    aria-label="Width"
                    className="w-auto min-w-20"
                    value={String(width)}
                    onChange={(v) => set({ width: Number(v), resultId: undefined })}
                    options={widths.map((w) => ({ value: String(w), label: `${w}px` }))}
                />
                <Segmented
                    label="Mode"
                    value={mode}
                    onChange={(v) => set({ mode: v, resultId: undefined })}
                    options={[
                        { id: 'light', label: <SunIcon />, title: 'Light' },
                        { id: 'dark', label: <MoonIcon />, title: 'Dark' },
                    ]}
                />
                <span className="ms-auto" />
                <Button size="xs" onClick={compare} disabled={!refId || run.isPending}>
                    {run.isPending ? <Loader2Icon className="animate-spin" /> : <GitCompareArrowsIcon />}
                    {run.isPending ? 'Comparing…' : 'Compare'}
                </Button>
            </div>
            <div className="flex h-9 min-h-9 shrink-0 items-center gap-2 border-b border-border/60 px-2">
                <Segmented
                    label="View"
                    value={view}
                    onChange={setView}
                    options={[
                        { id: 'side', label: 'Side by side', disabled: !hasPixels },
                        { id: 'overlay', label: 'Overlay', disabled: !hasPixels },
                        { id: 'diff', label: 'Diff', disabled: !hasPixels },
                        { id: 'source', label: 'Source', disabled: !hasTables },
                    ]}
                />
                {view === 'overlay' && hasPixels && (
                    <label className="flex items-center gap-1.5 text-2xs text-muted-foreground">
                        <input
                            type="range"
                            min={0}
                            max={100}
                            value={opacity}
                            onChange={(e) => setOpacity(Number(e.target.value))}
                            aria-label="Live page opacity"
                            className="h-1 w-24 accent-[var(--primary)]"
                        />
                        <span className="w-14 tabular-nums">live {opacity}%</span>
                    </label>
                )}
                <span className="ms-auto" />
                {saved.length > 0 && (
                    <Select
                        size="xs"
                        aria-label="Saved comparison"
                        className="w-auto min-w-36"
                        value={resultId}
                        onChange={(v) => set({ resultId: v })}
                        options={saved.map((x: any, i: number) => ({
                            value: x.id,
                            label: `${i === 0 ? 'Latest' : new Date(x.createdAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} · ${x.width}px ${x.mode}${x.route ? ` · /${x.route}` : ''}`,
                        }))}
                    />
                )}
            </div>
            {run.error && (
                <div className="shrink-0 border-b border-border/60 px-3 py-2 text-xs text-destructive-foreground">
                    {run.error.message}
                </div>
            )}
            {noVision && (
                <div className="shrink-0 border-b border-border/60 bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
                    This model can’t see images: comparison uses measurements (the source and style tables, the pixel
                    numbers).
                </div>
            )}
            <div className="min-h-0 flex-1 overflow-y-auto">
                {!r && (results.isLoading || result.isLoading) ? (
                    <div className="flex flex-col gap-3 p-3">
                        <SkeletonLines count={3} label="Loading the comparison…" />
                        <SkeletonGrid count={2} className="grid-cols-2" media="aspect-[4/3] w-full rounded-md" />
                    </div>
                ) : !r ? (
                    <Empty icon={GitCompareArrowsIcon} title="No comparison yet">
                        {`Compare ${ref?.title || refId} with ${route ? `/${route}` : 'the home page'} at ${width}px: its source values first (with file and line), then styles and pixels. The dev server must be running.`}
                    </Empty>
                ) : (
                    <>
                        <Summary r={r} />
                        {view === 'source' || !hasPixels ? (
                            <SourceView r={r} projectId={projectId} />
                        ) : view === 'side' ? (
                            <div className="grid grid-cols-2 gap-2 px-3 pb-3">
                                <Shot
                                    label={`Reference · ${r.ref}`}
                                    src={resultImage(projectId, r.id, 'reference.png')}
                                />
                                <Shot label={`Live · /${r.route}`} src={resultImage(projectId, r.id, 'live.png')} />
                            </div>
                        ) : view === 'overlay' ? (
                            <div className="px-3 pb-3">
                                <div className="relative overflow-hidden rounded-md border border-border/70">
                                    <img
                                        src={resultImage(projectId, r.id, 'reference.png')}
                                        alt="Reference"
                                        className="block w-full"
                                    />
                                    <img
                                        src={resultImage(projectId, r.id, 'live.png')}
                                        alt="Live page"
                                        className="absolute inset-x-0 top-0 block w-full"
                                        style={{ opacity: opacity / 100 }}
                                    />
                                </div>
                            </div>
                        ) : (
                            <DiffView r={r} projectId={projectId} />
                        )}
                    </>
                )}
            </div>
            <ParityBar projectId={projectId} refId={refId} result={r} target={target} />
        </div>
    );
}

/** The result's numbers in one quiet line (a work-log row's look). */
function Summary({ r }: { r: Result }) {
    const bits: string[] = [];
    if (r.source && 'mismatches' in r.source)
        bits.push(`${r.source.mismatches.length} source mismatch${r.source.mismatches.length === 1 ? '' : 'es'}`);
    if (r.styles && 'mismatches' in r.styles) bits.push(`${r.styles.mismatches.length} style`);
    if (r.pixels && 'percent' in r.pixels) bits.push(`${r.pixels.percent}% pixels changed`);
    return (
        <div className="flex min-w-0 items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
            <span className="truncate">
                {r.width}px {r.mode} · {bits.join(' · ') || 'nothing compared'}
            </span>
            <span className="ms-auto shrink-0 font-mono text-2xs">{r.id}</span>
        </div>
    );
}

/** One labeled screenshot of the side-by-side view. */
function Shot({ label, src }: { label: string; src: string }) {
    return (
        <figure className="min-w-0">
            <figcaption className="mb-1 truncate text-2xs font-medium text-muted-foreground">{label}</figcaption>
            <img src={src} alt={label} loading="lazy" className="block w-full rounded-md border border-border/70" />
        </figure>
    );
}

/** The diff image with the largest changed areas outlined and numbered, and the list of what is under each. */
function DiffView({ r, projectId }: { r: Result; projectId: string }) {
    const p = r.pixels;
    return (
        <div className="px-3 pb-3">
            <div className="relative overflow-hidden rounded-md border border-border/70">
                <img src={resultImage(projectId, r.id, 'diff.png')} alt="Changed pixels" className="block w-full" />
                {p.boxes.map((b: any, i: number) => (
                    <span
                        key={i}
                        aria-hidden
                        className="absolute rounded-[2px] border-2 border-warning"
                        style={{
                            left: `${(b.x / p.width) * 100}%`,
                            top: `${(b.y / p.height) * 100}%`,
                            width: `${(b.width / p.width) * 100}%`,
                            height: `${(b.height / p.height) * 100}%`,
                        }}
                    >
                        <span className="absolute -top-px -left-px rounded-br-sm bg-warning px-1 text-[10px] leading-4 font-semibold text-black">
                            {i + 1}
                        </span>
                    </span>
                ))}
            </div>
            {p.boxes.length > 0 && (
                <ol className="mt-2 flex flex-col gap-0.5 text-xs">
                    {p.boxes.map((b: any, i: number) => (
                        <li key={i} className="flex min-w-0 items-baseline gap-2 text-secondary-label">
                            <span className="w-4 shrink-0 text-right font-mono text-2xs text-muted-foreground">
                                {i + 1}
                            </span>
                            <span className="shrink-0 tabular-nums">
                                {b.width}×{b.height}
                            </span>
                            <span className="min-w-0 truncate font-mono text-2xs">
                                {b.elements?.[0]?.element || ''}
                            </span>
                            {b.elements?.[0]?.text && (
                                <span className="min-w-0 truncate text-muted-foreground">“{b.elements[0].text}”</span>
                            )}
                            <span className="ms-auto shrink-0 text-muted-foreground tabular-nums">
                                {Math.round(b.share * 100)}%
                            </span>
                        </li>
                    ))}
                </ol>
            )}
            {p.note && <p className="mt-2 text-2xs text-muted-foreground">{p.note}</p>}
            <p className="mt-2 text-2xs text-muted-foreground">
                Pixel numbers only rank where to look across two products; the source and style tables give the exact
                values.
            </p>
        </div>
    );
}

/** A `file:line` evidence link: opens the workspace file when it is one (a linked reference's files are outside it). */
function At({ at }: { at: string }) {
    return <span className="font-mono text-2xs text-muted-foreground">{at}</span>;
}

/** Words for the source layer's areas. */
const AREA: Record<string, string> = {
    style: 'Style',
    font: 'Font',
    color: 'Color',
    token: 'Token',
    landmark: 'Landmark',
    heading: 'Heading',
    nav: 'Nav',
    route: 'Route',
    copy: 'Copy',
};

/** The source mismatches (each with the reference's file:line), then the styles.json table, then what was skipped. */
function SourceView({ r, projectId: _p }: { r: Result; projectId: string }) {
    const src = r.source && 'mismatches' in r.source ? r.source : null;
    const st = r.styles && 'mismatches' in r.styles ? r.styles : null;
    const skipped = [r.source, r.styles, r.pixels].filter((x: any) => x?.skipped).map((x: any) => x.skipped as string);
    return (
        <div className="flex flex-col gap-4 px-3 pb-4">
            {src && (
                <section>
                    <h4 className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                        <CodeXmlIcon className="size-3.5" /> From the reference’s source
                        <span className="font-normal tabular-nums">
                            · {src.mismatches.length} of {src.checks} checks differ · {src.facts.files} files
                        </span>
                    </h4>
                    {src.mismatches.length === 0 ? (
                        <p className="text-xs text-muted-foreground">
                            Every value read from the source matches the page.
                        </p>
                    ) : (
                        <ul className="flex flex-col divide-y divide-border/50 rounded-md border border-border/70">
                            {src.mismatches.map((m: any, i: number) => (
                                <li key={i} className="flex min-w-0 items-start gap-2 px-2.5 py-1.5 text-xs">
                                    <span className="mt-px w-16 shrink-0 text-2xs text-muted-foreground">
                                        {AREA[m.area] || m.area}
                                    </span>
                                    <span className="min-w-0 flex-1">
                                        <span className="text-foreground">{m.what}</span>
                                        <span className="text-muted-foreground">: reference </span>
                                        <span className="font-mono text-[12px]">{m.reference}</span>
                                        <span className="text-muted-foreground">, ours </span>
                                        <span className="font-mono text-[12px]">{m.live}</span>
                                        <span className="block">
                                            <At at={m.at} />
                                        </span>
                                    </span>
                                </li>
                            ))}
                        </ul>
                    )}
                </section>
            )}
            {st && (
                <section>
                    <h4 className="mb-1.5 text-xs font-medium text-muted-foreground">
                        Computed styles (styles.json){' '}
                        <span className="font-normal tabular-nums">
                            · {st.mismatches.length} of {st.checks} differ
                        </span>
                    </h4>
                    {st.mismatches.length > 0 && (
                        <table className="w-full table-fixed border-separate border-spacing-0 overflow-hidden rounded-md border border-border/70 text-xs">
                            <thead>
                                <tr className="text-left text-2xs text-muted-foreground">
                                    <th className="w-[22%] border-b border-border/60 px-2.5 py-1 font-medium">
                                        Landmark
                                    </th>
                                    <th className="w-[26%] border-b border-border/60 px-2.5 py-1 font-medium">
                                        Property
                                    </th>
                                    <th className="border-b border-border/60 px-2.5 py-1 font-medium">Reference</th>
                                    <th className="border-b border-border/60 px-2.5 py-1 font-medium">Ours</th>
                                </tr>
                            </thead>
                            <tbody>
                                {st.mismatches.map((m: any, i: number) => (
                                    <tr key={i} className="align-top">
                                        <td className="truncate border-b border-border/40 px-2.5 py-1">{m.landmark}</td>
                                        <td className="truncate border-b border-border/40 px-2.5 py-1 text-secondary-label">
                                            {m.property}
                                        </td>
                                        <td className="truncate border-b border-border/40 px-2.5 py-1 font-mono text-[12px]">
                                            <Swatch value={m.reference} />
                                            {m.reference}
                                        </td>
                                        <td className="truncate border-b border-border/40 px-2.5 py-1 font-mono text-[12px]">
                                            <Swatch value={m.live} />
                                            {m.live}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    )}
                    {st.missing.length > 0 && (
                        <p className="mt-1.5 text-xs text-muted-foreground">Not on our page: {st.missing.join(', ')}</p>
                    )}
                </section>
            )}
            {skipped.length > 0 && (
                <ul className="flex flex-col gap-0.5 text-2xs text-muted-foreground">
                    {skipped.map((s, i) => (
                        <li key={i}>Skipped: {s}</li>
                    ))}
                </ul>
            )}
            {(r.notes || []).map((n: string, i: number) => (
                <p key={i} className="text-2xs text-muted-foreground">
                    {n}
                </p>
            ))}
        </div>
    );
}

/** A small color chip before a hex value. */
function Swatch({ value }: { value: string }) {
    if (!/^#[0-9a-f]{3,8}$/i.test(value)) return null;
    return (
        <span
            aria-hidden
            className="me-1.5 inline-block size-2.5 rounded-[3px] border border-border align-[-1px]"
            style={{ background: value }}
        />
    );
}

/**
 * The parity item in view (§9.2 "Mark item passed / failed"): its text and status, a note, and Mark passed / failed
 * with the shown result as evidence. Items come from the active plan's checklist that name this reference.
 */
function ParityBar({
    projectId,
    refId,
    result,
    target,
}: {
    projectId: string;
    refId: string;
    result?: Result;
    target: CompareTarget | null;
}) {
    const trpc = useTRPC();
    const plans = usePanelPlans(projectId).data || [];
    const plan =
        plans.find((p) => p.status === 'implementing') || plans.find((p) => p.status === 'approved') || plans[0];
    const items = (plan?.parity || []).filter((p) => p.ref === refId);
    const [itemId, setItemId] = React.useState(target?.item || '');
    React.useEffect(() => setItemId(target?.item || items[0]?.id || ''), [target?.item, refId, items.length]);
    const item = items.find((i) => i.id === itemId);
    const [note, setNote] = React.useState('');
    const mark = useMutation(trpc.plans.markItem.mutationOptions());
    if (!plan || !items.length) return null;
    const submit = (status: 'pass' | 'fail' | 'n/a') =>
        mark.mutate(
            {
                projectId,
                plan: plan.path,
                item: itemId,
                status,
                evidence: result?.id,
                note:
                    note.trim() ||
                    (status === 'pass'
                        ? 'Matches the reference (marked in the Compare tab)'
                        : 'Differs from the reference (marked in the Compare tab)'),
            },
            { onSuccess: () => setNote('') }
        );
    const tone = (s: string) =>
        s === 'pass'
            ? 'text-success-foreground'
            : s === 'fail'
              ? 'text-destructive-foreground'
              : 'text-muted-foreground';
    return (
        <div className="flex shrink-0 flex-col gap-1.5 border-t border-border/60 bg-muted/30 px-3 py-2">
            <div className="flex min-w-0 items-center gap-2 text-xs">
                <Badge>Parity</Badge>
                <Select
                    size="xs"
                    aria-label="Parity item"
                    className="w-auto min-w-16"
                    value={itemId}
                    onChange={setItemId}
                    options={items.map((i) => ({ value: i.id, label: i.id }))}
                />
                <span className="min-w-0 flex-1 truncate text-secondary-label" title={item?.text}>
                    {item?.text
                        .replace(/^[A-Za-z]{1,3}\d+(\.\d+)*\s*/, '')
                        .replace(/\[\s*ref\s*:[^\]]*\]\s*/i, '')
                        .replace(/\(\s*phase[^)]*\)\s*/i, '')
                        .replace(/^(look|behaviou?r|content)\s*:\s*/i, '')}
                </span>
                {item && <span className={cn('shrink-0 text-2xs', tone(item.status))}>{item.status}</span>}
            </div>
            <div className="flex items-center gap-1.5">
                <Input
                    size="compact"
                    className="min-w-0 flex-1"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder={
                        item?.kind === 'look'
                            ? 'What you compared (this comparison is the evidence)'
                            : 'What you checked'
                    }
                />
                <Tip
                    label={
                        item?.kind !== 'behavior' && !result
                            ? 'A look or content item passes only with a comparison or screenshot as evidence'
                            : 'Record it in the plan file'
                    }
                >
                    <Button
                        size="xs"
                        variant="outline"
                        disabled={!itemId || mark.isPending || (item?.kind === 'look' && !result)}
                        onClick={() => submit('pass')}
                    >
                        <CheckIcon /> Mark passed
                    </Button>
                </Tip>
                <Button
                    size="xs"
                    variant="destructive-outline"
                    disabled={!itemId || mark.isPending}
                    onClick={() => submit('fail')}
                >
                    <XIcon /> Mark failed
                </Button>
            </div>
            {mark.error && <div className="text-xs text-destructive-foreground">{mark.error.message}</div>}
            {item?.check?.note && (
                <button
                    type="button"
                    onClick={() => openFileTab(plan.path)}
                    className="truncate text-left text-2xs text-muted-foreground hover:text-foreground"
                >
                    Last: {item.check.status} · {item.check.note}
                    {item.check.evidence ? ` · ${item.check.evidence}` : ''}
                </button>
            )}
        </div>
    );
}
