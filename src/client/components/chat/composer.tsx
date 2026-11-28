import * as React from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { BotIcon, CheckIcon, ChevronDownIcon, LockIcon, PaperclipIcon, ShieldIcon } from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { cn } from '@/lib/utils';
import { Button } from '../ui/button';
import { MenuContent, MenuItem, MenuLabel, MenuRoot, MenuSeparator, MenuTrigger, Tip } from '../ui/primitives';

/**
 * The composer (design §3.4): the input, then a footer with attachments, the model picker, the Safety chip, the
 * chat's cost and send / stop. While an approval is pending its actions replace the send row.
 */

export interface ModelChoice {
    connectionId: string;
    model: string;
}

/** A pending approval shown in the composer's action row. */
export interface PendingApproval {
    id: string;
    summary: string;
}

/** A compact chip in the composer footer (h-6, muted until hover). */
const chip =
    'inline-flex h-6 items-center gap-1 rounded-[var(--control-radius)] px-[7px] text-xs font-normal text-foreground/70 outline-none hover:bg-accent hover:text-foreground data-[popup-open]:bg-accent dark:text-muted-foreground [&_svg]:size-3.5';

/** The model picker: connections grouped, models under each; unready ones point to Settings. */
export function ModelPicker({ value, onChange }: { value: ModelChoice | null; onChange: (m: ModelChoice) => void }) {
    const trpc = useTRPC();
    const groups = useQuery(trpc.models.queryOptions());
    const current = groups.data
        ?.find((g) => g.connectionId === value?.connectionId)
        ?.models.find((m) => m.id === value?.model);
    if (groups.data && groups.data.length === 0)
        return (
            <Link to="/settings/$section" params={{ section: 'providers' }} className={chip}>
                <BotIcon /> Connect a provider
            </Link>
        );
    return (
        <MenuRoot>
            <MenuTrigger className={chip}>
                <BotIcon />
                <span className="max-w-40 truncate">{current?.name || value?.model || 'Choose a model'}</span>
                <ChevronDownIcon className="!size-3 opacity-60" />
            </MenuTrigger>
            <MenuContent side="top" align="end" className="min-w-56">
                {groups.data?.map((g, gi) => (
                    <React.Fragment key={g.connectionId}>
                        {gi > 0 && <MenuSeparator />}
                        <MenuLabel>
                            {g.name}
                            {!g.ready && <span className="ml-1 text-warning-foreground">· no key</span>}
                        </MenuLabel>
                        {g.models.map((m) => {
                            const on = value?.connectionId === g.connectionId && value.model === m.id;
                            return (
                                <MenuItem
                                    key={m.id}
                                    disabled={!g.ready}
                                    onClick={() => onChange({ connectionId: g.connectionId, model: m.id })}
                                >
                                    <span className="flex-1">{m.name || m.id}</span>
                                    {on && <CheckIcon className="!text-foreground" />}
                                </MenuItem>
                            );
                        })}
                    </React.Fragment>
                ))}
            </MenuContent>
        </MenuRoot>
    );
}

/** The Safety chip (replaces a permissions-mode picker): Safe by default; its menu explains the rules. */
function SafetyChip() {
    return (
        <MenuRoot>
            <MenuTrigger className={chip}>
                <LockIcon />
                Safe
                <ChevronDownIcon className="!size-3 opacity-60" />
            </MenuTrigger>
            <MenuContent side="top" align="end" className="w-80">
                <MenuLabel>Safety for this chat</MenuLabel>
                <div className="px-2 pb-2 text-xs leading-normal text-muted-foreground">
                    File edits in the project run and can be undone. Deletes, commands outside the read-only list and
                    every instance change wait for your approval.
                </div>
                <MenuSeparator />
                <MenuItem disabled>
                    <ShieldIcon /> <span className="flex-1">Remote writes</span>
                    <span className="text-xs text-muted-foreground">off · F2</span>
                </MenuItem>
                <MenuItem disabled>
                    <ShieldIcon /> <span className="flex-1">Browser writes</span>
                    <span className="text-xs text-muted-foreground">off · F2</span>
                </MenuItem>
            </MenuContent>
        </MenuRoot>
    );
}

/**
 * The composer.
 * @param onSend called with the trimmed text
 * @param pending an approval waiting for an answer (swaps the actions)
 */
