import * as React from 'react';
import { useQuery } from '@tanstack/react-query';
import { SettingsLink } from '@/lib/settings-nav';
import {
    ArrowUpIcon,
    BotIcon,
    CheckIcon,
    CornerUpRightIcon,
    ListPlusIcon,
    PlayIcon,
    ChevronDownIcon,
    EllipsisIcon,
    HammerIcon,
    ListChecksIcon,
    LockIcon,
    MessageCircleIcon,
    Minimize2Icon,
    PaperclipIcon,
    ShieldAlertIcon,
    ShieldIcon,
    XIcon,
} from 'lucide-react';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { ComposerVoice, useVoiceOn } from '@/lib/voice';
import type { ComposerVoiceBridge } from '@/speech/composer-voice';
import { useTRPC } from '@/lib/trpc';
import { cn } from '@/lib/utils';
import { useOpenSettings } from '@/lib/settings-nav';
import { setUi } from '@/lib/ui-state';
import { detectTrigger, replaceRange, sameTrigger, serializeFileLink, type Trigger } from '@/lib/composer-triggers';
import { PromptEditor, referenceTitles, rememberFolder, type PromptEditorHandle } from './prompt-editor';
import { AttachmentStrip } from './attachment-strip';
import { useComposerAttachments, type AttachmentFilePart } from '@/lib/attachments';
import { dispatchMode, modKey, type FollowUpBehavior } from '@/lib/follow-ups';
import { MAX_INPUT_CHARS, foldsPaste, nextPastedTextName } from '#src/shared/attachments';
import { APPROVAL_MODES, grantLabel, modeInfo, type ApprovalMode, type ChatGrant } from '#src/shared/approval-modes';
import {
    ComposerMenu,
    optionId,
    useComposerMenuItems,
    useComposerSkills,
    type MenuItem as SuggestionItem,
} from './composer-menu';
import {
    commentRangeLabel,
    removeReviewComment,
    setComposerInserter,
    takeReviewComments,
    useReviewComments,
    withReviewComments,
    type ReviewComment,
} from '@/lib/review-comments';
import {
    annotationFileParts,
    capturing,
    removeAnnotation,
    setAnnotationSender,
    takeAnnotations,
    useAnnotations,
    withPendingAnnotations,
} from '@/lib/preview-annotations';
import { AnnotationChip } from '#src/client/components/preview-annotate';
import { Button } from '#src/client/components/ui/button';
import { ProviderIcon } from '#src/client/components/provider-icons';
import {
    MenuContent,
    MenuItem,
    MenuLabel,
    MenuRoot,
    MenuSeparator,
    MenuTrigger,
    Tip,
} from '#src/client/components/ui/primitives';

/**
 * The composer (design §3.4): the input, then a footer with the controls every message uses (attachments, the model
 * picker, send / stop), and under the card a strip with the chat's settings and usage (ComposerStrip). While an
 * approval is pending its actions replace the footer; the strip stays.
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
    /** "Allow for this chat" is offered: the rule it grants (absent: Approve and Decline only). */
    always?: string;
    /** A sent message declines with the message as feedback (Claude approvals), rather than declining plainly. */
    feedback?: boolean;
}

/** A compact chip in the composer's footer and strip (h-6, muted until hover). */
const chip =
    'relative inline-flex h-6 items-center gap-1 rounded-[var(--control-radius)] px-[7px] text-xs font-normal whitespace-nowrap text-foreground/70 outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-[popup-open]:bg-accent dark:text-muted-foreground [&_svg]:size-3.5 [&_svg]:shrink-0';

/**
 * The side inset of the lanes attached to the card (the banner above, the strip below): clear of the card's round
 * corners, and smaller in a column too narrow to spare it.
 */
const laneInset = 'mx-[clamp(0.5rem,8%,1.375rem)]';

