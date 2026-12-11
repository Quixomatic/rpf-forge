import * as React from 'react';
import { CheckIcon, MessageCircleQuestionIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { askChoices, isTextLayout, type AskChoice, type AskInput } from '#src/shared/ask.ts';
import { Markdown } from './markdown';
import { ChatContext, type ToolPart } from './work-rows';

/**
 * The agent's question (`ask`), after the reference app's pending-input panel: its title and place in the series
 * ("2 of 3"), the question, the choices with what each one means and looks like, and a free answer; read-only once
 * answered. Plain labels stay compact buttons; choices with a description or a preview get a row each.
 */
export function AskCard({ part }: { part: ToolPart }) {
    const { onAnswer } = React.useContext(ChatContext);
    const [text, setText] = React.useState('');
    const [picked, setPicked] = React.useState<string[]>([]);
    const input = (part.input || {}) as Partial<AskInput>;
    const choices = React.useMemo(() => askChoices(input.choices), [input.choices]);
    if (part.state === 'input-streaming') return null;
    const answered = part.state === 'output-available' ? String(part.output?.answer ?? '') : '';
    const open = part.state === 'input-available';
    const several = !!input.multiSelect;
    const detailed = several || choices.some((c) => c.description || c.preview);
    /** Picks a choice: the answer itself, or one of several to send together. */
    const pick = (label: string) => {
        if (!several) return onAnswer(part.toolCallId, label);
        setPicked((now) => (now.includes(label) ? now.filter((l) => l !== label) : [...now, label]));
    };
    // Several picks go back in the order the choices are listed, as Claude Code writes them.
    const answer = [...choices.map((c) => c.label).filter((l) => picked.includes(l)), text.trim()]
        .filter(Boolean)
        .join(', ');
    return (
        <div className="my-1 rounded-xl border bg-card/60 p-3 text-sm" data-ask-card>
            <div className="flex items-start gap-2">
                <MessageCircleQuestionIcon className="mt-0.5 size-4 shrink-0 text-indigo-600 dark:text-indigo-300" />
                <div className="min-w-0 flex-1">
                    {(input.header || input.steps) && (
                        <div className="mb-0.5 flex items-center gap-2 text-xs text-muted-foreground">
                            <span className="min-w-0 truncate font-medium">{input.header}</span>
                            {input.steps && (
                                <span className="ms-auto shrink-0 tabular-nums">
                                    {input.step} of {input.steps}
                                </span>
                            )}
                        </div>
                    )}
                    <div className="leading-relaxed break-words whitespace-pre-wrap">{input.question}</div>
                    {answered && (
                        <div className="mt-1.5 text-xs break-words text-muted-foreground">
                            You answered: <span className="text-foreground">{answered}</span>
                        </div>
                    )}
                    {part.state === 'output-error' && (
                        <div className="mt-1.5 text-xs text-muted-foreground">Not answered.</div>
                    )}
                    {open && (
                        <div className="mt-2 flex flex-col gap-2">
                            {choices.length > 0 && (
                                <div className={detailed ? 'flex flex-col gap-1.5' : 'flex flex-wrap gap-1.5'}>
                                    {choices.map((c) =>
                                        detailed ? (
                                            <DetailedChoice
                                                key={c.label}
                                                choice={c}
                                                checked={several ? picked.includes(c.label) : undefined}
                                                onPick={() => pick(c.label)}
                                            />
                                        ) : (
                                            <button
                                                key={c.label}
                                                type="button"
                                                onClick={() => pick(c.label)}
                                                className="min-h-7 rounded-[var(--control-radius)] border border-input bg-popover px-2.5 py-1 text-start text-xs font-medium shadow-xs/5 hover:bg-accent/50"
                                            >
                                                {c.label}
                                            </button>
                                        )
                                    )}
                                </div>
                            )}
                            <form
                                onSubmit={(e) => {
                                    e.preventDefault();
                                    if (answer) onAnswer(part.toolCallId, answer);
                                }}
                                className="flex gap-1.5"
                            >
                                <input
                                    value={text}
                                    onChange={(e) => setText(e.target.value)}
                                    aria-label="Your answer"
                                    placeholder={
                                        several
                                            ? 'Pick one or more, or type an answer'
                                            : choices.length
                                              ? 'Or type an answer'
                                              : 'Type an answer'
                                    }
                                    className="h-7 min-w-0 flex-1 rounded-[var(--control-radius)] border border-input bg-transparent px-2 text-xs outline-none focus:ring-2 focus:ring-ring/40"
                                />
                                <button
                                    type="submit"
                                    disabled={!answer}
                                    className="h-7 rounded-[var(--control-radius)] bg-primary px-2.5 text-xs font-medium text-primary-foreground disabled:opacity-50"
                                >
                                    Answer
                                </button>
                            </form>
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}

/**
 * A choice with its description under the label and its preview below.
 * @param props.choice the choice
 * @param props.checked whether it is picked, where several may be (undefined: a click answers)
 * @param props.onPick the click
 */
function DetailedChoice({ choice, checked, onPick }: { choice: AskChoice; checked?: boolean; onPick: () => void }) {
    return (
        <div className="min-w-0">
            <button
                type="button"
                aria-pressed={checked}
                onClick={onPick}
                className={cn(
                    'flex w-full items-start gap-2 rounded-[var(--control-radius)] border border-input bg-popover px-2.5 py-1.5 text-start shadow-xs/5 hover:bg-accent/50',
                    checked && 'border-primary/60'
                )}
            >
                {checked !== undefined && (
                    <span
                        aria-hidden
                        className={cn(
                            'mt-px flex size-3.5 shrink-0 items-center justify-center rounded-[4px] border border-input',
                            checked && 'border-primary bg-primary text-primary-foreground'
                        )}
                    >
                        {checked && <CheckIcon className="size-2.5 stroke-3" />}
                    </span>
                )}
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="text-xs font-medium break-words">{choice.label}</span>
                    {choice.description && (
                        <span className="text-xs break-words text-muted-foreground">{choice.description}</span>
                    )}
                </span>
            </button>
            {/* Beside the button, not in it: a preview can hold links and code to select, and a click answers. */}
            {choice.preview && (
                <div className="mt-1 max-h-64 overflow-auto rounded-[var(--control-radius)] border border-border/60 bg-background/50 px-2.5 py-2 text-xs">
                    {isTextLayout(choice.preview) ? (
                        <pre className="font-mono text-[11px] leading-snug whitespace-pre">{choice.preview}</pre>
                    ) : (
                        <Markdown text={choice.preview} />
                    )}
                </div>
            )}
        </div>
    );
}
