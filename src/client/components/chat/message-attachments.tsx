import { DownloadIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { FileTypeIcon } from '@/lib/file-icons';
import { attachmentUrl, partAttachmentId } from '@/lib/attachments';
import { isSupportedImage } from '#src/shared/attachments';
import { SaveToReferences } from './attachment-strip';
import { Tip } from '#src/client/components/ui/primitives';

/**
 * A sent message's attachments (T3's TimelineUserMessageRow media and file cards): images above the bubble (one image
 * at h-48 in a rounded-2xl frame, several in a two-column grid of 4:3 tiles, w-80), then files as cards (w-64,
 * rounded-2xl on the message surface: the type icon in a tile, the name, the extension). Images open full size in a
 * new tab; files download. Forge adds "Save to references" on hover.
 */

/** One stored attachment of a message. */
interface Item {
    id: string;
    name: string;
    mediaType: string;
}

/**
 * The attachments of a message's file parts (only stored attachments; anything else is ignored).
 * @param parts the message parts
 */
export function messageAttachments(parts: any[]): Item[] {
    return parts
        .filter((p) => p.type === 'file')
        .map((p) => ({
            id: partAttachmentId(p) || '',
            name: String(p.filename || 'file'),
            mediaType: String(p.mediaType || ''),
        }))
        .filter((a) => a.id);
}

/**
 * The media block and file cards.
 * @param props.items the attachments
 * @param props.projectId the project
 */
export function MessageAttachments({ items, projectId }: { items: Item[]; projectId: string }) {
    const images = items.filter((a) => isSupportedImage(a.mediaType));
    const files = items.filter((a) => !isSupportedImage(a.mediaType));
    if (!items.length) return null;
    const lone = images.length === 1;
    return (
        <div className="flex flex-col items-end gap-1">
            {images.length > 0 && (
                <div className={cn('grid', lone ? 'max-w-full' : 'w-80 max-w-full grid-cols-2 gap-2')}>
                    {images.map((a) => (
                        <div
                            key={a.id}
                            className={cn(
                                'group/media relative overflow-hidden rounded-2xl bg-background/70 ring-1 ring-[var(--bubble-ring)] ring-inset',
                                !lone && 'aspect-[4/3]'
                            )}
                        >
                            <a
                                href={attachmentUrl(projectId, a.id)}
                                target="_blank"
                                rel="noreferrer"
                                className="block h-full w-full cursor-zoom-in"
                                aria-label={`Open ${a.name}`}
                            >
                                <img
                                    src={attachmentUrl(projectId, a.id)}
                                    alt={a.name}
                                    loading="lazy"
                                    decoding="async"
                                    className={cn(
                                        'block',
                                        lone
                                            ? 'h-48 w-auto max-w-full min-w-24 object-contain'
                                            : 'size-full object-cover'
                                    )}
                                />
                            </a>
                            <SaveToReferences
                                projectId={projectId}
                                ids={[a.id]}
                                className="absolute bottom-1.5 left-1.5 opacity-0 transition-opacity group-hover/media:opacity-100 focus-visible:opacity-100"
                            />
                        </div>
                    ))}
                </div>
            )}
            {files.map((a) => {
                const ext = /\.([a-z0-9]{1,8})$/i.exec(a.name)?.[1]?.toUpperCase() || 'File';
                return (
                    <div
                        key={a.id}
                        className="flex w-64 max-w-full items-center gap-1 rounded-2xl bg-message py-2 ps-2 pe-1 text-message-foreground ring-1 ring-[var(--bubble-ring)] ring-inset"
                    >
                        <span className="flex min-w-0 flex-1 items-center gap-3">
                            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-background/60">
                                <FileTypeIcon path={a.name} className="size-4" />
                            </span>
                            <span className="min-w-0 flex-1">
                                <span className="block truncate text-sm font-medium">{a.name}</span>
                                <span className="block text-xs text-muted-foreground">
                                    {/^pasted-text(-\d+)?\.txt$/.test(a.name) ? 'Pasted text' : ext}
                                </span>
                            </span>
                        </span>
                        <SaveToReferences projectId={projectId} ids={[a.id]} variant="ghost" className="size-6" />
                        <Tip label={`Download ${a.name}`}>
                            <a
                                href={`${attachmentUrl(projectId, a.id)}?download=1`}
                                aria-label={`Download ${a.name}`}
                                className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground [&_svg]:size-3.5"
                            >
                                <DownloadIcon />
                            </a>
                        </Tip>
                    </div>
                );
            })}
        </div>
    );
}