/** A strip chip's label: in a narrow strip only its icon shows, and screen readers still get the words. */
const stripLabel = '@max-[18rem]/strip:sr-only';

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
 * Settings. A chat with a Claude session offers only the Claude connections that share its config folder.
 * @param open / onOpenChange optional control of the popup (the composer's /model opens it)
 * @param lockedContinuationKey the chat's Claude session key: Claude connections with another key are unavailable
 */
export function ModelPicker({
    value,
    onChange,
    open,
    onOpenChange,
    lockedContinuationKey,
}: {
    value: ModelChoice | null;
    onChange: (m: ModelChoice) => void;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    lockedContinuationKey?: string;
}) {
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
            <SettingsLink section="providers" className={cn(chip, 'min-w-0')}>
                <BotIcon className="shrink-0" /> <span className="truncate">Connect a provider</span>
            </SettingsLink>
        );
    return (
        <MenuRoot {...(open !== undefined ? { open, onOpenChange: (o: boolean) => onOpenChange?.(o) } : {})}>
            <MenuTrigger
                className={cn(chip, 'max-w-48 min-w-0 sm:max-w-56')}
                // The name truncates, then steps out, in a narrow footer.
                title={[current?.name || value?.model, effortWord(efforts, shownEffort)].filter(Boolean).join(' · ')}
            >
                {group ? (
                    <ProviderGlyph kind={group.kind} name={group.name} accent={group.accentColor} badge={group.badge} />
                ) : (
                    <BotIcon />
                )}
                <span className="min-w-0 truncate @max-[11rem]/footer:sr-only">
                    {current?.name || value?.model || 'Choose a model'}
                </span>
                {efforts.length > 0 && shownEffort && (
                    <span className="shrink-0 text-muted-foreground/80 @max-[15rem]/footer:sr-only">
                        {effortWord(efforts, shownEffort)}
                    </span>
                )}
                <ChevronDownIcon className="!size-3 opacity-60 @max-[11rem]/footer:hidden" />
            </MenuTrigger>
            <MenuContent side="top" align="end" className={cn('min-w-56', efforts.length > 0 && 'p-0')}>
                <div className={cn(efforts.length > 0 && 'flex max-h-86.5')}>
                    <div className={cn(efforts.length > 0 && 'min-w-56 overflow-y-auto p-1')}>
                        {groups.data?.map((g, gi) => {
                            // The chat's Claude session lives in another config folder (another account).
                            const otherAccount =
                                !!lockedContinuationKey &&
                                g.kind === 'claude-subscription' &&
                                g.continuationKey !== lockedContinuationKey;
                            return (
                                <React.Fragment key={g.connectionId}>
                                    {gi > 0 && <MenuSeparator />}
                                    <MenuLabel className="flex items-center gap-1.5">
                                        <ProviderGlyph
                                            kind={g.kind}
                                            name={g.name}
                                            accent={g.accentColor}
                                            badge={g.badge}
                                        />
                                        {g.name}
                                        {otherAccount ? (
                                            <span
                                                className="ml-1 text-muted-foreground"
                                                title="This chat's Claude session lives in another config folder. Start a new chat to use this account."
                                            >
                                                · new chat only
                                            </span>
                                        ) : (
                                            !g.ready && (
                                                <span className="ml-1 text-warning-foreground">
                                                    · {g.kind === 'claude-subscription' ? 'not signed in' : 'no key'}
                                                </span>
                                            )
                                        )}
                                    </MenuLabel>
                                    {g.models.map((m) => {
                                        const on = value?.connectionId === g.connectionId && value.model === m.id;
                                        return (
                                            <MenuItem
                                                key={m.id}
                                                disabled={!g.ready || otherAccount}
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
                            );
                        })}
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
            <MenuTrigger className={cn(chip, 'shrink-0')} aria-label={`Safety: ${label}`} title={`Safety: ${label}`}>
                {v.remoteWrites || v.browserWrites ? (
                    <ShieldAlertIcon className="!text-warning-foreground" />
                ) : (
                    <LockIcon />
                )}
                <span className={stripLabel}>{label}</span>
                <ChevronDownIcon className="!size-3 opacity-60 @max-[18rem]/strip:hidden" />
            </MenuTrigger>
            <MenuContent side="top" align="start" className="w-80">
                <MenuLabel>Safety for this chat</MenuLabel>
                <div className="px-2 pb-2 text-xs leading-normal text-muted-foreground">
                    Which tools the agent has. What runs without asking follows the approval mode next to this chip;
                    production writes always wait for your approval.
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

/** The chat's approval mode and grants, as the strip shows them. */
export interface ApprovalState {
    mode: ApprovalMode;
    grants: ChatGrant[];
}

/**
 * The approval chip: the chat's mode (Ask / Workspace / Full access; Full access in the warning color) and the
 * "Allowed in this chat" list, each grant with a remove button and Clear all. Changes apply to the agent's next call.
 * @param props.value the chat's mode and grants
 * @param props.onMode switches the mode (absent: the chat doesn't exist yet)
 * @param props.onRevoke removes one grant, or all (no key)
 */
function ApprovalChip({
    value,
    onMode,
    onRevoke,
}: {
    value: ApprovalState;
    onMode?: (m: ApprovalMode) => void;
    onRevoke?: (key?: string) => void;
}) {
    const info = modeInfo(value.mode);
    const full = info.id === 'full';
    return (
        <MenuRoot>
            <MenuTrigger
                className={cn(chip, 'shrink-0', full && '!text-warning-foreground')}
                aria-label={`Approvals: ${info.label}`}
                title={`Approvals: ${info.label}${value.grants.length ? ` · ${value.grants.length} allowed in this chat` : ''}`}
            >
                {full ? <ShieldAlertIcon className="!text-warning-foreground" /> : <ShieldIcon />}
                <span className={stripLabel}>{info.label}</span>
                {value.grants.length > 0 && <span className="tabular-nums opacity-70">+{value.grants.length}</span>}
                <ChevronDownIcon className="!size-3 opacity-60 @max-[18rem]/strip:hidden" />
            </MenuTrigger>
            <MenuContent side="top" align="start" className="w-88">
                <MenuLabel>Approvals for this chat</MenuLabel>
                {APPROVAL_MODES.map((m) => (
                    <MenuItem key={m.id} disabled={!onMode} onClick={() => onMode?.(m.id)}>
                        {m.id === 'full' ? <ShieldAlertIcon className="!text-warning-foreground" /> : <ShieldIcon />}
                        <span className="flex-1">
                            <span className={cn(m.id === info.id && 'font-medium')}>
                                {m.label}
                                {m.id === info.id ? ' ✓' : ''}
                            </span>
                            <span className="block text-xs text-muted-foreground">{m.line}</span>
                        </span>
                    </MenuItem>
                ))}
                <div className="px-2 pt-1 pb-1.5 text-xs text-muted-foreground">
                    Production writes, requests beyond the instance and this machine, installs and writes outside the
                    project always ask.
                </div>
                <MenuSeparator />
                <MenuLabel>Allowed in this chat</MenuLabel>
                {value.grants.length === 0 ? (
                    <div className="px-2 pb-1.5 text-xs text-muted-foreground">
                        Nothing yet. “Allow for this chat” on an approval adds its rule here.
                    </div>
                ) : (
                    <>
                        {value.grants.map((g) => (
                            <MenuItem
                                key={g.key}
                                disabled={!onRevoke}
                                closeOnClick={false}
                                onClick={() => onRevoke?.(g.key)}
                                aria-label={`Remove: ${grantLabel(g.key)}`}
                            >
                                <span className="flex-1 truncate" title={g.key}>
                                    {grantLabel(g.key)}
                                </span>
                                <XIcon className="opacity-60" />
                            </MenuItem>
                        ))}
                        <MenuItem disabled={!onRevoke} onClick={() => onRevoke?.()}>
                            <span className="flex-1 text-muted-foreground">Clear all</span>
                        </MenuItem>
                    </>
                )}
            </MenuContent>
        </MenuRoot>
    );
}

/** The chat's interaction mode (the reference app's Build / Plan). */
export type InteractionMode = 'build' | 'plan';

/**
 * The Build / Plan chip (the reference app's interaction mode toggle, its mobile Build / Plan switch): one click
 * switches; Plan shows in violet, the color the reference app gives plans. Effective from the next turn.
 * @param value the chat's mode
 * @param onChange switches it (absent: the chat doesn't exist yet)
 */
function ModeChip({ value, onChange }: { value: InteractionMode; onChange?: (m: InteractionMode) => void }) {
    const plan = value === 'plan';
    return (
        <Tip
            label={
                plan
                    ? 'Plan mode: the agent investigates read-only and ends with a plan for you to approve. Click for Build mode.'
                    : 'Build mode: the agent edits files (bigger requests start with a plan file). Click for Plan mode, or type /plan.'
            }
        >
            <button
                type="button"
                disabled={!onChange}
                aria-pressed={plan}
                aria-label={plan ? 'Plan mode (switch to Build)' : 'Build mode (switch to Plan)'}
                onClick={() => onChange?.(plan ? 'build' : 'plan')}
                className={cn(
                    chip,
                    'shrink-0 disabled:opacity-60',
                    plan && '!text-violet-600 dark:!text-violet-300/90'
                )}
            >
                {plan ? <ListChecksIcon /> : <HammerIcon />}
                <span className={stripLabel}>{plan ? 'Plan' : 'Build'}</span>
            </button>
        </Tip>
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
    onTyped,
    onFocusChange,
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
    approval,
    onApprovalMode,
    onRevokeGrant,
    mode = 'build',
    onMode,
    followUp,
    loadText,
    editingQueued,
    onResume,
    onSteerQueued,
    onEditLastQueued,
    claudeLock,
}: {
    /**
     * Sends the text and the uploaded attachments (file parts naming the store's ids). While a turn runs, `alternate`
     * says Ctrl/Cmd was held (the other follow-up action than the default, lib/follow-ups.ts).
     */
    onSend: (text: string, files: AttachmentFilePart[], alternate?: boolean) => void;
    /** Each edit of the draft (the typing guard, lib/typing-guard.ts). */
    onTyped?: () => void;
    /** The message field gained or lost focus (the typing guard). */
    onFocusChange?: (focused: boolean) => void;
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
    /** The chat's approval mode and grants (the approval chip). */
    approval?: ApprovalState;
    onApprovalMode?: (m: ApprovalMode) => void;
    onRevokeGrant?: (key?: string) => void;
    /** The chat's interaction mode (the Build / Plan chip and `/plan`). */
    mode?: InteractionMode;
    onMode?: (m: InteractionMode) => void;
    /** Follow-ups while a turn runs: whether it can be steered and the default action (queue or steer). */
    followUp?: { canSteer: boolean; behavior: FollowUpBehavior };
    /** Text to put in the field (a queued message to edit); a new `id` loads it again. */
    loadText?: { text: string; id: number } | null;
    /** A queued message is in the field: send updates it (the button reads "Update queued message"). */
    editingQueued?: boolean;
    /** A held queue (after a Stop): the empty composer offers "Resume thread", which sends the first one. */
    onResume?: () => void;
    /** Ctrl/Cmd+Shift+Enter: the first queued message now. */
    onSteerQueued?: () => void;
    /** Alt+Up: the last queued message into the field for editing. */
    onEditLastQueued?: () => void;
    /** The chat's Claude session key (its config folder): the picker keeps Claude choices to that folder. */
    claudeLock?: string;
}) {
    const [text, setText] = React.useState(initialText);
    const editor = React.useRef<PromptEditorHandle>(null);
    // File comments made in the File tab wait here as chips and go out with the next message.
    const { projectId, chatId } = useParams({ strict: false }) as { projectId?: string; chatId?: string };
    // Voice input: nothing of it loads until Settings › Voice turns it on. While a dictation runs the field is frozen
    // and Send finishes it first.
    const voiceOn = useVoiceOn();
    const voiceBridge = React.useRef<ComposerVoiceBridge | null>(null);
    const [voiceActive, setVoiceActive] = React.useState(false);
    // While the capsule shows, the model chip steps aside for it.
    const [voicePill, setVoicePill] = React.useState(false);
    const [voiceControls, setVoiceControls] = React.useState<HTMLDivElement | null>(null);
    const [voicePreview, setVoicePreview] = React.useState<HTMLDivElement | null>(null);
    const settingsOpen = !!(useSearch({ strict: false }) as { settings?: string }).settings;
    const comments = useReviewComments(projectId);
    // Preview annotations (the Preview tab's "Point at it") wait here as chips too, with their screenshots.
    const annotations = useAnnotations(projectId);
    const annotating = capturing(annotations);
    // T3's attachments: paste, drop and the picker, uploaded to the project's store as they arrive.
    const attachments = useComposerAttachments(projectId);
    const picker = React.useRef<HTMLInputElement>(null);
    // Ctrl/Cmd+Shift+V keeps a long paste inline (T3's paste-as-text shortcut): the keydown comes before the paste.
    const pasteInline = React.useRef(false);
    const [dragging, setDragging] = React.useState(false);
    // "Add to chat" in the Files tree appends a mention to whichever composer is on screen.
    React.useEffect(
        () =>
            setComposerInserter((t) => {
                setText((cur) => (cur && !/\s$/.test(cur) ? `${cur} ${t}` : cur + t));
                editor.current?.focus();
                return true;
            }),
        []
    );
    // A queued message to edit replaces the field's text.
    React.useEffect(() => {
        if (!loadText) return;
        editor.current?.setText(loadText.text, loadText.text.length);
        editor.current?.focus();
    }, [loadText]);
    // The send button flips between steer and queue while Ctrl/Cmd is held (the reference app's live flip).
    const [modHeld, setModHeld] = React.useState(false);
    React.useEffect(() => {
        if (!running) return;
        const on = (e: KeyboardEvent) => setModHeld(e.ctrlKey || e.metaKey);
        const off = () => setModHeld(false);
        window.addEventListener('keydown', on);
        window.addEventListener('keyup', on);
        window.addEventListener('blur', off);
        return () => {
            window.removeEventListener('keydown', on);
            window.removeEventListener('keyup', on);
            window.removeEventListener('blur', off);
            setModHeld(false);
        };
    }, [running]);
    const trpc = useTRPC();
    const nav = useNavigate();
    const openSettings = useOpenSettings();
    const groups = useQuery(trpc.models.queryOptions());
    // Reference titles for the `@ref:` chips' tooltips.
    const refList = useQuery({ ...trpc.refs.list.queryOptions({ projectId: projectId || '' }), enabled: !!projectId });
    for (const r of refList.data?.refs || []) referenceTitles.set(r.id, r.title);
    const claude = groups.data?.find((g) => g.connectionId === model?.connectionId)?.kind === 'claude-subscription';
    // A Claude chat's personal skills come from its connection's config folder.
    const skills = useComposerSkills(projectId, claude ? model?.connectionId : undefined);
    // Descriptions by name: the chips draw only names that exist and show the description as their tooltip.
    const skillMap = React.useMemo(
        () => new Map((skills.data || []).map((s) => [s.name, s.description] as const)),
        [skills.data]
    );
    const triggers = useTriggerState();
    const [highlighted, setHighlighted] = React.useState<{ id: string | null; key: string | null }>({
        id: null,
        key: null,
    });
    const [modelOpen, setModelOpen] = React.useState(false);
    const listId = React.useId();
    const menu = useComposerMenuItems({
        trigger: triggers.trigger,
        projectId,
        claude,
        canCompact: !!onCompact && !!context,
        canPush: !!projectId,
        skills: skills.data,
        skillsLoading: skills.isPending,
    });
    // The highlight sticks to its row while the same search shows it, else falls back to the first row.
    const searchKey = triggers.trigger ? `${triggers.trigger.kind}:${triggers.trigger.query}` : null;
    const activeId =
        menu.items.length === 0
            ? null
            : highlighted.key === searchKey && highlighted.id && menu.items.some((i) => i.id === highlighted.id)
              ? highlighted.id
              : menu.items[0]!.id;
    const menuOpen = !!triggers.trigger && !pending;

    /** Swaps the trigger's text for an item (or nothing), then closes the menu. */
    const replaceTrigger = (replacement: string) => {
        const t = triggers.trigger;
        if (!t) return;
        const next = replaceRange(text, t.rangeStart, t.rangeEnd, replacement);
        triggers.reset(null);
        editor.current?.setText(next.text, next.cursor);
    };

    /** Picks a menu item (the reference app's selection rules). */
    const select = (item: SuggestionItem) => {
        if (item.type === 'path') {
            if (item.kind === 'directory') rememberFolder(item.path);
            return replaceTrigger(`${serializeFileLink(item.path)} `);
        }
        if (item.type === 'reference') return replaceTrigger(`@ref:${item.refId} `);
        if (item.type === 'skill') return replaceTrigger(`$${item.skill.name} `);
        if (item.type === 'provider-command') return replaceTrigger(`/${item.name} `);
        if (item.command === 'compact') return replaceTrigger('/compact ');
        // Forge's own actions run at once and leave the field without the command.
        replaceTrigger('');
        if (item.command === 'model') setModelOpen(true);
        else if (item.command === 'plan') onMode?.(mode === 'plan' ? 'build' : 'plan');
        else if (item.command === 'clear' && projectId) nav({ to: '/p/$projectId', params: { projectId } });
        else if (item.command === 'push') setUi({ pushOpen: true });
        else if (item.command === 'usage') openSettings('usage');
    };

    /**
     * Sends the field (or, while a turn runs, steers or queues it: the caller decides from `alternate`).
     * @param alternate Ctrl/Cmd was held: the other follow-up action for this message
     */
    const send = (alternate = false) => {
        // Send while dictating: the words first, then this runs again with them in the field.
        if (voiceActive && voiceBridge.current) {
            voiceBridge.current.submitAfterDictation(() => window.setTimeout(() => sendRef.current(alternate), 60));
            return;
        }
        const t = text.trim();
        if ((!t && !comments.length && !annotations.length && !attachments.ready) || attachments.uploading) return;
        if (annotating) return;
        // /plan is ours: it switches the mode instead of going to the model.
        if (/^\/plan$/i.test(t) && onMode) {
            onMode(mode === 'plan' ? 'build' : 'plan');
            setText('');
            triggers.reset(null);
            return;
        }
        // /compact is ours: it compacts the history instead of going to the model.
        if (/^\/compact$/i.test(t) && onCompact) {
            onCompact();
            setText('');
            triggers.reset(null);
            return;
        }
        const marked = projectId ? takeAnnotations(projectId) : [];
        onSend(
            projectId ? withPendingAnnotations(withReviewComments(t, takeReviewComments(projectId)), marked) : t,
            [...attachments.take(), ...annotationFileParts(marked)],
            alternate
        );
        setText('');
        triggers.reset(null);
    };
    // A dictation counts as content: Send finishes it and sends its words.
    const hasContent =
        !!text.trim() || comments.length > 0 || annotations.length > 0 || attachments.ready || voiceActive;
    // An annotation's Send (in the Preview's editor) goes through this composer, as the latest send() sees it.
    const sendRef = React.useRef(send);
    sendRef.current = send;
    const textRef = React.useRef(text);
    textRef.current = text;
    const readVoiceText = React.useCallback(() => textRef.current, []);
    const sendFromVoice = React.useCallback(() => sendRef.current(false), []);
    React.useEffect(
        () =>
            setAnnotationSender((alternate) => {
                sendRef.current(!!alternate);
                return true;
            }),
        []
    );
    // What the send button does now: send, steer the running turn, or queue (lib/follow-ups.ts).
    const sendMode = editingQueued
        ? 'send'
        : dispatchMode({
              running: !!running,
              canSteer: !!followUp?.canSteer,
              behavior: followUp?.behavior || 'steer',
              alternate: modHeld,
          });
    // The other action's hint, as the reference app's tooltip words it (only when both are possible).
    const sendTip = editingQueued
        ? 'Update queued message'
        : !running
          ? attachments.uploading || annotating
              ? annotating
                  ? 'Waiting for the annotation screenshot'
                  : 'Waiting for attachments to upload'
              : 'Send (Enter)'
          : !followUp?.canSteer
            ? 'Queue message: it is sent when this turn ends'
            : sendMode === 'steer'
              ? `Click to steer, ${modKey()}-click or ${modKey()}+Enter to queue`
              : `Click to queue, ${modKey()}-click or ${modKey()}+Enter to steer`;

    /** Menu keys first (move, pick, dismiss), then Enter sends. */
    const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
        if (e.nativeEvent.isComposing) return;
        pasteInline.current = e.key.toLowerCase() === 'v' && e.shiftKey && (e.ctrlKey || e.metaKey) && !e.altKey;
        if (menuOpen && menu.items.length > 0) {
            const i = Math.max(
                0,
                menu.items.findIndex((x) => x.id === activeId)
            );
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const n = menu.items.length;
                const next = menu.items[(i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n]!;
                setHighlighted({ id: next.id, key: searchKey });
                return;
            }
            if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
                e.preventDefault();
                select(menu.items[i]!);
                return;
            }
        }
        if (menuOpen && e.key === 'Escape') {
            // Esc closes only the menu (the reference app's dismissed trigger stays closed until the word changes).
            e.preventDefault();
            e.stopPropagation();
            triggers.dismiss(triggers.trigger);
            return;
        }
        // Ctrl/Cmd+Shift+Enter sends the first queued message now; Alt+Up edits the last one.
        if (e.key === 'Enter' && e.shiftKey && (e.ctrlKey || e.metaKey) && onSteerQueued) {
            e.preventDefault();
            onSteerQueued();
            return;
        }
        if (e.key === 'ArrowUp' && e.altKey && !text.trim() && onEditLastQueued) {
            e.preventDefault();
            onEditLastQueued();
            return;
        }
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            send(e.ctrlKey || e.metaKey);
        }
    };
    return (
        <div className="mx-auto w-full max-w-[var(--chat-max)]">
            {banner && (
                <div
                    className={cn(
                        laneInset,
                        'rounded-t-lg border border-b-0 border-warning/30 bg-warning/8 px-3 py-1.5 text-xs text-warning-foreground dark:bg-warning/16'
                    )}
                >
                    {banner}
                </div>
            )}
            <div className="relative">
                {menuOpen && (
                    <ComposerMenu
                        listId={listId}
                        items={menu.items}
                        triggerKind={triggers.trigger?.kind ?? null}
                        isLoading={menu.isLoading}
                        emptyText={menu.emptyText}
                        activeId={activeId}
                        onHighlight={(id) => setHighlighted({ id, key: searchKey })}
                        onSelect={select}
                    />
                )}
                <div
                    className={cn(
                        'composer-surface relative isolate z-10 rounded-2xl shadow-[var(--shadow-composer)]',
                        dragging && 'ring-2 ring-primary/40'
                    )}
                    // Files dropped on the composer attach (T3's composer drop).
                    onDragOver={(e) => {
                        if (!projectId || !e.dataTransfer.types.includes('Files')) return;
                        e.preventDefault();
                        setDragging(true);
                    }}
                    onDragLeave={(e) => {
                        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false);
                    }}
                    onDrop={(e) => {
                        setDragging(false);
                        if (!projectId || !e.dataTransfer.files.length) return;
                        e.preventDefault();
                        attachments.add(Array.from(e.dataTransfer.files));
                        editor.current?.focus();
                    }}
                >
                    <AttachmentStrip
                        items={attachments.list}
                        projectId={projectId}
                        onRemove={attachments.remove}
                        error={attachments.error}
                    />
                    {(comments.length > 0 || annotations.length > 0) && projectId && (
                        <div className="flex flex-wrap gap-x-3 gap-y-1 px-4 pt-3">
                            {annotations.map((a) => (
                                <AnnotationChip
                                    key={a.annotation.id}
                                    entry={a}
                                    projectId={projectId}
                                    onRemove={() => removeAnnotation(projectId, a.annotation.id)}
                                />
                            ))}
                            {comments.map((c) => (
                                <CommentChip
                                    key={c.id}
                                    comment={c}
                                    onRemove={() => removeReviewComment(projectId, c.id)}
                                />
                            ))}
                        </div>
                    )}
                    <div className={cn('px-4 pt-3.5 pb-2', voiceActive && 'opacity-72')} inert={voiceActive}>
                        <PromptEditor
                            ref={editor}
                            autoFocus={autoFocus}
                            value={text}
                            skills={skillMap}
                            onChange={(t, at) => {
                                setText(t);
                                triggers.edited(detectTrigger(t, at));
                                onTyped?.();
                            }}
                            onCaret={(at) => triggers.caretMoved(detectTrigger(text, at))}
                            onBlur={() => {
                                triggers.reset(null);
                                onFocusChange?.(false);
                            }}
                            onFocus={() => onFocusChange?.(true)}
                            onKeyDown={onKeyDown}
                            menuOpen={menuOpen}
                            ariaControls={listId}
                            ariaActiveDescendant={menuOpen && activeId ? optionId(listId, activeId) : undefined}
                            onPasteIntake={(data, pasted) => {
                                const inline = pasteInline.current;
                                pasteInline.current = false;
                                if (!projectId) return false;
                                // Pasted images and files attach (screenshots from the clipboard).
                                const files = Array.from(data.files || []);
                                if (files.length) return attachments.add(files) || true;
                                // A long paste folds into pasted-text.txt unless kept inline (T3's foldPastedText).
                                if (inline || !foldsPaste(pasted, text.length + pasted.length > MAX_INPUT_CHARS))
                                    return false;
                                const name = nextPastedTextName(attachments.list.map((a) => a.name));
                                attachments.add([new File([pasted], name, { type: 'text/plain' })], 'pasted-text');
                                return true;
                            }}
                            placeholder={
                                pending
                                    ? pending.feedback
                                        ? 'Send feedback to decline this request'
                                        : 'Send a message to decline and redirect the agent'
                                    : placeholder
                            }
                            className="block max-h-52 min-h-[2lh] w-full overflow-y-auto bg-transparent text-sm leading-relaxed break-words whitespace-pre-wrap text-foreground outline-none data-[empty]:before:pointer-events-none data-[empty]:before:text-muted-foreground data-[empty]:before:content-[attr(data-placeholder)]"
                        />
                    </div>
                    {voiceOn && (
                        <>
                            {/* The live text while dictating. */}
                            <div ref={setVoicePreview} className="px-4 pb-2 empty:hidden" />
                            {/* Mounted once here and drawn into the row below, so a recording goes on when an approval
                                swaps that row. */}
                            <React.Suspense fallback={null}>
                                <ComposerVoice
                                    projectId={projectId}
                                    chatId={chatId}
                                    label={null}
                                    editor={editor}
                                    readText={readVoiceText}
                                    presented={!settingsOpen}
                                    controlsHost={voiceControls}
                                    previewHost={voicePreview}
                                    bridge={voiceBridge}
                                    onActiveChange={setVoiceActive}
                                    onPillChange={setVoicePill}
                                    onSubmitKey={sendFromVoice}
                                />
                            </React.Suspense>
                        </>
                    )}
                    {pending ? (
                        <div className="flex flex-wrap items-center justify-end gap-2 px-3 pb-2.5">
                            {/* Too narrow for both, the summary takes its own line above the answers. */}
                            <span className="flex min-w-0 flex-1 basis-40 items-center gap-2 text-xs">
                                <ShieldIcon className="size-3.5 shrink-0 text-warning-foreground" />
                                <span className="truncate">
                                    <span className="text-warning-foreground">Waiting for approval</span>
                                    <span className="text-muted-foreground"> · {pending.summary}</span>
                                </span>
                            </span>
                            {voicePill && <div ref={setVoiceControls} className="flex min-w-0 basis-full" />}
                            {/* The reference app's order: Decline and Approve, then the other answers under More. */}
                            <div className="flex flex-wrap items-center justify-end gap-2">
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
                                                Allow for this chat
                                            </MenuItem>
                                        )}
                                        <MenuItem onClick={() => onStop?.()}>Cancel (stop the turn)</MenuItem>
                                    </MenuContent>
                                </MenuRoot>
                            </div>
                        </div>
                    ) : (
                        <div className="@container/footer flex items-center gap-0.5 px-2 pb-2">
                            <Tip label="Attach files">
                                <Button
                                    variant="ghost"
                                    size="icon-sm"
                                    aria-label="Attach files"
                                    // The capsule, or the mic in a very narrow card, needs its room.
                                    className={cn(
                                        voiceOn && '@max-[9rem]/footer:hidden',
                                        voicePill && '@max-[20rem]/footer:hidden'
                                    )}
                                    disabled={!projectId}
                                    onPointerDown={(e) => e.preventDefault()}
                                    onClick={() => picker.current?.click()}
                                >
                                    {/* The clip's weight sits in its upper loop; 1px down reads as centered. */}
                                    <PaperclipIcon className="translate-y-px" />
                                </Button>
                            </Tip>
                            <input
                                ref={picker}
                                type="file"
                                multiple
                                className="hidden"
                                onChange={(e) => {
                                    const files = Array.from(e.currentTarget.files ?? []);
                                    e.currentTarget.value = '';
                                    attachments.add(files);
                                    editor.current?.focus();
                                }}
                            />
                            {/* The model sits right, next to send (the reference layout). */}
                            <span className="ml-auto" />
                            {!voicePill && (
                                <ModelPicker
                                    value={model}
                                    lockedContinuationKey={claudeLock}
                                    onChange={onModel}
                                    open={modelOpen}
                                    onOpenChange={setModelOpen}
                                />
                            )}
                            {voiceOn && <div ref={setVoiceControls} className="contents" />}
                            <span className={cn('w-1 shrink-0', voiceOn && '@max-[9rem]/footer:hidden')} />
                            {!running && !hasContent && onResume ? (
                                <Tip label="Resume thread: send the first queued message">
                                    <button
                                        onClick={onResume}
                                        aria-label="Resume thread"
                                        className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full bg-primary text-primary-foreground shadow-xs transition-all duration-150 hover:scale-105 sm:size-8"
                                    >
                                        <PlayIcon className="size-3.5 fill-current" />
                                    </button>
                                </Tip>
                            ) : running && !hasContent ? (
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
                                    onClick={(e) => send(e.ctrlKey || e.metaKey)}
                                    disabled={!hasContent || !model || attachments.uploading || annotating}
                                    aria-label={
                                        editingQueued
                                            ? 'Update queued message'
                                            : sendMode === 'steer'
                                              ? 'Steer message'
                                              : sendMode === 'queue'
                                                ? 'Queue message'
                                                : 'Send'
                                    }
                                    title={sendTip}
                                    className="relative isolate flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-full bg-primary text-primary-foreground shadow-xs transition-all duration-150 enabled:cursor-pointer enabled:shadow-primary/24 enabled:inset-shadow-[0_1px_rgb(255_255_255/16%)] hover:scale-105 hover:bg-[color-mix(in_srgb,var(--primary)_90%,var(--background))] active:shadow-none active:inset-shadow-[0_1px_rgb(0_0_0/8%)] disabled:pointer-events-none disabled:bg-foreground/12 disabled:text-muted-foreground disabled:shadow-none sm:size-8"
                                >
                                    {editingQueued ? (
                                        <CheckIcon className="size-4" />
                                    ) : sendMode === 'steer' ? (
                                        <CornerUpRightIcon className="size-4" />
                                    ) : sendMode === 'queue' ? (
                                        <ListPlusIcon className="size-4" />
                                    ) : (
                                        <ArrowUpIcon className="size-4" strokeWidth={2.25} aria-hidden />
                                    )}
                                </button>
                            )}
                        </div>
                    )}
                </div>
            </div>
            {/* Outside the box the suggestion menu is placed against, so `/` and `@` open at the card's top edge. */}
            <ComposerStrip
                mode={mode}
                onMode={onMode}
                safety={safety}
                onSafety={onSafety}
                approval={approval}
                onApprovalMode={onApprovalMode}
                onRevokeGrant={onRevokeGrant}
                context={context}
                // An open approval belongs to the history: answer it before compacting.
                onCompact={running || pending ? undefined : onCompact}
                compacting={compacting}
                cost={cost}
                costTip={costTip}
            />
        </div>
    );
}

