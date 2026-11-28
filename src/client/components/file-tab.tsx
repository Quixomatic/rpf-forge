import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FileIcon } from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { useUi } from '@/lib/ui-state';
import { Empty } from './empty';
import { Spinner } from './ui/activity';
import { Button } from './ui/button';
import { Badge } from './ui/primitives';

const FileEditor = React.lazy(() => import('./file-editor'));

/**
 * The File tab (design §6): the file opened from the tree or the Diff tab, in CodeMirror. A save writes the file and
 * records it in the ledger as a human edit; it's refused when the file changed since it was opened (then Reload).
 * Engine-owned files (`forge.workspace.json`, `.forge/`) open read-only.
 */
export function FileTab({ projectId }: { projectId: string }) {
    const trpc = useTRPC();
    const qc = useQueryClient();
    const ui = useUi();
    const path = ui.openFile;
    const file = useQuery({
        ...trpc.files.read.queryOptions({ projectId, path }),
        enabled: !!path,
        staleTime: Infinity,
    });
    const [text, setText] = React.useState<string | null>(null);
    const [error, setError] = React.useState('');
    const save = useMutation(trpc.files.write.mutationOptions());
    const dirty = text !== null && file.data && text !== file.data.content;
    React.useEffect(() => {
        setText(null);
        setError('');
    }, [path, file.data?.hash]);
    if (!path)
        return (
            <Empty icon={FileIcon} title="No file open">
                Open a file from the Files tab, or Edit from a diff.
            </Empty>
        );
    if (file.isLoading)
        return (
            <div className="flex h-full items-center justify-center">
                <Spinner size="sm" muted />
            </div>
        );
    if (file.error) return <div className="p-4 text-sm text-destructive-foreground">{file.error.message}</div>;
    const d = file.data!;
    const doSave = async () => {
        if (!dirty || d.readOnly) return;
        try {
            await save.mutateAsync({ projectId, path: d.path, content: text!, baseHash: d.hash });
            setError('');
            await qc.invalidateQueries({ queryKey: trpc.files.read.queryKey({ projectId, path }) });
        } catch (e) {
            setError((e as Error).message);
        }
    };
    return (
        <div className="flex h-full flex-col">
            <div className="flex h-9 shrink-0 items-center gap-2 border-b px-3 text-xs">
                <span className="min-w-0 flex-1 truncate font-mono">
                    {d.path}
                    {dirty && <span className="ml-1 text-warning-foreground">●</span>}
                </span>
                {d.readOnly && <Badge variant="outline">read-only</Badge>}
                {error && <span className="truncate text-destructive-foreground">{error}</span>}
                {error && (
                    <Button
                        size="xs"
                        variant="outline"
                        onClick={() =>
                            qc.invalidateQueries({ queryKey: trpc.files.read.queryKey({ projectId, path }) })
                        }
                    >
                        Reload
                    </Button>
                )}
                <Button size="xs" disabled={!dirty || !!d.readOnly || save.isPending} onClick={doSave}>
                    Save
                </Button>
            </div>
            <div className="min-h-0 flex-1">
                {d.binary || d.tooLarge ? (
                    <Empty icon={FileIcon} title={d.binary ? 'Binary file' : 'File too large'}>
                        {Math.round(d.size / 1024)} KB, not shown in the editor.
                    </Empty>
                ) : (
                    <React.Suspense
                        fallback={
                            <div className="flex h-full items-center justify-center">
                                <Spinner size="sm" muted />
                            </div>
                        }
                    >
                        <FileEditor
                            key={`${d.path}:${d.hash}`}
                            path={d.path}
                            content={d.content}
                            readOnly={!!d.readOnly}
                            onChange={setText}
                            onSave={doSave}
                        />
                    </React.Suspense>
                )}
            </div>
        </div>
    );
}
