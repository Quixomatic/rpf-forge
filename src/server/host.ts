import { existsSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { ForgeContext } from './context.ts';

/**
 * The host seam (.plans/forge-desktop.md §4.1, D1): what differs between Forge in a browser tab (`rpf forge`) and
 * Forge in the desktop app. The server stays identical; the process that starts it (rpf's forge command, in either
 * mode) passes a host that knows how to bring the UI forward and whether it may stop for another Forge.
 *
 * Later phases add the desktop's update transport, folder dialogs, reveal and notifications here (D2, D5).
 */

/** Which kind of Forge this is (the same names as forge-core's lock records). */
export type ForgeHostKind = 'browser' | 'desktop';

/** The host Forge runs in. */
export interface ForgeHost {
    kind: ForgeHostKind;
    /** The desktop app's own version (Settings › About shows it next to the bundled rpf's); absent in a browser. */
    appVersion?: string;
    /**
     * The Claude Code executable a connection without its own binary path runs. The desktop app ships the Agent SDK
     * without the Claude Code builds it bundles (the reference app does the same), so it runs the user's `claude`;
     * absent in a browser, where npm rpf's SDK brings its own.
     */
    claudeBinary?: string;
    /**
     * Brings Forge's UI forward at a path (`/p/<project id>`). The desktop focuses its window and navigates; in a
     * browser there is nothing to focus from the server, so it is absent and the caller opens a tab itself.
     */
    focus?(path: string): void;
    /**
     * Stops this Forge because another one takes over (the desktop app asking a browser-mode Forge). Absent when this
     * Forge must not be stopped from outside (the desktop's own server: its window would only restart it).
     */
    quit?(): void;
}

/** The default host: `rpf forge` in a browser tab, with nothing to focus and no outside stop. */
export const BROWSER_HOST: ForgeHost = { kind: 'browser' };

/** A hand-off request from a second `rpf forge` or the desktop app (POST /api/handoff). */
export interface HandoffRequest {
    /** A project folder to open (absolute; registered if new). */
    open?: string;
    /** Bring the UI forward (desktop: focus the window at the project). */
    focus?: boolean;
    /** Stop this Forge so the caller can take over. */
    quit?: boolean;
}

/** The answer to a hand-off. */
export interface HandoffResult {
    host: ForgeHostKind;
    pid: number;
    /** The opened project's id, when `open` was given. */
    projectId?: string;
    /** Where the UI should be (`/p/<id>` or `/`). */
    path: string;
    /** True when this Forge brought its own UI forward (the desktop); false means the caller opens a browser tab. */
    focused: boolean;
    /** True when this Forge is stopping (quit was asked and allowed). */
    quitting: boolean;
}

/** A refused hand-off (bad input, or a quit this host doesn't allow). */
export class HandoffError extends Error {
    /**
     * @param status the HTTP status to answer with
     * @param code a stable code for callers
     * @param message what to show
     */
    constructor(
        readonly status: number,
        readonly code: string,
        message: string
    ) {
        super(message);
    }
}

/** How long a quitting Forge waits so its answer still goes out before it closes. */
export const QUIT_AFTER_MS = 150;

/**
 * Handles a hand-off: opens the project, focuses the UI when the host can, and stops this Forge when asked and allowed.
 * @param ctx the server context (its store registers the project)
 * @param host this Forge's host
 * @param req the request body
 * @returns what happened, for the caller to finish the hand-off (open a browser tab, wait for the lock, ...)
 * @throws HandoffError for a folder that isn't one, or a quit this host refuses
 */
export function handleHandoff(ctx: ForgeContext, host: ForgeHost, req: HandoffRequest): HandoffResult {
    let projectId: string | undefined;
    if (req.open !== undefined) {
        const dir = String(req.open);
        if (!isAbsolute(dir) || !existsSync(dir) || !statSync(dir).isDirectory())
            throw new HandoffError(400, 'bad_folder', `Not a folder: ${dir}`);
        projectId = ctx.store.openProject(dir).id;
    }
    if (req.quit && !host.quit)
        throw new HandoffError(
            409,
            'quit_refused',
            host.kind === 'desktop'
                ? 'This Forge runs in the Forge desktop app; quit the app to stop it.'
                : "This Forge can't be stopped from outside."
        );
    const path = projectId ? `/p/${projectId}` : '/';
    let focused = false;
    if (req.focus && host.focus) {
        host.focus(path);
        focused = true;
    }
    if (req.quit && host.quit) setTimeout(() => host.quit!(), QUIT_AFTER_MS);
    return { host: host.kind, pid: process.pid, projectId, path, focused, quitting: !!req.quit };
}
