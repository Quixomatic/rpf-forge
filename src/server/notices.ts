import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Settings › Open-source licenses: the notices file the build writes next to the client
 * (`THIRD_PARTY_NOTICES.txt`, scripts/build.ts), read and split into one entry per package for the panel.
 */

/** One bundled package's notice. */
export interface NoticeEntry {
    name: string;
    version: string;
    license: string;
    /** The package's license text as shipped. */
    text: string;
    /** Where to read about the package (its npm page). */
    sourceUrl: string;
}

/**
 * Parses the notices file: a header, a `- name version (license)` list, then a block per package after a line of
 * `=` characters (`name version`, a blank line, the license text).
 * @param raw the file's text
 * @returns the header line and the entries in file order
 */
export function parseNotices(raw: string): { header: string; entries: NoticeEntry[] } {
    const rule = '='.repeat(78);
    const [head = '', ...blocks] = raw.split(`\n${rule}\n`);
    const licenses = new Map<string, string>();
    // The list carries each package's license id; the blocks carry the text.
    for (const m of head.matchAll(/^- (\S+) (\S+) \(([^)]*)\)$/gm)) licenses.set(`${m[1]} ${m[2]}`, m[3] || '');
    const entries = blocks.map((b) => {
        const nl = b.indexOf('\n');
        const title = (nl < 0 ? b : b.slice(0, nl)).trim();
        const sp = title.lastIndexOf(' ');
        const name = sp > 0 ? title.slice(0, sp) : title;
        const version = sp > 0 ? title.slice(sp + 1) : '';
        return {
            name,
            version,
            license: licenses.get(title) || '',
            text: (nl < 0 ? '' : b.slice(nl + 1)).trim(),
            sourceUrl: `https://www.npmjs.com/package/${name}`,
        };
    });
    return { header: head.split('\n')[0] || '', entries };
}

/**
 * The notices of this build, from the folder above the client (dist/ from source, assets/forge-app installed).
 * @param appDir the built client folder
 * @throws when the file is missing (a build without notices)
 */
export function readNotices(appDir: string): { header: string; entries: NoticeEntry[] } {
    const file = join(dirname(appDir), 'THIRD_PARTY_NOTICES.txt');
    if (!existsSync(file)) throw new Error('This build has no THIRD_PARTY_NOTICES.txt (run the forge-app build)');
    return parseNotices(readFileSync(file, 'utf8'));
}