/**
 * The strip under the composer: the chat's settings (Build / Plan, Safety) on the left, its usage (the history to
 * compact, the cost) on the right. It mirrors the banner above the card and is always there, whatever the width or
 * the turn's state, so its controls never move to another row. A narrow strip shows the chips' icons only, then the
 * compact control's; the cost takes what is left and truncates. In a sliver of a column only the settings fit
 * (`/compact` and Settings › Usage still have the rest).
 * @param props.mode the chat's interaction mode
 * @param props.onMode switches it (absent: the chat doesn't exist yet)
 * @param props.safety the chat's Safety switches
 * @param props.onSafety changes them (absent: the chat doesn't exist yet)
 * @param props.approval the chat's approval mode and grants
 * @param props.onApprovalMode switches the mode (absent: the chat doesn't exist yet)
 * @param props.onRevokeGrant removes a grant, or all of them
 * @param props.context tokens of history the next run sends (no compact control without any)
 * @param props.onCompact compacts the history (absent: not now, a turn is running or waiting for an approval)
 * @param props.compacting a compaction is running
 * @param props.cost the chat's cost so far, or its tokens
 * @param props.costTip the cost's breakdown
 */
export function ComposerStrip({
    mode,
    onMode,
    safety,
    onSafety,
    approval,
    onApprovalMode,
    onRevokeGrant,
    context,
    onCompact,
    compacting,
    cost,
    costTip,
}: {
    mode: InteractionMode;
    onMode?: (m: InteractionMode) => void;
    safety?: SafetyState;
    onSafety?: (s: SafetyState) => void;
    approval?: ApprovalState;
    onApprovalMode?: (m: ApprovalMode) => void;
    onRevokeGrant?: (key?: string) => void;
    context?: string;
    onCompact?: () => void;
    compacting?: boolean;
    cost?: string;
    costTip?: string;
}) {
    return (
        <div
            role="group"
            aria-label="Chat settings and usage"
            data-composer-strip=""
            className={cn(
                laneInset,
                '@container/strip flex h-8 items-center gap-0.5 overflow-hidden rounded-b-lg border border-t-0 border-[var(--composer-outline)] bg-muted/40 px-1.5 dark:bg-muted/24'
            )}
        >
            <ModeChip value={mode} onChange={onMode} />
            <SafetyChip value={safety} onChange={onSafety} />
            <ApprovalChip
                value={approval || { mode: 'workspace', grants: [] }}
                onMode={onApprovalMode}
                onRevoke={onRevokeGrant}
            />
            <span className="ml-auto" />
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
                        disabled={!onCompact || compacting}
                        aria-label={`Compact ${context} tokens of history`}
                        className={cn(
                            chip,
                            'shrink-0 cursor-pointer tabular-nums disabled:cursor-default disabled:hover:bg-transparent @max-[6rem]/strip:hidden'
                        )}
                    >
                        <Minimize2Icon className={cn(compacting && 'animate-pulse')} />
                        <span className="@max-[12rem]/strip:sr-only">{context}</span>
                    </button>
                </Tip>
            )}
            {cost && (
                <Tip label={costTip || 'This chat so far'}>
                    <span className="min-w-0 truncate px-1.5 text-xs text-muted-foreground tabular-nums @max-[6rem]/strip:hidden">
                        {cost}
                    </span>
                </Tip>
            )}
        </div>
    );
}

