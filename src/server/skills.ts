import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * Skills the composer's `$` menu offers, and how a `$name` mention reaches the agent (the reference app's inline
 * skills).
 *
 * Sources, first wins on a name clash (the closest copy is the one Claude Code itself loads):
 * - project: `<project>/.claude/skills/<name>/SKILL.md`;
 * - personal: `<CLAUDE_CONFIG_DIR or ~/.claude>/skills/<name>/SKILL.md`;
 * - rpf: the skills bundled with rpf (forge-core's guides), whether or not they're installed.
 */

export type SkillSource = 'project' | 'personal' | 'rpf';

export interface SkillInfo {
    name: string;
    description: string;
    source: SkillSource;
    /** The SKILL.md file. */
    path: string;
    /** Whether Claude Code finds it on its own (installed in the project or the user folder). */
    installed: boolean;
}

/**
 * The composer chip rule for `$name` (and any other currency sign), the same tokens the client draws as chips: a
 * leading sign, then a name with at least one letter, never an amount like `$5` or `$10k`.
 */
export const SKILL_MENTION =
    /(^|\s)\p{Sc}(?![0-9][0-9_]*(?:[kKmMbBtT]|[eE][0-9]+)?(?:\s|$))(?=[a-zA-Z0-9:_-]*[a-zA-Z])([a-zA-Z0-9][a-zA-Z0-9:_-]*)(?=\s|$)/gu;

/** Claude Code's user folder (CLAUDE_CONFIG_DIR, else ~/.claude), as rpf's skills command resolves it. */
export function claudeHome(): string {
    return process.env.CLAUDE_CONFIG_DIR ? resolve(process.env.CLAUDE_CONFIG_DIR) : join(homedir(), '.claude');
}

/**
 * The YAML frontmatter's top-level string values (quotes stripped). Folded and literal block scalars
 * (`description: >` / `|` with indented lines under it) are read as one line, as the menu shows one line anyway.
 * @param md the SKILL.md text (the head is enough)
 * @returns the keys found
 */
export function frontmatter(md: string): Record<string, string> {
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md);
    const out: Record<string, string> = {};
    if (!m) return out;
    const lines = m[1]!.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(lines[i]!);
        if (!kv) continue;
        let value = kv[2]!.trim();
        if (/^[>|][+-]?$/.test(value)) {
            const block: string[] = [];
            while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]!) || !lines[i + 1]!.trim())) {
                block.push(lines[++i]!.trim());
            }
            value = block.filter(Boolean).join(' ');
        }
        out[kv[1]!] = value.replace(/^(['"])([\s\S]*)\1$/, '$2');
    }
    return out;
}

/**
 * The skills in one folder of skill folders.
 * @param root the folder holding `<name>/SKILL.md`
 * @param source what to label them
 * @param installed whether Claude Code loads this folder itself
 */
function scan(root: string | undefined, source: SkillSource, installed: boolean): SkillInfo[] {
    if (!root || !existsSync(root)) return [];
    const out: SkillInfo[] = [];
    let names: string[] = [];
    try {
        names = readdirSync(root).sort();
    } catch {
        return [];
    }
    for (const name of names) {
        const file = join(root, name, 'SKILL.md');
        try {
            if (!statSync(join(root, name)).isDirectory() || !existsSync(file)) continue;
            // Only the head is needed for the frontmatter; a skill body can be long.
            const head = readFileSync(file, 'utf8').slice(0, 4096);
            const fm = frontmatter(head);
            // The folder name is what `/name` and `$name` use, as Claude Code keys skills by folder.
            out.push({ name, description: fm.description || '', source, path: file, installed });
        } catch {
            // unreadable: skip it
        }
    }
    return out;
}

/**
 * Every skill the `$` menu offers for a project.
 * @param projectPath the project folder (undefined outside a project)
 * @param bundledDir rpf's bundled skills folder, when this run knows it
 * @param claudeDir Claude Code's user folder (a Claude connection's own CLAUDE_CONFIG_DIR, else the default)
 * @returns skills by name, project first, then personal, then rpf's
 */
export function listSkills(
    projectPath: string | undefined,
    bundledDir: string | undefined,
    claudeDir: string = claudeHome()
): SkillInfo[] {
    const seen = new Set<string>();
    const out: SkillInfo[] = [];
    for (const s of [
        ...scan(projectPath ? join(projectPath, '.claude', 'skills') : undefined, 'project', true),
        ...scan(join(claudeDir, 'skills'), 'personal', true),
        ...scan(bundledDir, 'rpf', false),
    ]) {
        if (seen.has(s.name)) continue;
        seen.add(s.name);
        out.push(s);
    }
    return out;
}

/** One `$name` mention of a known skill in a prompt. */
interface Mention {
    skill: SkillInfo;
    start: number;
    end: number;
}

/**
 * The known skills a prompt mentions, in order.
 * @param prompt the user's text
 * @param skills the skills by name
 */
function mentions(prompt: string, skills: ReadonlyMap<string, SkillInfo>): Mention[] {
    const out: Mention[] = [];
    for (const m of prompt.matchAll(SKILL_MENTION)) {
        const skill = skills.get(m[2] || '');
        if (!skill) continue;
        const start = (m.index ?? 0) + (m[1]?.length ?? 0);
        out.push({ skill, start, end: (m.index ?? 0) + m[0].length });
    }
    return out;
}

/**
 * The skill's instructions as a block after the prompt, for models that have no skill loader (BYOK) and for rpf
 * skills that aren't installed where Claude Code would find them.
 * @param skill the skill
 * @returns the block, or '' when the file can't be read
 */
function inlineBlock(skill: SkillInfo): string {
    try {
        const body = readFileSync(skill.path, 'utf8');
        return `<skill name="${skill.name}">\nThe user invoked the ${skill.name} skill. Follow its instructions:\n\n${body.trim()}\n</skill>`;
    } catch {
        return '';
    }
}

/**
 * A prompt for a BYOK model: the text as typed, then each mentioned skill's instructions once (deterministic, so the
 * provider's prefix cache still holds on later steps).
 * @param prompt the user's text
 * @param skills the project's skills
 * @returns the text the model gets
 */
export function expandSkillsInline(prompt: string, skills: SkillInfo[]): string {
    const byName = new Map(skills.map((s) => [s.name, s]));
    const blocks = inlineBlocks(mentions(prompt, byName).map((m) => m.skill));
    return blocks ? `${prompt}\n\n${blocks}` : prompt;
}

/**
 * The inline blocks of some skills, each once, in order.
 * @param skills the mentioned skills (repeats allowed)
 * @returns the blocks joined by blank lines, or ''
 */
function inlineBlocks(skills: SkillInfo[]): string {
    const done = new Set<string>();
    const blocks: string[] = [];
    for (const s of skills) {
        if (done.has(s.name)) continue;
        done.add(s.name);
        const b = inlineBlock(s);
        if (b) blocks.push(b);
    }
    return blocks.join('\n\n');
}

/**
 * A prompt for Claude Code (the reference app's Claude skill dispatch). Claude Code expands one skill per message,
 * and only when `/name` starts a text block, with everything after it as the skill's arguments. So the last
 * installed skill mentioned becomes its own final block, `/name <rest of the prompt>`, after a first block holding
 * the whole prompt with mentions as `/name` words (only when text comes before it). Skills Claude Code can't find
 * (rpf's bundled ones that aren't installed) are inlined into the first block instead.
 * @param prompt the user's text
 * @param skills the project's skills
 * @returns the text, or the text blocks of one message, to offer the session
 */
export function expandSkillsForClaude(prompt: string, skills: SkillInfo[]): string | string[] {
    const byName = new Map(skills.map((s) => [s.name, s]));
    const found = mentions(prompt, byName);
    if (!found.length) return prompt;
    const native = found.filter((m) => m.skill.installed);
    const inlined = inlineBlocks(found.filter((m) => !m.skill.installed).map((m) => m.skill));
    const last = native.at(-1);
    if (!last) return `${prompt}\n\n${inlined}`;
    let withSlashes = '';
    let cursor = 0;
    for (const m of native) {
        withSlashes += `${prompt.slice(cursor, m.start)}/${m.skill.name}`;
        cursor = m.end;
    }
    withSlashes = `${withSlashes}${prompt.slice(cursor)}`.trimEnd();
    const command = `/${last.skill.name}${prompt.slice(last.end)}`.trimEnd();
    const leading = prompt.slice(0, last.start).trim() ? withSlashes : '';
    const first = [leading, inlined].filter(Boolean).join('\n\n');
    return first ? [first, command] : command;
}
