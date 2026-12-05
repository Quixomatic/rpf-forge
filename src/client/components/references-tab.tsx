import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
    ArrowLeftIcon,
    AtSignIcon,
    CameraIcon,
    FileIcon,
    FolderSymlinkIcon,
    GitCompareArrowsIcon,
    GlobeIcon,
    ImageIcon,
    LibraryBigIcon,
    PlusIcon,
    SparklesIcon,
    Trash2Icon,
    UploadIcon,
} from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { cn } from '@/lib/utils';
import { uploadAttachment } from '@/lib/attachments';
import { insertIntoComposer } from '@/lib/review-comments';
import { openCompare } from '@/lib/ui-state';
import { Empty } from './empty';
import { Button } from './ui/button';
import { Checkbox, Input, Select, Switch, Textarea } from './ui/form';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger, Tip } from './ui/primitives';
import { LoadError, SkeletonGrid } from './ui/loading';

/**
 * The References tab (.plans/forge-portal-builder.md §7.6): the workspace's references/ in the Files tab's look
 * (T3's FileBrowserPanel toolbar, h-10 with a bottom border), as a thumbnail grid. Add files (copied into a new
 * reference), link a folder (typed path: browsers can't hand over paths, as with the certificate fields), or capture
 * a URL with the capture browser (the user's own capture: no approval row). A reference opens to its detail: the
 * images by width and mode, title, the license select (study-only by default), notes, the cached description (the
 * vision helper makes one for models without vision), files, "Open in Compare" (the Compare tab at the shown
 * capture's width and mode), "Mention in chat" (`@ref:<id>`, a context chip) and Remove.
 */

/** A reference as the list returns it. */
type Ref = {
    id: string;
    title: string;
    kind: string;
    files: string[];
    source: { url?: string; path?: string };
    license: string;
    notes?: string;
    description?: string;
    descriptions?: Record<string, string>;
    widths?: number[];
    modes?: string[];
    mainImage: string;
};

const LICENSES = [
    { value: 'study-only', label: 'Study only' },
    { value: 'own', label: 'Our own' },
    { value: 'permissive', label: 'Permissive' },
];

const KIND_LABEL: Record<string, string> = {
    image: 'Images',
    url: 'Page capture',
    instance: 'Instance page',
    source: 'Source',
};

/** A reference image's URL (served through the reference read rules). */
const refImage = (projectId: string, id: string, file: string) =>
    `/api/refs/${encodeURIComponent(projectId)}/${encodeURIComponent(id)}/file?path=${encodeURIComponent(file)}`;

/**
 * The tab.
 * @param props.projectId the project
 */
