// Copied from react-portal packages/portal-host/src/components/ui/chart-frame.jsx (the host kit's components:chart-frame,
// used by the chart gallery's scripts/seed/components/@charts/* blocks): the pieces the Usage chart uses, unchanged in
// behavior: ToolbarGroup (the kit's ButtonGroup), ToolbarSelect, ChartMoreMenu and its CSV / clipboard helpers, plus
// the Frame re-exports. Changes for Forge only: imports; the menu uses Forge's Base UI menu primitives
// (components/ui/primitives.tsx) and ToolbarSelect uses Forge's Select (components/ui/form.tsx) instead of the kit's
// dropdown-menu and select, which Forge doesn't ship.
// Component props are typed `any` (the kit's JSX is untyped); the files are not type-checked inside.
// @ts-nocheck
import * as React from 'react';
import { toast } from 'sonner';
import { CheckIcon, ClipboardIcon, DownloadIcon, EllipsisIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Frame, FramePanel, FrameHeader, FrameTitle, FrameDescription, FrameFooter } from './frame';
import { Button } from '../ui/button';
import { Select } from '../ui/form';
import { MenuContent, MenuItem, MenuRoot, MenuSeparator, MenuTrigger } from '../ui/primitives';

/** The kit's ButtonGroup (components:split-button): joined buttons with shared borders. */
function ButtonGroup({ className, orientation = 'horizontal', ...props }: any) {
    return (
        <div
            role="group"
            data-slot="button-group"
            data-orientation={orientation}
            className={cn(
                'flex w-fit items-stretch *:focus-visible:relative *:focus-visible:z-10',
                orientation === 'vertical'
                    ? 'flex-col *:not-first:border-t-0 *:not-first:rounded-t-none *:not-last:rounded-b-none'
                    : '*:not-first:border-l-0 *:not-first:rounded-l-none *:not-last:rounded-r-none',
                className
            )}
            {...props}
        />
    );
}

/** Joined toolbar buttons (shared borders). */
function ToolbarGroup({ className, ...props }: any) {
    return <ButtonGroup className={className} {...props} />;
}

/**
 * A toolbar select (the kit's ToolbarSelect): the current option's label in an outline trigger, a menu of options.
 * In Forge it is Forge's Select; `label` names it for assistive tech.
 */
function ToolbarSelect({ options, value, onValueChange, label, className }: any) {
    const list = (options || []).map((o) => (typeof o === 'string' ? { value: o, label: o } : o));
    const current = list.find((o) => o.value === value) || list[0];
    return (
        <Select
            value={value}
            onChange={(v) => onValueChange && onValueChange(v)}
            options={list.map((o) => ({ value: o.value, label: o.label }))}
            className={className}
            aria-label={label ? `${label}: ${current ? current.label : ''}` : undefined}
        />
    );
}

function csvCell(v) {
    const s = v == null ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Rows → CSV text. `columns`: keys, or { key, label, value(row) }; default: the first row's keys.
 */
function rowsToCsv(rows, columns) {
    const list = rows || [];
    const cols = (columns && columns.length ? columns : Object.keys(list[0] || {})).map((c) =>
        typeof c === 'string' ? { key: c, label: c } : { label: c.key, ...c }
    );
    const head = cols.map((c) => csvCell(c.label)).join(',');
    const body = list.map((r) => cols.map((c) => csvCell(c.value ? c.value(r) : r[c.key])).join(','));
    return [head].concat(body).join('\r\n');
}

/** Download text as a file (CSV by default). */
function downloadText(filename, text, mime = 'text/csv;charset=utf-8') {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
        URL.revokeObjectURL(url);
        a.remove();
    }, 0);
}

/** Copy text to the clipboard; resolves true / false. */
async function copyText(text) {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch (e) {
        try {
            const t = document.createElement('textarea');
            t.value = text;
            t.style.position = 'fixed';
            t.style.opacity = '0';
            document.body.appendChild(t);
            t.select();
            const ok = document.execCommand('copy');
            t.remove();
            return ok;
        } catch (e2) {
            return false;
        }
    }
}

function slug(s) {
    return (
        String(s || 'chart')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '') || 'chart'
    );
}

/**
 * The "…" menu: Export CSV (`csv`: { rows, columns, filename }), Copy summary (`summary`: text or
 * () => text), then any extra `items` ({ label, icon, onSelect } | { type: 'separator' }). Each
 * action confirms with a toast.
 */
function ChartMoreMenu({ title, csv, json, summary, items, label = 'More actions', align = 'end', className }: any) {
    const name = slug(title);
    const doCsv = () => {
        const c = typeof csv === 'function' ? csv() : csv;
        downloadText(c.filename || `${name}.csv`, rowsToCsv(c.rows, c.columns));
        toast.success('CSV downloaded', { description: c.filename || `${name}.csv` });
    };
    const doJson = () => {
        const j = typeof json === 'function' ? json() : json;
        downloadText(j.filename || `${name}.json`, JSON.stringify(j.data, null, 2), 'application/json');
        toast.success('JSON downloaded', { description: j.filename || `${name}.json` });
    };
    const doCopy = async () => {
        const text = typeof summary === 'function' ? summary() : summary;
        const ok = await copyText(text);
        if (ok) toast.success('Summary copied');
        else toast.error('Could not copy to the clipboard');
    };
    return (
        <MenuRoot>
            <MenuTrigger
                render={
                    <Button
                        variant="outline"
                        size="icon-sm"
                        aria-label={label}
                        title={label}
                        className={cn('bg-background', className)}
                    />
                }
            >
                <EllipsisIcon />
            </MenuTrigger>
            <MenuContent align={align} className="w-auto min-w-44">
                {csv ? (
                    <MenuItem onClick={doCsv}>
                        <DownloadIcon />
                        Export CSV
                    </MenuItem>
                ) : null}
                {json ? (
                    <MenuItem onClick={doJson}>
                        <DownloadIcon />
                        Export JSON
                    </MenuItem>
                ) : null}
                {summary ? (
                    <MenuItem onClick={doCopy}>
                        <ClipboardIcon />
                        Copy summary
                    </MenuItem>
                ) : null}
                {(items || []).map((it, i) =>
                    it.type === 'separator' ? (
                        <MenuSeparator key={`s${i}`} />
                    ) : (
                        <MenuItem key={it.label} onClick={it.onSelect} disabled={it.disabled}>
                            {it.checked != null ? <CheckIcon className={it.checked ? '' : 'invisible'} /> : it.icon}
                            {it.label}
                        </MenuItem>
                    )
                )}
            </MenuContent>
        </MenuRoot>
    );
}

export {
    Frame,
    FramePanel,
    FrameHeader,
    FrameTitle,
    FrameDescription,
    FrameFooter,
    ToolbarGroup,
    ToolbarSelect,
    ChartMoreMenu,
    rowsToCsv,
};
