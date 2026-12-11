import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { WebSocket } from 'ws';
import type { ForgeContext } from './context.ts';

/**
 * Terminal sessions (design §5.3): the user's shells in a project folder through a real PTY (`@lydell/node-pty`, the
 * node-pty code with one prebuilt package per platform), viewed with xterm.js over a WebSocket; and read-only sessions
 * that mirror the agent's commands as they run. When the native PTY can't load, shells fall back to plain pipes:
 * commands still run, but without a TTY (no line editing, colors, or full-screen programs).
 *
 * Wire format (JSON text frames): client → server `{t:'i', d}` input, `{t:'r', c, r}` resize; server → client
 * `{t:'o', d}` output, `{t:'x', code}` exit, `{t:'m', mode}` the session's mode on attach.
 */

type PtyProcess = {
    onData(cb: (d: string) => void): void;
    onExit(cb: (e: { exitCode: number }) => void): void;
    write(d: string): void;
    resize(c: number, r: number): void;
    kill(): void;
    pid: number;
};

export interface SessionInfo {
    id: string;
    projectId: string;
    title: string;
    kind: 'shell' | 'command';
    /** pty: a real terminal; pipe: the fallback; mirror: read-only view of an agent command. */
    mode: 'pty' | 'pipe' | 'mirror';
    readOnly: boolean;
    exitCode: number | null;
    createdAt: string;
}

interface Session extends SessionInfo {
    buffer: string;
    viewers: Set<WebSocket>;
    pty?: PtyProcess;
    child?: ChildProcess;
}

/** Scrollback kept per session for viewers that attach later (characters). */
const BUFFER = 256 * 1024;

let ptyModule: { spawn: (file: string, args: string[], o: any) => PtyProcess } | null | undefined;

/**
 * The native PTY module, loaded once (null when it can't load: an unsupported platform or a broken install). Loaded
 * with require because it's a native CommonJS addon kept outside the server bundle.
 */
export function loadPty(): typeof ptyModule {
    if (ptyModule !== undefined) return ptyModule;
    try {
        const req = createRequire(import.meta.url);
        ptyModule = req('@lydell/node-pty');
    } catch {
        ptyModule = null;
    }
    return ptyModule;
}

/** The user's shell: PowerShell 7 (pwsh) or Windows PowerShell on Windows, $SHELL elsewhere. */
export function userShell(): { file: string; args: string[] } {
    if (process.platform === 'win32') {
        const pwsh = spawnSync('where', ['pwsh.exe'], { encoding: 'utf8', windowsHide: true });
        return { file: pwsh.status === 0 ? 'pwsh.exe' : 'powershell.exe', args: ['-NoLogo'] };
    }
    return { file: process.env.SHELL || '/bin/bash', args: ['-l'] };
}

export class PtyManager {
    private sessions = new Map<string, Session>();
    constructor(private readonly ctx: ForgeContext) {}

    /** A project's sessions, oldest first (without buffers). */
    list(projectId: string): SessionInfo[] {
        return [...this.sessions.values()].filter((s) => s.projectId === projectId).map((s) => this.info(s));
    }

    private info(s: Session): SessionInfo {
        const { buffer: _b, viewers: _v, pty: _p, child: _c, ...pub } = s;
        return pub;
    }

    /** Appends output to a session and sends it to its viewers. */
    private out(s: Session, d: string): void {
        s.buffer = (s.buffer + d).slice(-BUFFER);
        const frame = JSON.stringify({ t: 'o', d });
        for (const v of s.viewers) if (v.readyState === 1) v.send(frame);
    }

    private exit(s: Session, code: number): void {
        s.exitCode = code;
        const frame = JSON.stringify({ t: 'x', code });
        for (const v of s.viewers) if (v.readyState === 1) v.send(frame);
        this.ctx.bus.emit({ type: 'terminals', projectId: s.projectId });
    }

