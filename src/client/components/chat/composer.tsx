import * as React from 'react';
import { useQuery } from '@tanstack/react-query';
import { SettingsLink } from '@/lib/settings-nav';
import {
    BotIcon,
    CheckIcon,
    ChevronDownIcon,
    EllipsisIcon,
    LockIcon,
    Minimize2Icon,
    PaperclipIcon,
    ShieldAlertIcon,
    ShieldIcon,
} from 'lucide-react';
import { useTRPC } from '@/lib/trpc';
import { cn } from '@/lib/utils';
import { Button } from '../ui/button';
import { ProviderIcon } from '../provider-icons';
import { MenuContent, MenuItem, MenuLabel, MenuRoot, MenuSeparator, MenuTrigger, Tip } from '../ui/primitives';

/**
 * The composer (design §3.4): the input, then a footer with attachments, the model picker, the Safety chip, the
 * chat's cost and send / stop. While an approval is pending its actions replace the send row.
 */

export interface ModelChoice {
    connectionId: string;
    model: string;
    /** The Reasoning level ('' / absent = the model's default). */
    effort?: string;
}

/** A pending approval shown in the composer's action row. */
export interface PendingApproval {
    id: string;
    summary: string;
    /** "Always allow this session" is available (an ordinary command, not an instance-reaching one). */
    always?: boolean;
}

/** A compact chip in the composer footer (h-6, muted until hover). */
const chip =
    'inline-flex h-6 items-center gap-1 rounded-[var(--control-radius)] px-[7px] text-xs font-normal text-foreground/70 outline-none hover:bg-accent hover:text-foreground data-[popup-open]:bg-accent dark:text-muted-foreground [&_svg]:size-3.5';

/**
 * A provider's mark for the model chip and menus (brand marks in their colors, see provider-icons.tsx), with the
 * connection's initials badge when it has an accent or shares its kind with another connection.
 */
export function ProviderGlyph({
    kind,
    name,
    accent,
    badge,
}: {
    kind?: string;
    name?: string;
    accent?: string;
    badge?: boolean;
}) {
    return <ProviderIcon kind={kind} name={name} accent={accent} badge={badge} />;
}

/** A model's Reasoning option (Claude: low … max, Ultrathink). */
interface EffortOption {
    id: string;
    label: string;
    description?: string;
}

/** Short word for the trigger's effort suffix ("High", "Max" …). */
const effortWord = (efforts: EffortOption[], id?: string) => efforts.find((e) => e.id === id)?.label || '';

/**
 * The model picker (the reference app's provider model picker): the trigger shows the provider glyph, the model and
 * its reasoning level; the popup lists connections and their models, and, for models with reasoning levels, a
 * Reasoning column on the right (w-48, muted) with the model's default marked. Unready connections point to
 * Settings.
 */