export function Composer({
    onSend,
    onStop,
    running,
    model,
    onModel,
    pending,
    onAnswer,
    cost,
    autoFocus,
    placeholder = 'Ask anything. @ files, / commands',
    banner,
}: {
    onSend: (text: string) => void;
    onStop?: () => void;
    running?: boolean;
    model: ModelChoice | null;
    onModel: (m: ModelChoice) => void;
    pending?: PendingApproval | null;
    onAnswer?: (approved: boolean) => void;
    cost?: string;
    autoFocus?: boolean;
    placeholder?: string;
    banner?: React.ReactNode;
}) {
    const [text, setText] = React.useState('');
    const ta = React.useRef<HTMLTextAreaElement>(null);
    // Auto-grow up to the max height (scrolls after that).
    React.useLayoutEffect(() => {
        const el = ta.current;
        if (!el) return;
        el.style.height = '0px';
        el.style.height = Math.min(el.scrollHeight, 208) + 'px';
    }, [text]);
    const send = () => {
        const t = text.trim();
        if (!t || running) return;
        onSend(t);
        setText('');
    };
    return (
        <div className="mx-auto w-full max-w-[var(--chat-max)]">
            {banner && (
                <div className="mx-[1.375rem] rounded-t-lg border border-b-0 border-warning/30 bg-warning/8 px-3 py-1.5 text-xs text-warning-foreground dark:bg-warning/16">
                    {banner}
                </div>
            )}
            <div className="composer-surface relative isolate rounded-2xl shadow-[var(--shadow-composer)]">
                <div className="px-4 pt-3.5 pb-2">
                    <textarea
                        ref={ta}
                        autoFocus={autoFocus}
                        value={text}
                        rows={2}
                        onChange={(e) => setText(e.target.value)}
                        onKeyDown={(e) => {
                            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                                e.preventDefault();
                                send();
                            }
                        }}
                        placeholder={pending ? 'Answer the approval first, or type to send after it' : placeholder}
                        className="block max-h-52 min-h-[2lh] w-full resize-none bg-transparent text-sm leading-relaxed text-foreground outline-none placeholder:text-muted-foreground"
                    />
                </div>
                {pending ? (
                    <div className="flex items-center gap-2 px-3 pb-2.5">
                        <ShieldIcon className="size-3.5 text-warning-foreground" />
                        <span className="min-w-0 flex-1 truncate text-xs">
                            <span className="text-warning-foreground">Waiting for approval</span>
                            <span className="text-muted-foreground"> · {pending.summary}</span>
                        </span>
                        <Button size="xs" variant="outline" onClick={() => onAnswer?.(false)}>
                            Decline
                        </Button>
                        <Button size="xs" onClick={() => onAnswer?.(true)}>
                            Approve
                        </Button>
                    </div>
                ) : (
                    <div className="flex items-center gap-0.5 px-2 pb-2">
                        <Tip label="Attach files (coming soon)">
                            <Button variant="ghost" size="icon-sm" disabled>
                                <PaperclipIcon />
                            </Button>
                        </Tip>
                        {/* The controls sit right, next to send (the reference layout); the cost leads them. */}
                        <span className="ml-auto pr-1.5 text-xs text-muted-foreground tabular-nums">{cost}</span>
                        <SafetyChip />
                        <ModelPicker value={model} onChange={onModel} />
                        <span className="w-1" />
                        {running ? (
                            <Tip label="Interrupt">
                                <button
                                    onClick={onStop}
                                    aria-label="Stop generation"
                                    className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-destructive/90 text-white shadow-xs shadow-destructive/24 inset-shadow-[0_1px_rgb(255_255_255/16%)] transition-colors duration-150 hover:bg-destructive active:shadow-none active:inset-shadow-[0_1px_rgb(0_0_0/8%)]"
                                >
                                    <svg
                                        width="12"
                                        height="12"
                                        viewBox="0 0 12 12"
                                        fill="currentColor"
                                        aria-hidden="true"
                                    >
                                        <rect x="2" y="2" width="8" height="8" rx="1.5" />
                                    </svg>
                                </button>
                            </Tip>
                        ) : (
                            <button
                                onClick={send}
                                disabled={!text.trim() || !model}
                                aria-label="Send"
                                title="Send (Enter)"
                                className="relative isolate flex size-9 items-center justify-center overflow-hidden rounded-full bg-primary text-primary-foreground shadow-xs transition-all duration-150 enabled:cursor-pointer enabled:shadow-primary/24 enabled:inset-shadow-[0_1px_rgb(255_255_255/16%)] hover:scale-105 hover:bg-[color-mix(in_srgb,var(--primary)_90%,var(--background))] active:shadow-none active:inset-shadow-[0_1px_rgb(0_0_0/8%)] disabled:pointer-events-none disabled:bg-foreground/12 disabled:text-muted-foreground disabled:shadow-none sm:size-8"
                            >
                                <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                                    <path
                                        d="M7 11.5V2.5M7 2.5L3 6.5M7 2.5L11 6.5"
                                        stroke="currentColor"
                                        strokeWidth="1.8"
                                        strokeLinecap="round"
                                        strokeLinejoin="round"
                                    />
                                </svg>
                            </button>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
}
