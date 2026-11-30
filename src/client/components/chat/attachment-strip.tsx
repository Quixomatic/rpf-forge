import * as React from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { BookmarkCheckIcon, BookmarkPlusIcon, CircleAlertIcon, ImageIcon, XIcon } from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { cn } from '@/lib/utils';
import { FileTypeIcon } from '@/lib/file-icons';
import { setUi } from '@/lib/ui-state';
import type { ComposerAttachment } from '@/lib/attachments';
import { formatBytes } from '#src/shared/attachments';
import { Button } from '#src/client/components/ui/button';
import { Tip } from '#src/client/components/ui/primitives';

/**
 * The composer's attachment strip (T3's ComposerAttachmentStrip): image tiles (h-16 w-16, rounded-lg, border) with a
 * close button top-right and "Preparing" while they upload, then non-image files as rows (type icon, name, size,
 * remove). Forge adds "Save to references" on each (bookmark), which copies the stored attachment into
 * references/<id>/ (the References tab, ref_list).
 */

/**
 * The "Save to references" button: copies stored attachments into a new reference; shows a check and the id after.
 * @param props.projectId the project
 * @param props.ids the attachment ids (one tile, or a sent message's images)
 * @param props.title the reference title (default the first file name)
 * @param props.className extra classes
 */
export function SaveToReferences({
    projectId,
    ids,
    title,
    className,
    variant = 'overlay',
}: {
    projectId: string;
    ids: string[];
    title?: string;
    className?: string;
    variant?: 'overlay' | 'ghost';
}) {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const save = useMutation(trpc.refs.fromAttachments.mutationOptions());
    const [saved, setSaved] = React.useState<string | null>(null);
    const label = saved
        ? `Saved as reference ${saved} (open References)`
        : save.error
          ? save.error.message
          : 'Save to references';
    return (
        <Tip label={label}>
            <button
                type="button"
                aria-label={label}
                disabled={!ids.length || save.isPending}
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => {
                    if (saved) return setUi({ panelOpen: true, panelTab: 'refs' });
                    save.mutate(
                        { projectId, attachmentIds: ids, ...(title ? { title } : {}) },
                        {
                            onSuccess: (r: any) => {
                                setSaved(r.id);
                                qc.invalidateQueries({ queryKey: trpc.refs.list.pathKey() });
                            },
                        }
                    );
                }}
                className={cn(
                    'flex size-5 cursor-pointer items-center justify-center rounded-md transition-colors disabled:opacity-60 [&_svg]:size-3',
                    variant === 'overlay'
                        ? 'bg-background/85 text-foreground shadow-xs hover:bg-background'
                        : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                    save.error && 'text-destructive-foreground',
                    className
                )}
            >
                {saved ? <BookmarkCheckIcon /> : save.error ? <CircleAlertIcon /> : <BookmarkPlusIcon />}
            </button>
        </Tip>
    );
}

/**
 * The strip above the prompt.
 * @param props.items the attachments
 * @param props.projectId the project (Save to references)
 * @param props.onRemove drops one
 * @param props.error the latest refusal (T3's thread error line)
 */
export function AttachmentStrip({
    items,
    projectId,
    onRemove,
    error,
}: {
    items: ComposerAttachment[];
    projectId?: string;
    onRemove: (key: string) => void;
    error?: string | null;
}) {
    const images = items.filter((a) => a.type === 'image');
    const files = items.filter((a) => a.type === 'file');
    if (!items.length && !error) return null;
    return (
        <div className="px-4 pt-3">
            {images.length > 0 && (
                <div className="mb-3 flex max-w-full flex-wrap gap-2">
                    {images.map((a) => (
                        <div
                            key={a.key}
                            className="group/attachment relative h-16 w-16 shrink-0 overflow-hidden rounded-lg border border-border/80 bg-background"
                            title={a.error || a.name}
                        >
                            {a.previewUrl ? (
                                <img src={a.previewUrl} alt={a.name} className="h-full w-full object-cover" />
                            ) : (
                                <span className="flex size-full items-center justify-center text-muted-foreground">
                                    <ImageIcon className="size-4" />
                                </span>
                            )}
                            {a.status === 'uploading' && (
                                <span className="pointer-events-none absolute inset-x-0 bottom-0 bg-background/85 px-1 text-center text-3xs text-foreground">
                                    Preparing
                                </span>
                            )}
                            {a.status === 'failed' && (
                                <span className="absolute inset-0 flex items-center justify-center bg-background/70 text-destructive-foreground">
                                    <CircleAlertIcon className="size-4" />
                                </span>
                            )}
                            {projectId && a.status === 'ready' && a.id && (
                                <SaveToReferences
                                    projectId={projectId}
                                    ids={[a.id]}
                                    className="absolute bottom-1 left-1 opacity-0 transition-opacity group-hover/attachment:opacity-100 focus-visible:opacity-100"
                                />
                            )}
                            <span className="absolute top-1 right-1 flex">
                                <button
                                    type="button"
                                    aria-label={`Remove ${a.name}`}
                                    onPointerDown={(e) => e.preventDefault()}
                                    onClick={() => onRemove(a.key)}
                                    className="flex size-5 cursor-pointer items-center justify-center rounded-md bg-background/85 text-foreground shadow-xs hover:bg-background [&_svg]:size-3"
                                >
                                    <XIcon />
                                </button>
                            </span>
                        </div>
                    ))}
                </div>
            )}
            {files.length > 0 && (
                <div className="mb-3 flex flex-col gap-1">
                    {files.map((a) => (
                        <div key={a.key} className="flex min-w-0 items-center gap-2 py-1 text-sm text-foreground">
                            <FileTypeIcon path={a.name} className="size-4" />
                            <span className="min-w-0 flex-1 truncate" title={a.error || a.name}>
                                {a.name}
                            </span>
                            <span
                                className={cn(
                                    'shrink-0 text-xs tabular-nums',
                                    a.status === 'failed' ? 'text-destructive-foreground' : 'text-muted-foreground'
                                )}
                            >
                                {a.status === 'uploading'
                                    ? 'Preparing'
                                    : a.status === 'failed'
                                      ? 'Failed'
                                      : a.source === 'pasted-text'
                                        ? `Pasted text · ${formatBytes(a.sizeBytes)}`
                                        : formatBytes(a.sizeBytes)}
                            </span>
                            {projectId && a.status === 'ready' && a.id && (
                                <SaveToReferences
                                    projectId={projectId}
                                    ids={[a.id]}
                                    variant="ghost"
                                    className="size-6"
                                />
                            )}
                            <Button
                                variant="ghost"
                                size="icon-xs"
                                aria-label={`Remove ${a.name}`}
                                onPointerDown={(e) => e.preventDefault()}
                                onClick={() => onRemove(a.key)}
                            >
                                <XIcon />
                            </Button>
                        </div>
                    ))}
                </div>
            )}
            {error && <div className="mb-2 text-xs text-destructive-foreground">{error}</div>}
        </div>
    );
}