export function ModelPicker({ value, onChange }: { value: ModelChoice | null; onChange: (m: ModelChoice) => void }) {
    const trpc = useTRPC();
    const groups = useQuery(trpc.models.queryOptions());
    const group = groups.data?.find((g) => g.connectionId === value?.connectionId);
    const current = group?.models.find((m) => m.id === value?.model) as
        | ({ id: string; name?: string; defaultEffort?: string } & Record<string, unknown>)
        | undefined;
    const efforts: EffortOption[] = (group as any)?.efforts || [];
    const defaultEffort = current?.defaultEffort || '';
    const shownEffort = value?.effort || defaultEffort;
    if (groups.data && groups.data.length === 0)
        return (
            <SettingsLink section="providers" className={chip}>
                <BotIcon /> Connect a provider
            </SettingsLink>
        );
    return (
        <MenuRoot>
            <MenuTrigger className={cn(chip, 'max-w-48 sm:max-w-56')}>
                {group ? (
                    <ProviderGlyph kind={group.kind} name={group.name} accent={group.accentColor} badge={group.badge} />
                ) : (
                    <BotIcon />
                )}
                <span className="min-w-0 truncate">{current?.name || value?.model || 'Choose a model'}</span>
                {efforts.length > 0 && shownEffort && (
                    <span className="shrink-0 text-muted-foreground/80">{effortWord(efforts, shownEffort)}</span>
                )}
                <ChevronDownIcon className="!size-3 opacity-60" />
            </MenuTrigger>
            <MenuContent side="top" align="end" className={cn('min-w-56', efforts.length > 0 && 'p-0')}>
                <div className={cn(efforts.length > 0 && 'flex max-h-86.5')}>
                    <div className={cn(efforts.length > 0 && 'min-w-56 overflow-y-auto p-1')}>
                        {groups.data?.map((g, gi) => (
                            <React.Fragment key={g.connectionId}>
                                {gi > 0 && <MenuSeparator />}
                                <MenuLabel className="flex items-center gap-1.5">
                                    <ProviderGlyph kind={g.kind} name={g.name} accent={g.accentColor} badge={g.badge} />
                                    {g.name}
                                    {!g.ready && (
                                        <span className="ml-1 text-warning-foreground">
                                            · {g.kind === 'claude-subscription' ? 'not signed in' : 'no key'}
                                        </span>
                                    )}
                                </MenuLabel>
                                {g.models.map((m) => {
                                    const on = value?.connectionId === g.connectionId && value.model === m.id;
                                    return (
                                        <MenuItem
                                            key={m.id}
                                            disabled={!g.ready}
                                            closeOnClick={!(g as any).efforts?.length}
                                            onClick={() =>
                                                onChange({
                                                    connectionId: g.connectionId,
                                                    model: m.id,
                                                    // A model switch keeps a chosen level only within the same connection.
                                                    ...(on && value?.effort ? { effort: value.effort } : {}),
                                                })
                                            }
                                        >
                                            <span className="flex-1">{m.name || m.id}</span>
                                            {on && <CheckIcon className="!text-foreground" />}
                                        </MenuItem>
                                    );
                                })}
                            </React.Fragment>
                        ))}
                    </div>
                    {efforts.length > 0 && value && (
                        <div className="flex w-48 shrink-0 flex-col border-l border-border/70 bg-muted/40 p-1">
                            <div className="flex h-8.25 items-center gap-2 border-b border-border/70 px-2 pb-1.5 text-sm">
                                <span className="font-medium">Reasoning</span>
                                <span className="ms-auto truncate text-xs text-muted-foreground">
                                    {current?.name || value.model}
                                </span>
                            </div>
                            <div className="flex flex-col pt-1">
                                {efforts.map((e) => {
                                    const on = shownEffort === e.id;
                                    return (
                                        <MenuItem
                                            key={e.id}
                                            onClick={() =>
                                                onChange({
                                                    ...value,
                                                    effort: e.id === defaultEffort ? undefined : e.id,
                                                })
                                            }
                                            className="h-8 rounded-sm hover:bg-foreground/[0.09]"
                                            title={e.description}
                                        >
                                            <span className="flex-1">{e.label}</span>
                                            {e.id === defaultEffort && (
                                                <span className="text-2xs text-muted-foreground">Default</span>
                                            )}
                                            {on && <CheckIcon className="!text-foreground" />}
                                        </MenuItem>
                                    );
                                })}
                            </div>
                        </div>
                    )}
                </div>
            </MenuContent>
        </MenuRoot>
    );
}

export interface SafetyState {
    remoteWrites: boolean;
    browserWrites: boolean;
}

/**
 * The Safety chip (replaces a permissions-mode picker): Safe by default; two switches widen it for this chat, and
 * every instance write still waits for a click.
 */
function SafetyChip({ value, onChange }: { value?: SafetyState; onChange?: (s: SafetyState) => void }) {
    const v = value || { remoteWrites: false, browserWrites: false };
    const label = v.remoteWrites || v.browserWrites ? 'Writes on' : 'Safe';
    return (
        <MenuRoot>
            <MenuTrigger className={chip}>
                {v.remoteWrites || v.browserWrites ? (
                    <ShieldAlertIcon className="!text-warning-foreground" />
                ) : (
                    <LockIcon />
                )}
                {label}
                <ChevronDownIcon className="!size-3 opacity-60" />
            </MenuTrigger>
            <MenuContent side="top" align="end" className="w-80">
                <MenuLabel>Safety for this chat</MenuLabel>
                <div className="px-2 pb-2 text-xs leading-normal text-muted-foreground">
                    File edits in the project run and can be undone. Deletes, commands outside the read-only list and
                    every instance change wait for your approval.
                </div>
                <MenuSeparator />
                <MenuItem
                    disabled={!onChange}
                    closeOnClick={false}
                    onClick={() => onChange?.({ ...v, remoteWrites: !v.remoteWrites })}
                >
                    <ShieldIcon />
                    <span className="flex-1">
                        Remote writes
                        <span className="block text-xs text-muted-foreground">
                            Instance write tools, each approved after its dry run
                        </span>
                    </span>
                    <Switch on={v.remoteWrites} />
                </MenuItem>
                <MenuItem
                    disabled={!onChange}
                    closeOnClick={false}
                    onClick={() => onChange?.({ ...v, browserWrites: !v.browserWrites })}
                >
                    <ShieldIcon />
                    <span className="flex-1">
                        Browser writes
                        <span className="block text-xs text-muted-foreground">
                            The agent's browser may save, each write approved
                        </span>
                    </span>
                    <Switch on={v.browserWrites} />
                </MenuItem>
                {!onChange && (
                    <div className="px-2 pt-1 pb-1.5 text-xs text-muted-foreground">
                        Send a first message to change these for the chat.
                    </div>
                )}
            </MenuContent>
        </MenuRoot>
    );
}

