import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * User-typed paths (a Claude connection's binary path and CLAUDE_CONFIG_DIR), expanded the way the reference app's
 * pathExpansion.ts / ClaudeHome.ts do. Spawned processes get no shell expansion, so a literal `~/.claude_alt` would
 * reach Claude Code as a folder named `~` under its working directory. Settings keep the value as the user typed it;
 * these run wherever the path is used.
 */

/**
 * Expands a leading `~` (`~`, `~/…`, `~\…`) to the home folder; anything else comes back unchanged.
 * @param value the path as typed
 * @param home the home folder (tests pass their own)
 */
export function expandHomePath(value: string, home: string = homedir()): string {
    if (!value) return value;
    if (value === '~') return home;
    if (value.startsWith('~/') || value.startsWith('~\\')) return join(home, value.slice(2));
    return value;
}

/**
 * A folder path as typed → an absolute path: trimmed, `~` expanded, then resolved (a relative path resolves from
 * Forge's working folder, as the reference app resolves its Claude home). Empty input stays empty.
 * @param value the path as typed
 * @param home the home folder (tests pass their own)
 */
export function resolveUserPath(value: string | undefined, home: string = homedir()): string {
    const v = (value || '').trim();
    return v ? resolve(expandHomePath(v, home)) : '';
}

/**
 * An executable as typed → what to spawn: trimmed and `~` expanded only. A bare command name (`claude`) stays a PATH
 * lookup, so it is not resolved against the working folder (the reference app expands binary paths the same way).
 * @param value the binary path as typed
 * @param home the home folder (tests pass their own)
 */
export function expandBinaryPath(value: string | undefined, home: string = homedir()): string {
    const v = (value || '').trim();
    return v ? expandHomePath(v, home) : '';
}
