/**
 * Whether a server script value does anything worth a warning: not empty, and not a widget's stub (every widget keeps
 * a server.js: comments around an empty IIFE, or the scaffold's untouched placeholder line). A menu item's empty
 * `script` field isn't server code either.
 * @param v the field's (new) value
 */
export function runsServerCode(v: unknown): boolean {
    const code = String(v ?? '')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/.*$/gm, '$1')
        .replace(/\s+/g, '');
    if (!code) return false;
    const body = code.match(/^\(function\([^)]*\)\{([\s\S]*)\}\)\([^)]*\);?$/);
    if (!body) return true;
    // An empty body, 'use strict', or the scaffold's placeholder (forge-core create/templates.ts widget server.js).
    const rest = body[1]!
        .replace(/^['"]usestrict['"];?/, '')
        .replace(/^data\.message='Edit[^']*server\.jstofilldata\.';/, '');
    return rest.length > 0;
}