export function ReferencesTab({ projectId }: { projectId: string }) {
    const trpc = useTRPC();
    const list = useQuery(trpc.refs.list.queryOptions({ projectId }));
    const [open, setOpen] = React.useState<string | null>(null);
    const [form, setForm] = React.useState<'capture' | 'link' | null>(null);
    const refs = (list.data?.refs || []) as Ref[];
    const current = open ? refs.find((r) => r.id === open) : null;
    if (current)
        return (
            <RefDetail
                projectId={projectId}
                r={current}
                helper={list.data?.describeHelper}
                onBack={() => setOpen(null)}
            />
        );
    return (
        <div className="flex h-full min-h-0 flex-col bg-background">
            <Toolbar projectId={projectId} count={refs.length} canCapture={!!list.data?.canCapture} onForm={setForm} />
            {form === 'capture' && (
                <CaptureForm projectId={projectId} onDone={(id) => (setForm(null), id && setOpen(id))} />
            )}
            {form === 'link' && <LinkForm projectId={projectId} onDone={(id) => (setForm(null), id && setOpen(id))} />}
            <div className="min-h-0 flex-1 overflow-y-auto">
                {list.isLoading ? (
                    <SkeletonGrid
                        count={6}
                        label="Loading the references…"
                        className="grid-cols-[repeat(auto-fill,minmax(9.5rem,1fr))] p-3"
                        media="aspect-[4/3] w-full rounded-md"
                    />
                ) : list.error && !list.data ? (
                    <LoadError
                        title="Couldn't load the references"
                        error={list.error}
                        onRetry={() => void list.refetch()}
                    />
                ) : refs.length === 0 ? (
                    <Empty icon={LibraryBigIcon} title="No references yet">
                        Screenshots, captured pages and source folders to match. They stay in references/ (gitignored,
                        never pushed); the agent reads them with ref_list, ref_view and ref_read.
                    </Empty>
                ) : (
                    <div className="grid grid-cols-[repeat(auto-fill,minmax(9.5rem,1fr))] gap-3 p-3">
                        {refs.map((r) => (
                            <button
                                key={r.id}
                                type="button"
                                onClick={() => setOpen(r.id)}
                                className="group/ref flex min-w-0 cursor-pointer flex-col overflow-hidden rounded-lg border border-border/80 bg-card text-left shadow-xs/5 transition-colors hover:border-border hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                            >
                                <span className="relative flex aspect-[4/3] w-full items-center justify-center overflow-hidden border-b border-border/60 bg-muted/50">
                                    {r.mainImage ? (
                                        <img
                                            src={refImage(projectId, r.id, r.mainImage)}
                                            alt=""
                                            loading="lazy"
                                            className="size-full object-cover object-top"
                                        />
                                    ) : r.source.path ? (
                                        <FolderSymlinkIcon className="size-6 text-icon-muted" />
                                    ) : (
                                        <FileIcon className="size-6 text-icon-muted" />
                                    )}
                                </span>
                                <span className="flex min-w-0 flex-col gap-0.5 px-2 py-1.5">
                                    <span className="truncate text-xs font-medium text-foreground">{r.title}</span>
                                    <span className="truncate text-2xs text-muted-foreground">
                                        {KIND_LABEL[r.kind] || r.kind} ·{' '}
                                        {LICENSES.find((l) => l.value === r.license)?.label || r.license}
                                    </span>
                                </span>
                            </button>
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
}

/** The toolbar: the count and Add (files, folder link, URL capture). */
function Toolbar({
    projectId,
    count,
    canCapture,
    onForm,
}: {
    projectId: string;
    count: number;
    canCapture: boolean;
    onForm: (f: 'capture' | 'link' | null) => void;
}) {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const picker = React.useRef<HTMLInputElement>(null);
    const save = useMutation(trpc.refs.fromAttachments.mutationOptions());
    const [busy, setBusy] = React.useState('');
    const [error, setError] = React.useState('');
    /** Uploads the picked files through the attachment store, then keeps them as one new reference. */
    const addFiles = async (files: File[]) => {
        if (!files.length) return;
        setBusy(`Adding ${files.length} file${files.length === 1 ? '' : 's'}…`);
        setError('');
        try {
            const ids: string[] = [];
            for (const f of files) ids.push((await uploadAttachment(projectId, f)).id);
            await save.mutateAsync({ projectId, attachmentIds: ids });
            qc.invalidateQueries({ queryKey: trpc.refs.list.pathKey() });
        } catch (e) {
            setError(String((e as Error).message || e));
        } finally {
            setBusy('');
        }
    };
    return (
        <>
            <div className="flex h-10 min-h-10 shrink-0 items-center gap-1 border-b border-border/60 bg-background px-2">
                <LibraryBigIcon className="ms-1 size-3.5 text-icon-muted" />
                <span className="ms-1 text-xs font-medium">References</span>
                <span className="text-xs text-muted-foreground tabular-nums">{count || ''}</span>
                {busy && <span className="ms-2 truncate text-xs text-muted-foreground">{busy}</span>}
                <span className="ms-auto" />
                <MenuRoot>
                    <MenuTrigger render={<Button size="xs" variant="ghost" aria-label="Add a reference" />}>
                        <PlusIcon />
                        Add
                    </MenuTrigger>
                    <MenuContent align="end" sideOffset={6} className="min-w-52">
                        <MenuItem onClick={() => picker.current?.click()}>
                            <UploadIcon />
                            Add files…
                        </MenuItem>
                        <MenuItem onClick={() => onForm('link')}>
                            <FolderSymlinkIcon />
                            Link a folder…
                        </MenuItem>
                        <MenuItem disabled={!canCapture} onClick={() => onForm('capture')}>
                            <CameraIcon />
                            Capture a URL…
                        </MenuItem>
                    </MenuContent>
                </MenuRoot>
                <input
                    ref={picker}
                    type="file"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                        const files = Array.from(e.currentTarget.files ?? []);
                        e.currentTarget.value = '';
                        void addFiles(files);
                    }}
                />
            </div>
            {error && (
                <div className="border-b border-border/60 px-3 py-2 text-xs text-destructive-foreground">{error}</div>
            )}
        </>
    );
}

/** A small labeled row of a form. */
function Row({ label, children }: { label: string; children: React.ReactNode }) {
    return (
        <label className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">{label}</span>
            {children}
        </label>
    );
}

/**
 * Capture URL: the URL, widths, light and dark, and "page of the instance" (the profile's UI session).
 * @param props.onDone called with the new reference id (or null on Cancel)
 */
function CaptureForm({ projectId, onDone }: { projectId: string; onDone: (id: string | null) => void }) {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const capture = useMutation(trpc.refs.capture.mutationOptions());
    const [url, setUrl] = React.useState('');
    const [widths, setWidths] = React.useState('1440, 390');
    const [light, setLight] = React.useState(true);
    const [dark, setDark] = React.useState(false);
    const [instance, setInstance] = React.useState(false);
    const submit = () => {
        const w = widths
            .split(/[\s,]+/)
            .filter(Boolean)
            .map(Number);
        capture.mutate(
            {
                projectId,
                url: url.trim(),
                widths: w,
                modes: [...(light ? ['light' as const] : []), ...(dark ? ['dark' as const] : [])],
                instance,
            },
            {
                onSuccess: (r: any) => {
                    qc.invalidateQueries({ queryKey: trpc.refs.list.pathKey() });
                    onDone(r.id);
                },
            }
        );
    };
    return (
        <form
            className="flex shrink-0 flex-col gap-2.5 border-b border-border/60 bg-muted/30 p-3"
            onSubmit={(e) => {
                e.preventDefault();
                submit();
            }}
        >
            <div className="flex items-center gap-1.5 text-xs font-medium">
                <CameraIcon className="size-3.5 text-icon-muted" /> Capture a URL
            </div>
            <Row label={instance ? 'Path on the instance' : 'URL'}>
                <Input
                    autoFocus
                    size="compact"
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    placeholder={instance ? '/esc' : 'https://example.com'}
                />
            </Row>
            <div className="flex flex-wrap items-end gap-3">
                <Row label="Widths">
                    <Input
                        size="compact"
                        className="w-32"
                        mono
                        value={widths}
                        onChange={(e) => setWidths(e.target.value)}
                    />
                </Row>
                <label className="flex h-7 items-center gap-1.5 text-xs">
                    <Checkbox checked={light} onCheckedChange={(v) => setLight(!!v)} /> Light
                </label>
                <label className="flex h-7 items-center gap-1.5 text-xs">
                    <Checkbox checked={dark} onCheckedChange={(v) => setDark(!!v)} /> Dark
                </label>
                <label className="flex h-7 items-center gap-1.5 text-xs">
                    <Switch checked={instance} onCheckedChange={(v) => setInstance(!!v)} /> Page of the instance
                </label>
            </div>
            <p className="text-2xs leading-normal text-muted-foreground">
                The capture browser has its own profile and keeps no cookies; an instance page uses this workspace’s
                profile session, read-only. Saves screenshots, the DOM without scripts and landmark styles.
            </p>
            {capture.error && <div className="text-xs text-destructive-foreground">{capture.error.message}</div>}
            <div className="flex justify-end gap-2">
                <Button size="xs" variant="outline" onClick={() => onDone(null)}>
                    Cancel
                </Button>
                <Button size="xs" type="submit" disabled={!url.trim() || (!light && !dark) || capture.isPending}>
                    {capture.isPending ? 'Capturing…' : 'Capture'}
                </Button>
            </div>
        </form>
    );
}

/**
 * Link a folder: an absolute path (read-only, never copied).
 * @param props.onDone called with the new reference id (or null on Cancel)
 */
function LinkForm({ projectId, onDone }: { projectId: string; onDone: (id: string | null) => void }) {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const link = useMutation(trpc.refs.link.mutationOptions());
    const [path, setPath] = React.useState('');
    const [license, setLicense] = React.useState('study-only');
    return (
        <form
            className="flex shrink-0 flex-col gap-2.5 border-b border-border/60 bg-muted/30 p-3"
            onSubmit={(e) => {
                e.preventDefault();
                link.mutate(
                    { projectId, path: path.trim(), license: license as any },
                    {
                        onSuccess: (r: any) => {
                            qc.invalidateQueries({ queryKey: trpc.refs.list.pathKey() });
                            onDone(r.id);
                        },
                    }
                );
            }}
        >
            <div className="flex items-center gap-1.5 text-xs font-medium">
                <FolderSymlinkIcon className="size-3.5 text-icon-muted" /> Link a folder
            </div>
            <Row label="Folder (absolute path)">
                <Input
                    autoFocus
                    size="compact"
                    mono
                    value={path}
                    onChange={(e) => setPath(e.target.value)}
                    placeholder="C:\src\my-old-site"
                />
            </Row>
            <Row label="License">
                <Select size="xs" value={license} onChange={setLicense} options={LICENSES} aria-label="License" />
            </Row>
            <p className="text-2xs leading-normal text-muted-foreground">
                A link, not a copy: the agent reads it with ref_read, read-only and inside the folder only.
            </p>
            {link.error && <div className="text-xs text-destructive-foreground">{link.error.message}</div>}
            <div className="flex justify-end gap-2">
                <Button size="xs" variant="outline" onClick={() => onDone(null)}>
                    Cancel
                </Button>
                <Button size="xs" type="submit" disabled={!path.trim() || link.isPending}>
                    Link
                </Button>
            </div>
        </form>
    );
}

/**
 * One reference: images, title, license, notes, description, files, Mention in chat, Remove.
 * @param props.r the reference
 * @param props.helper the vision helper (its model, or why there is none)
 * @param props.onBack back to the grid
 */
function RefDetail({
    projectId,
    r,
    helper,
    onBack,
}: {
    projectId: string;
    r: Ref;
    helper?: { model?: string; error?: string };
    onBack: () => void;
}) {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const update = useMutation(trpc.refs.update.mutationOptions());
    const remove = useMutation(trpc.refs.remove.mutationOptions());
    const describe = useMutation(trpc.refs.describe.mutationOptions());
    const images = r.files.filter((f) => /\.(png|jpe?g|gif|webp)$/i.test(f));
    const [shown, setShown] = React.useState(r.mainImage || images[0] || '');
    const [title, setTitle] = React.useState(r.title);
    const [notes, setNotes] = React.useState(r.notes || '');
    const [confirm, setConfirm] = React.useState(false);
    const [mentioned, setMentioned] = React.useState(false);
    const refresh = () => qc.invalidateQueries({ queryKey: trpc.refs.list.pathKey() });
    const save = (patch: { title?: string; license?: string; notes?: string }) =>
        update.mutate({ projectId, id: r.id, ...(patch as any) }, { onSuccess: refresh });
    const description = (shown && r.descriptions?.[shown]) || (shown === r.mainImage ? r.description : '') || '';
    return (
        <div className="flex h-full min-h-0 flex-col bg-background">
            <div className="flex h-10 min-h-10 shrink-0 items-center gap-1 border-b border-border/60 bg-background px-2">
                <Tip label="All references">
                    <button
                        type="button"
                        onClick={onBack}
                        aria-label="All references"
                        className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-icon-muted hover:bg-accent hover:text-foreground"
                    >
                        <ArrowLeftIcon className="size-3.5" />
                    </button>
                </Tip>
                <span className="min-w-0 truncate text-xs font-medium">{r.title}</span>
                <span className="truncate font-mono text-2xs text-muted-foreground">{r.id}</span>
                <span className="ms-auto" />
                <Tip label="Compare it with a page of the portal">
                    <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => {
                            // The shown capture's width and mode ("1440-dark.png"), else the reference's first.
                            const m = /^(\d+)-(light|dark)\.png$/.exec(shown || '');
                            openCompare({
                                ref: r.id,
                                width: m ? Number(m[1]) : r.widths?.[0],
                                mode: m ? (m[2] as 'light' | 'dark') : 'light',
                            });
                        }}
                    >
                        <GitCompareArrowsIcon />
                        Open in Compare
                    </Button>
                </Tip>
                <Tip label={mentioned ? 'Added to the composer' : `Mention in chat (@ref:${r.id})`}>
                    <Button size="xs" variant="ghost" onClick={() => setMentioned(insertIntoComposer(`@ref:${r.id} `))}>
                        <AtSignIcon />
                        Mention in chat
                    </Button>
                </Tip>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">
                {images.length > 0 && (
                    <div className="border-b border-border/60 bg-muted/40 p-3">
                        {images.length > 1 && (
                            <div className="mb-2 flex flex-wrap gap-1">
                                {images.map((f) => (
                                    <button
                                        key={f}
                                        type="button"
                                        onClick={() => setShown(f)}
                                        className={cn(
                                            'h-6 cursor-pointer rounded-md px-2 font-mono text-2xs',
                                            shown === f
                                                ? 'bg-accent text-foreground'
                                                : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
                                        )}
                                    >
                                        {f.replace(/\.png$/, '')}
                                    </button>
                                ))}
                            </div>
                        )}
                        <a href={refImage(projectId, r.id, shown)} target="_blank" rel="noreferrer" className="block">
                            <img
                                src={refImage(projectId, r.id, shown)}
                                alt={shown}
                                className="mx-auto max-h-80 w-auto max-w-full rounded-md border border-border/80 bg-background object-contain object-top shadow-xs/5"
                            />
                        </a>
                    </div>
                )}
                <div className="flex flex-col gap-3 p-3">
                    <Row label="Title">
                        <Input
                            size="compact"
                            value={title}
                            onChange={(e) => setTitle(e.target.value)}
                            onBlur={() => title.trim() && title !== r.title && save({ title })}
                        />
                    </Row>
                    <Row label="License">
                        <Select
                            size="xs"
                            value={r.license}
                            onChange={(v) => save({ license: v })}
                            options={LICENSES}
                            aria-label="License"
                        />
                    </Row>
                    <p className="-mt-1.5 text-2xs leading-normal text-muted-foreground">
                        {r.license === 'own'
                            ? 'Your own material: the agent may port its code.'
                            : r.license === 'permissive'
                              ? 'Permissively licensed: reuse follows its license.'
                              : 'Study only: the agent matches the look and behavior and writes its own code.'}
                    </p>
                    <Row label="Notes for the agent">
                        <Textarea
                            value={notes}
                            onChange={(e) => setNotes(e.target.value)}
                            onBlur={() => notes !== (r.notes || '') && save({ notes })}
                            placeholder="What to match: the header, the card grid, the empty states…"
                        />
                    </Row>
                    {(r.source.url || r.source.path) && (
                        <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                            {r.source.url ? (
                                <GlobeIcon className="size-3.5 shrink-0" />
                            ) : (
                                <FolderSymlinkIcon className="size-3.5 shrink-0" />
                            )}
                            <span className="truncate font-mono text-2xs" title={r.source.url || r.source.path}>
                                {r.source.url || r.source.path}
                            </span>
                        </div>
                    )}
                    {shown && (
                        <div className="flex flex-col gap-1.5 rounded-lg border border-border/80 bg-card p-2.5">
                            <div className="flex items-center gap-1.5 text-xs font-medium">
                                <ImageIcon className="size-3.5 text-icon-muted" />
                                Description
                                <span className="font-normal text-muted-foreground">for models without vision</span>
                                <span className="ms-auto" />
                                <Tip
                                    label={
                                        helper?.error ||
                                        (description
                                            ? `Describe again with ${helper?.model}`
                                            : `Describe with ${helper?.model}`)
                                    }
                                >
                                    <Button
                                        size="xs"
                                        variant="ghost"
                                        disabled={!!helper?.error || describe.isPending}
                                        onClick={() =>
                                            describe.mutate(
                                                { projectId, id: r.id, file: shown, force: !!description },
                                                { onSuccess: refresh }
                                            )
                                        }
                                    >
                                        <SparklesIcon />
                                        {describe.isPending ? 'Describing…' : description ? 'Again' : 'Describe'}
                                    </Button>
                                </Tip>
                            </div>
                            <div className="text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">
                                {describe.error
                                    ? describe.error.message
                                    : description ||
                                      'None yet. Made once by the helper model when a model that can’t see images views it.'}
                            </div>
                        </div>
                    )}
                    {r.files.length > 0 && (
                        <div className="flex flex-col">
                            <span className="mb-1 text-xs text-muted-foreground">Files</span>
                            {r.files.map((f) => (
                                <span
                                    key={f}
                                    className="flex h-6 items-center gap-1.5 font-mono text-2xs text-foreground/80"
                                >
                                    {/\.(png|jpe?g|gif|webp)$/i.test(f) ? (
                                        <ImageIcon className="size-3 text-icon-muted" />
                                    ) : (
                                        <FileIcon className="size-3 text-icon-muted" />
                                    )}
                                    {f}
                                </span>
                            ))}
                        </div>
                    )}
                    <div className="flex justify-end pt-1">
                        {confirm ? (
                            <span className="flex items-center gap-2 text-xs">
                                <span className="text-muted-foreground">
                                    Delete references/{r.id}/{r.source.path ? ' (the linked folder stays)' : ''}?
                                </span>
                                <Button size="xs" variant="outline" onClick={() => setConfirm(false)}>
                                    Keep
                                </Button>
                                <Button
                                    size="xs"
                                    variant="destructive"
                                    onClick={() =>
                                        remove.mutate(
                                            { projectId, id: r.id },
                                            {
                                                onSuccess: () => {
                                                    refresh();
                                                    onBack();
                                                },
                                            }
                                        )
                                    }
                                >
                                    Remove
                                </Button>
                            </span>
                        ) : (
                            <Button size="xs" variant="destructive-outline" onClick={() => setConfirm(true)}>
                                <Trash2Icon />
                                Remove
                            </Button>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}