/**
 * The open trigger with the reference app's rules: an edit opens the menu for the word at the caret unless Esc
 * dismissed that same trigger; a caret move without an edit only keeps or closes the open one.
 * @returns the trigger and the transitions
 */
function useTriggerState() {
    const [trigger, setTrigger] = React.useState<Trigger | null>(null);
    // Key handlers and the selection listener read these before React commits.
    const current = React.useRef<Trigger | null>(null);
    const dismissed = React.useRef<Trigger | null>(null);
    const set = (t: Trigger | null) => {
        current.current = t;
        setTrigger(t);
    };
    return {
        trigger,
        /** After a text edit, with the trigger at the caret. */
        edited(t: Trigger | null) {
            if (sameTrigger(dismissed.current, t)) return set(null);
            dismissed.current = null;
            set(t);
        },
        /** After the caret moved, with the trigger at the caret. */
        caretMoved(t: Trigger | null) {
            if (!sameTrigger(dismissed.current, t)) dismissed.current = null;
            set(sameTrigger(current.current, t) ? t : null);
        },
        /** Esc: closed, and stays closed for this trigger. */
        dismiss(t: Trigger | null) {
            dismissed.current = t;
            set(null);
        },
        /** Closed or replaced outright (a pick, a send). */
        reset(t: Trigger | null) {
            dismissed.current = null;
            set(t);
        },
    };
}

