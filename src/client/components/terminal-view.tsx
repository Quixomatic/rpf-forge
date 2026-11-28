import * as React from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { useIsDark } from '@/lib/ui-state';

/**
 * One terminal session in xterm.js, connected to the server's PTY over the session's WebSocket (`/api/pty/<id>`).
 * Fits its container (and tells the PTY its size); read-only sessions (mirrors of the agent's commands) take no input.
 * Loaded lazily: xterm only downloads when a terminal is first shown.
 */
export default function TerminalView({ sessionId, onExit }: { sessionId: string; onExit?: (code: number) => void }) {
    const host = React.useRef<HTMLDivElement>(null);
    const dark = useIsDark();
    React.useEffect(() => {
        const el = host.current;
        if (!el) return;
        const css = getComputedStyle(document.documentElement);
        const term = new Terminal({
            fontFamily: css.getPropertyValue('--font-mono') || 'ui-monospace, Consolas, monospace',
            fontSize: 12.5,
            lineHeight: 1.25,
            cursorBlink: true,
            allowProposedApi: false,
            scrollback: 5000,
            theme: dark
                ? { background: '#000000', foreground: '#e5e5e5', cursor: '#e5e5e5', selectionBackground: '#3b4b7a' }
                : { background: '#fdfdfd', foreground: '#18181b', cursor: '#18181b', selectionBackground: '#c7d2fe' },
        });
        const fit = new FitAddon();
        term.loadAddon(fit);
        term.open(el);
        const ws = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/api/pty/${sessionId}`);
        let readOnly = false;
        const sendSize = () => {
            try {
                fit.fit();
            } catch {
                // hidden container
            }
            if (ws.readyState === 1 && !readOnly) ws.send(JSON.stringify({ t: 'r', c: term.cols, r: term.rows }));
        };
        ws.addEventListener('open', sendSize);
        ws.addEventListener('message', (ev) => {
            const f = JSON.parse(String(ev.data));
            if (f.t === 'o') term.write(f.d);
            else if (f.t === 'm') {
                readOnly = !!f.readOnly;
                term.options.disableStdin = readOnly;
                term.options.cursorBlink = !readOnly;
                sendSize();
            } else if (f.t === 'x') {
                term.write(`\r\n\x1b[2m[exited with code ${f.code}]\x1b[0m\r\n`);
                onExit?.(f.code);
            }
        });
        const input = term.onData((d) => {
            if (!readOnly && ws.readyState === 1) ws.send(JSON.stringify({ t: 'i', d }));
        });
        const ro = new ResizeObserver(() => sendSize());
        ro.observe(el);
        term.focus();
        return () => {
            ro.disconnect();
            input.dispose();
            ws.close();
            term.dispose();
        };
        // The theme is applied on mount; a theme switch remounts the view (key includes dark).
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [sessionId, dark]);
    return <div ref={host} className="h-full w-full overflow-hidden px-2 pt-1.5" />;
}
