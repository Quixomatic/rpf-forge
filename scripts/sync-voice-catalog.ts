/**
 * Generates the voice catalog Forge bakes in from the pinned `@handy-computer/models` (scripts/voice-catalog.ts), and
 * the model recommendation policy beside it:
 *
 *   src/server/speech/voice-catalog.json          the models offered, with their Hugging Face pins
 *   src/shared/speech-recommendation-policy.json  the benchmark method setup uses to pick a model
 *
 *   bun run scripts/sync-voice-catalog.ts          write both files
 *   bun run scripts/sync-voice-catalog.ts --check  fail when either differs from what the pinned source generates
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { catalog } from '@handy-computer/models';
import { catalogText, ENGINE_VERSION, generateVoiceCatalog } from './voice-catalog.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
/** The baked catalog. */
export const CATALOG_FILE = join(ROOT, 'src', 'server', 'speech', 'voice-catalog.json');
/** The recommendation policy. */
export const POLICY_FILE = join(ROOT, 'src', 'shared', 'speech-recommendation-policy.json');

/**
 * What the pinned source generates.
 * @returns both files' text
 * @throws when the installed source isn't the version package.json pins
 */
export function expectedVoiceFiles(): { catalog: string; policy: string } {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    const require = createRequire(import.meta.url);
    const source = require.resolve('@handy-computer/models/catalog.json');
    const sourceVersion = JSON.parse(readFileSync(join(dirname(source), 'package.json'), 'utf8')).version as string;
    if (sourceVersion !== manifest.devDependencies['@handy-computer/models'])
        throw new Error('Install the exact pinned @handy-computer/models version before generating.');
    const generated = generateVoiceCatalog(catalog.data, sourceVersion, ENGINE_VERSION);
    const { fastCpuMaxWaitSeconds, ...methodology } = catalog.methodology;
    return {
        catalog: catalogText(generated),
        policy: JSON.stringify({ ...methodology, fastMaxWaitSeconds: fastCpuMaxWaitSeconds }, null, 4) + '\n',
    };
}

/**
 * Reads a file, or '' when it's missing.
 * @param file the path
 */
function readOr(file: string): string {
    try {
        return readFileSync(file, 'utf8');
    } catch {
        return '';
    }
}

/** The script. */
function main(): void {
    const expected = expectedVoiceFiles();
    if (process.argv.includes('--check')) {
        if (readOr(CATALOG_FILE) !== expected.catalog || readOr(POLICY_FILE) !== expected.policy) {
            console.error('The voice catalog differs: run bun run scripts/sync-voice-catalog.ts.');
            process.exit(1);
        }
        console.log('The baked voice catalog matches the pinned source.');
        return;
    }
    writeFileSync(CATALOG_FILE, expected.catalog);
    writeFileSync(POLICY_FILE, expected.policy);
    console.log(
        `Generated the voice catalog from @handy-computer/models (${JSON.parse(expected.catalog).sourceVersion}).`
    );
}

if (import.meta.main) main();