/**
 * A file comment waiting in the composer: the review-comment chip (violet accent, the comment icon, "file.tsx L3 to
 * L5"), with the comment and its lines in a tooltip, and a remove button on hover.
 * @param comment the comment
 * @param onRemove drops it from the next message
 */
function CommentChip({ comment, onRemove }: { comment: ReviewComment; onRemove: () => void }) {
    const name = comment.filePath.slice(comment.filePath.lastIndexOf('/') + 1);
    const label = `${name} ${commentRangeLabel(comment.startLine, comment.endLine)}`;
    return (
        <span className="group/chip inline-flex max-w-full items-center gap-[0.2em] text-sm font-medium text-[oklch(0.62_0.16_292)]">
            <Tip
                side="top"
                label={
                    <span className="block max-w-72 space-y-1.5 py-0.5">
                        <span className="block truncate font-medium text-foreground">{comment.filePath}</span>
                        <span className="block text-muted-foreground">
                            {commentRangeLabel(comment.startLine, comment.endLine)}
                        </span>
                        <span className="block whitespace-pre-wrap text-foreground">{comment.text}</span>
                    </span>
                }
            >
                <span className="inline-flex min-w-0 items-center gap-[0.2em]" aria-label={`Review comment, ${label}`}>
                    <MessageCircleIcon className="size-[1em] shrink-0" />
                    <span className="truncate">{label}</span>
                </span>
            </Tip>
            <button
                type="button"
                aria-label={`Remove ${label}`}
                onClick={onRemove}
                className="flex size-4 cursor-pointer items-center justify-center rounded-sm text-muted-foreground opacity-0 group-hover/chip:opacity-100 hover:bg-accent hover:text-foreground focus-visible:opacity-100"
            >
                <XIcon className="size-3" />
            </button>
        </span>
    );
}