/** A small read-only switch glyph for menu rows. */
function Switch({ on }: { on: boolean }) {
    return (
        <span
            aria-hidden
            className={cn(
                'relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors',
                on ? 'bg-primary' : 'bg-foreground/15'
            )}
        >
            <span
                className={cn(
                    'absolute size-3 rounded-full bg-white shadow-xs transition-transform',
                    on ? 'translate-x-3.5' : 'translate-x-0.5'
                )}
            />
        </span>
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
    costTip,
    context,
    onCompact,
    compacting,
    autoFocus,
    placeholder = 'Ask anything. @ files, / commands',
    initialText = '',
    banner,
    safety,
    onSafety,
}: {
    onSend: (text: string) => void;
    onStop?: () => void;
    running?: boolean;
    model: ModelChoice | null;
    onModel: (m: ModelChoice) => void;
    pending?: PendingApproval | null;
    onAnswer?: (approved: boolean, always?: boolean) => void;
    /** The chat's cost so far ("$0.06"), or its tokens when no price is known. */
    cost?: string;
    costTip?: string;
    /** Tokens of history the next run sends (the last run's input), for the compact control. */
    context?: string;
    /** Compacts the history now (the context control's click, and /compact). */
    onCompact?: () => void;
    compacting?: boolean;
    autoFocus?: boolean;
    placeholder?: string;
    /** Text the composer starts with (a rewound message to edit and resend). */
    initialText?: string;
    banner?: React.ReactNode;
    safety?: SafetyState;
    onSafety?: (s: SafetyState) => void;
}) {
    const [text, setText] = React.useState(initialText);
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
        // /compact is ours: it compacts the history instead of going to the model.
        if (/^\/compact$/i.test(t) && onCompact) {
            onCompact();
            setText('');
            return;
        }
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
                        {/* The reference app's order: Decline and Approve, then the other answers under More. */}
                        <Button size="xs" variant="outline" onClick={() => onAnswer?.(false)}>
                            Decline
                        </Button>
                        <Button size="xs" onClick={() => onAnswer?.(true)}>
                            Approve
                        </Button>
                        <MenuRoot>
                            <MenuTrigger
                                render={
                                    <Button
                                        size="icon-xs"
                                        variant="outline"
                                        aria-label="More approval options"
                                        title="More approval options"
                                    />
                                }
                            >
                                <EllipsisIcon />
                            </MenuTrigger>
                            <MenuContent side="top" align="end">
                                {pending.always && (
                                    <MenuItem onClick={() => onAnswer?.(true, true)}>
                                        Always allow this session
                                    </MenuItem>
                                )}
                                <MenuItem onClick={() => onStop?.()}>Cancel (stop the turn)</MenuItem>
                            </MenuContent>
                        </MenuRoot>
                    </div>
                ) : (
                    <div className="flex items-center gap-0.5 px-2 pb-2">
                        <Tip label="Attach files (coming soon)">
                            <Button variant="ghost" size="icon-sm" disabled>
                                <PaperclipIcon />
                            </Button>
                        </Tip>
                        {context && (
                            <Tip
                                label={
                                    compacting
                                        ? 'Compacting the history…'
                                        : `Compact ${context} tokens of history now (or type /compact). The newest four turns stay.`
                                }
                            >
                                <button
                                    type="button"
                                    onClick={onCompact}
                                    disabled={!onCompact || compacting || running}
                                    aria-label={`Compact ${context} tokens of history`}
                                    className="flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-[var(--control-radius)] px-2 text-sm text-foreground/80 tabular-nums transition-colors hover:bg-accent disabled:cursor-default disabled:hover:bg-transparent sm:h-6 sm:text-xs [&_svg]:size-3.5 [&_svg]:text-muted-foreground"
                                >
                                    <Minimize2Icon className={cn(compacting && 'animate-pulse')} />
                                    <span className="text-muted-foreground">{context}</span>
                                </button>
                            </Tip>
                        )}
                        {/* The controls sit right, next to send (the reference layout). */}
                        <span className="ml-auto" />
                        {cost && (
                            <Tip label={costTip || 'This chat so far'}>
                                <span className="flex h-7 shrink-0 items-center px-1.5 text-xs text-muted-foreground tabular-nums sm:h-6">
                                    {cost}
                                </span>
                            </Tip>
                        )}
                        <SafetyChip value={safety} onChange={onSafety} />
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
