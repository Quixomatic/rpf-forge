import * as React from 'react';
import { createFileTreeIconResolver, getBuiltInSpriteSheet, type FileTreeIcons } from '@pierre/trees';
import { FileIcon, FolderIcon } from 'lucide-react';
import { cn } from './utils';
import { useIsDark } from './ui-state';

/**
 * File-type icons: `@pierre/trees`' complete, colored icon set (the one the Files tree draws), so a file's tab, its
 * breadcrumb menu row and its tree row all show the same mark in the same color.
 */

/** The icon config the Files tree and these icons share. */
export const FILE_ICONS: FileTreeIcons = { set: 'complete', colored: true };

const resolver = createFileTreeIconResolver(FILE_ICONS);

// The tree's palette (light, dark): its icon CSS maps each file-type token to one of these families. Outside the
// tree's shadow root that CSS doesn't apply, so the tab icons color themselves from the same values.
const PALETTE: Record<string, readonly [string, string]> = {
    gray: ['#84848a', '#adadb1'],
    red: ['#d52c36', '#ff6762'],
    vermilion: ['#ff8c5b', '#d5512f'],
    orange: ['#d47628', '#ffa359'],
    yellow: ['#d5a910', '#ffd452'],
    green: ['#199f43', '#5ecc71'],
    teal: ['#17a5af', '#64d1db'],
    cyan: ['#1ca1c7', '#68cdf2'],
    blue: ['#1a85d4', '#69b1ff'],
    indigo: ['#693acf', '#9d6afb'],
    purple: ['#a631be', '#d568ea'],
    pink: ['#d32a61', '#ff678d'],
    mauve: ['#594c5b', '#79697b'],
};

/** File-type token → palette family, as the tree's stylesheet assigns them. Unlisted tokens are gray. */
const TOKEN_FAMILY: Record<string, string> = {
    astro: 'purple',
    babel: 'yellow',
    bash: 'green',
    biome: 'blue',
    bootstrap: 'indigo',
    browserslist: 'yellow',
    bun: 'mauve',
    c: 'blue',
    cpp: 'blue',
    claude: 'orange',
    css: 'indigo',
    database: 'purple',
    docker: 'blue',
    eslint: 'indigo',
    git: 'vermilion',
    go: 'cyan',
    graphql: 'pink',
    html: 'orange',
    image: 'pink',
    javascript: 'yellow',
    json: 'orange',
    markdown: 'green',
    mcp: 'teal',
    npm: 'red',
    oxc: 'cyan',
    postcss: 'red',
    prettier: 'teal',
    python: 'blue',
    react: 'cyan',
    ruby: 'red',
    rust: 'orange',
    sass: 'pink',
    svg: 'orange',
    svelte: 'red',
    svgo: 'green',
    swift: 'orange',
    table: 'teal',
    tailwind: 'cyan',
    terraform: 'indigo',
    typescript: 'blue',
    vite: 'purple',
    vscode: 'blue',
    vue: 'green',
    wasm: 'indigo',
    webpack: 'blue',
    yml: 'red',
    zig: 'orange',
    zip: 'orange',
};

const SPRITE_ID = 'forge-file-icon-sprite';

/** Puts the icon sprite in the document once, so every `<use href>` below resolves. */
function ensureSprite(): void {
    if (typeof document === 'undefined' || !document.body || document.getElementById(SPRITE_ID)) return;
    const holder = document.createElement('div');
    holder.id = SPRITE_ID;
    holder.setAttribute('aria-hidden', 'true');
    holder.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none';
    holder.innerHTML = getBuiltInSpriteSheet('complete');
    document.body.prepend(holder);
}

/**
 * The resolved icon for a path: its sprite symbol and its file-type token.
 * @param path a file path or name
 */
export function fileIconFor(path: string): { name: string; token: string; viewBox: string } | null {
    const icon = resolver.resolveIcon('file-tree-icon-file', path);
    if (!icon) return null;
    return {
        name: icon.name,
        token: icon.token ?? (icon.name === 'file-tree-builtin-image' ? 'image' : 'default'),
        viewBox: icon.viewBox ?? '0 0 16 16',
    };
}

/**
 * A file's type icon in its color (light and dark variants), or a folder icon.
 * @param path the file's path or name
 * @param kind file or directory
 * @param className size and spacing (defaults to 16px)
 */
export const FileTypeIcon = React.memo(function FileTypeIcon({
    path,
    kind = 'file',
    className,
}: {
    path: string;
    kind?: 'file' | 'directory';
    className?: string;
}) {
    const dark = useIsDark();
    ensureSprite();
    if (kind === 'directory') return <FolderIcon className={cn('size-4 shrink-0 text-icon-muted', className)} />;
    const icon = fileIconFor(path);
    if (!icon) return <FileIcon className={cn('size-4 shrink-0 text-icon-muted', className)} />;
    const family = PALETTE[TOKEN_FAMILY[icon.token] || 'gray']!;
    return (
        <svg
            aria-hidden="true"
            data-file-icon={icon.name}
            className={cn('size-4 shrink-0', className)}
            style={{ color: family[dark ? 1 : 0] }}
            viewBox={icon.viewBox}
        >
            <use href={`#${icon.name}`} />
        </svg>
    );
});