    /**
     * Opens a shell in the project folder (the user's own terminal: unrestricted, the full environment).
     * @param cols initial width
     * @param rows initial height
     */
    createShell(projectId: string, cols = 100, rows = 30): SessionInfo {
        const project = this.ctx.store.project(projectId);
        if (!project) throw new Error('Unknown project');
        const shell = userShell();
        const n = this.list(projectId).filter((s) => s.kind === 'shell').length + 1;
        const base = {
            id: randomUUID(),
            projectId,
            title: `Terminal ${n}`,
            kind: 'shell' as const,
            readOnly: false,
            exitCode: null,
            createdAt: new Date().toISOString(),
            buffer: '',
            viewers: new Set<WebSocket>(),
        };
        const mod = loadPty();
        let s: Session;
        if (mod) {
            // no-windows-hide: a pseudo terminal has no console window, and node-pty has no such option.
            const p = mod.spawn(shell.file, shell.args, {
                name: 'xterm-256color',
                cols,
                rows,
                cwd: project.path,
                env: { ...process.env, TERM: 'xterm-256color' },
            });
            s = { ...base, mode: 'pty', pty: p };
            p.onData((d) => this.out(s, d));
            p.onExit((e) => this.exit(s, e.exitCode));
        } else {
            const child = spawn(shell.file, shell.args, { cwd: project.path, env: process.env, windowsHide: true });
            s = { ...base, mode: 'pipe', child };
            child.stdout?.on('data', (d) => this.out(s, d.toString()));
            child.stderr?.on('data', (d) => this.out(s, d.toString()));
            child.on('exit', (code) => this.exit(s, code ?? -1));
            this.out(s, 'Forge: the native terminal is unavailable here, so this shell runs without a TTY.\r\n');
        }
        this.sessions.set(s.id, s);
        this.ctx.bus.emit({ type: 'terminals', projectId });
        return this.info(s);
    }

    /**
     * A read-only session that mirrors an agent command (the caller feeds it with `feed` and ends it with `end`).
     * @param title the command line
     */
    createMirror(
        projectId: string,
        title: string
    ): { id: string; feed: (d: string) => void; end: (code: number) => void } {
        const s: Session = {
            id: randomUUID(),
            projectId,
            title,
            kind: 'command',
            mode: 'mirror',
            readOnly: true,
            exitCode: null,
            createdAt: new Date().toISOString(),
            buffer: '',
            viewers: new Set(),
        };
        this.sessions.set(s.id, s);
        this.ctx.bus.emit({ type: 'terminals', projectId });
        // Terminals want CRLF; command output from pipes is usually bare LF.
        return { id: s.id, feed: (d) => this.out(s, d.replace(/\r?\n/g, '\r\n')), end: (code) => this.exit(s, code) };
    }

    /**
     * Connects a WebSocket to a session: replays the scrollback, then streams; input and resize only for writable ones.
     * @returns false for an unknown session
     */
    attach(ws: WebSocket, id: string): boolean {
        const s = this.sessions.get(id);
        if (!s) return false;
        s.viewers.add(ws);
        ws.send(JSON.stringify({ t: 'm', mode: s.mode, readOnly: s.readOnly }));
        if (s.buffer) ws.send(JSON.stringify({ t: 'o', d: s.buffer }));
        if (s.exitCode !== null) ws.send(JSON.stringify({ t: 'x', code: s.exitCode }));
        ws.on('message', (raw) => {
            if (s.readOnly) return;
            let m: any;
            try {
                m = JSON.parse(String(raw));
            } catch {
                return;
            }
            if (m.t === 'i' && typeof m.d === 'string') {
                if (s.pty) s.pty.write(m.d);
                else if (s.child?.stdin?.writable) {
                    // Pipes have no line discipline: echo and translate Enter so typing still works.
                    const d = m.d.replace(/\r/g, '\n');
                    this.out(s, m.d.replace(/\r/g, '\r\n'));
                    s.child.stdin.write(d);
                }
            } else if (m.t === 'r' && s.pty && Number.isFinite(m.c) && Number.isFinite(m.r)) {
                s.pty.resize(Math.max(10, Math.min(500, m.c)), Math.max(4, Math.min(200, m.r)));
            }
        });
        ws.on('close', () => s.viewers.delete(ws));
        return true;
    }

    /** Ends a session (kills its process) and forgets it. */
    close(id: string): void {
        const s = this.sessions.get(id);
        if (!s) return;
        this.sessions.delete(id);
        try {
            s.pty?.kill();
            s.child?.kill();
        } catch {
            // already gone
        }
        for (const v of s.viewers) v.close();
        this.ctx.bus.emit({ type: 'terminals', projectId: s.projectId });
    }

    closeAll(): void {
        for (const id of [...this.sessions.keys()]) this.close(id);
    }
}
