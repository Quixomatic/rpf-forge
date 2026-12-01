/**
 * Settings tests (F6, no network): connection Test and model lists (provider HTTP stubbed), prices, the per-project
 * override, hidden models in the picker, and Settings › Instances over a fake rpf profiles API (secrets write-only,
 * the browser sign-in with paste-back and its outcome event).
 *
 *   bun run test/settings.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startForge, type ForgeCore } from '#src/server/index.ts';
import type { ProfilesApi, PublicProfile } from '#src/server/core.ts';
import { prettyModelName } from '#src/server/connections.ts';
import { parseNotices } from '#src/server/notices.ts';

let failed = 0;
const ok = (name: string, cond: boolean, extra = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${extra})` : ''}`);
};

// Provider HTTP is stubbed: only calls to the provider hosts are answered here; Forge's own URLs pass through.
const realFetch = globalThis.fetch;
const seen: { url: string; auth: string }[] = [];
globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input?.url || input);
    if (url.startsWith('http://127.0.0.1')) return realFetch(input, init);
    const h = new Headers(init?.headers || {});
    seen.push({ url, auth: h.get('authorization') || h.get('x-api-key') || '' });
    if (url.endsWith('/models') && url.includes('api.z.ai'))
        return new Response(JSON.stringify({ data: [{ id: 'glm-5.3' }, { id: 'glm-5.3-flash' }, { id: 'glm-4.7' }] }), {
            status: 200,
        });
    if (url.includes('api.anthropic.com/v1/models'))
        return new Response(JSON.stringify({ error: { message: 'invalid x-api-key sk-ant-secret-0123456789' } }), {
            status: 401,
        });
    return new Response('not found', { status: 404 });
}) as typeof fetch;

/** A fake of rpf's profiles API (the real one is rpforge/src/commands/forge-profiles.ts). */
function fakeProfiles(): ProfilesApi & { secrets: Map<string, Record<string, string>> } {
    const profiles = new Map<string, PublicProfile>();
    const secrets = new Map<string, Record<string, string>>();
    let def = '';
    const waits = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>();
    return {
        secrets,
        kinds: ['basic', 'oauth-code', 'apikey', 'mtls'],
        kindSecrets: {
            basic: { required: ['password'], optional: [] },
            'oauth-code': { required: [], optional: ['clientSecret'] },
        },
        list: () => ({
            default: def,
            store: { state: 'ok', file: 'memory', keySource: 'test' },
            profiles: [...profiles.values()].map((p) => ({
                ...p,
                default: p.name === def,
                secrets: Object.keys(secrets.get(p.name) || {}),
            })),
        }),
        save: async (o) => {
            if (o.kind === 'basic' && !o.secrets?.password && !secrets.get(o.name)?.password)
                throw new Error('Missing: password');
            profiles.set(o.name, {
                name: o.name,
                default: false,
                instance: `https://${o.instance}.service-now.com`,
                kind: o.kind,
                user: o.user,
                secrets: [],
                token: o.kind.startsWith('oauth') ? 'none' : '-',
                signIn: o.kind,
            });
            secrets.set(o.name, { ...(secrets.get(o.name) || {}), ...(o.secrets || {}) });
            if (o.makeDefault || !def) def = o.name;
            return { profile: o.name, forge: null };
        },
        setDefault: (n) => void (def = n),
        remove: async (n) => {
            profiles.delete(n);
            secrets.delete(n);
            return { revoked: false };
        },
        verify: async () => ({ enabled: true, user: 'dana.reyes' }),
        logout: async () => ({ signedOut: true }),
        loginStart: async (name) => {
            const id = `L${waits.size + 1}`;
            let resolve!: (v: any) => void;
            let reject!: (e: Error) => void;
            const p = new Promise((a, b) => ((resolve = a), (reject = b)));
            p.catch(() => {});
            waits.set(id, { resolve, reject });
            (waits.get(id) as any).p = p;
            return { id, url: `https://example.test/oauth_auth.do?state=s1&client=${name}` };
        },
        loginWait: (id) => (waits.get(id) as any).p,
        loginPaste: (id, v) => {
            const w = waits.get(id);
            if (!w) throw new Error('That sign-in is no longer running');
            if (/state=other/.test(v)) throw new Error('That address is from another sign-in (state mismatch)');
            w.resolve({ enabled: true, user: 'dana.reyes' });
        },
        loginCancel: (id) => waits.get(id)?.reject(new Error('cancelled')),
        // "old-*" instances predate React Portal's sign-in client.
        checkOAuthClient: async (o) =>
            /^old-/.test(o.instance)
                ? {
                      state: 'missing_client',
                      builtIn: !o.clientId,
                      message: "This instance doesn't have React Portal's sign-in client",
                  }
                : { state: 'ok', builtIn: !o.clientId, message: '' },
    };
}

const TMP = mkdtempSync(join(tmpdir(), 'forge-settings-'));
const HOME = join(TMP, 'home');
const PROJ = join(TMP, 'proj');
mkdirSync(PROJ, { recursive: true });
const mem = new Map<string, Record<string, string>>();
const profiles = fakeProfiles();
const core: ForgeCore = {
    version: '0.0.0-test',
    home: HOME,
    secrets: {
        get: (e) => ({ ...(mem.get(e) || {}) }),
        set: (e, s) => (Object.keys(s).length ? mem.set(e, s) : mem.delete(e)) && undefined,
        describe: () => ({ file: 'memory', keySource: 'test' }),
    },
    findWorkspace: () => '',
    workspaceFacts: () => ({ instances: [] }),
    profileFor: () => 'dev',
    mcpCommand: () => ({ command: 'false', args: [] }),
    agentGuide: () => '',
    profiles,
    // About and updates: a fake of rpf's update API (the registry is never asked in tests).
    update: {
        state: () => ({ ...upd }),
        check: async () => {
            upd.latest = '9.9.9';
            upd.newer = true;
            upd.checkedAt = new Date().toISOString();
            return { ...upd };
        },
        // The hand-off is recorded, never real: nothing is installed and the test server doesn't exit.
        quitAndInstall: async () => {
            handoffs++;
            return { id: 'job-test', target: upd.latest as string, log: join(HOME, 'update', 'update.log') };
        },
    },
};
let handoffs = 0;
const upd = {
    current: '0.0.0-test',
    latest: null as string | null,
    checkedAt: '',
    newer: false,
    installer: 'npm',
    command: 'npm install -g @quixomatic/rpf@latest',
    disabled: '',
};
// The notices file lives next to the client folder, as the build writes it.
mkdirSync(join(TMP, 'noapp'), { recursive: true });
writeFileSync(
    join(TMP, 'THIRD_PARTY_NOTICES.txt'),
    'Third-party software bundled in rpf forge (assets/forge-app).\nOwn code note.\n\n- alpha 1.0.0 (MIT)\n- @scope/beta 2.1.0 (Apache-2.0)\n\n' +
        `${'='.repeat(78)}\nalpha 1.0.0\n\nMIT License text\n\n${'='.repeat(78)}\n@scope/beta 2.1.0\n\nApache text\n`
);
const srv = await startForge({ core, appDir: join(TMP, 'noapp'), open: PROJ, devMock: true });
const state = JSON.parse(readFileSync(join(HOME, 'forge-server.json'), 'utf8'));
const H = {
    cookie: `forge_run=${state.run}; forge_csrf=${state.csrf}`,
    'x-forge-token': state.csrf,
    'content-type': 'application/json',
};

/** tRPC call; returns { data } or { error }. */
async function call(path: string, input?: unknown, mutation = false): Promise<{ data?: any; error?: string }> {
    const url =
        `${srv.url}/api/trpc/${path}` +
        (mutation || input === undefined ? '' : `?input=${encodeURIComponent(JSON.stringify(input))}`);
    const r = await fetch(url, {
        method: mutation ? 'POST' : 'GET',
        headers: H,
        body: mutation ? JSON.stringify(input ?? {}) : undefined,
    });
    const j: any = await r.json();
    return j.error ? { error: j.error.message } : { data: j.result.data };
}
const trpc = async (path: string, input?: unknown, mutation = false) => {
    const r = await call(path, input, mutation);
    if (r.error) throw new Error(`${path}: ${r.error}`);
    return r.data;
};

/** Collects events from the SSE channel for a moment. */
async function eventsDuring(fn: () => Promise<void>, ms = 300): Promise<any[]> {
    const ac = new AbortController();
    const got: any[] = [];
    const r = await fetch(`${srv.url}/api/trpc/events`, { headers: H, signal: ac.signal });
    const reader = r.body!.getReader();
    const dec = new TextDecoder();
    const pump = (async () => {
        let buf = '';
        try {
            for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                buf += dec.decode(value, { stream: true });
                for (const line of buf.split('\n'))
                    if (line.startsWith('data: '))
                        try {
                            got.push(JSON.parse(line.slice(6)));
                        } catch {
                            /* partial */
                        }
                buf = buf.slice(buf.lastIndexOf('\n') + 1);
            }
        } catch {
            // aborted
        }
    })();
    await fn();
    await new Promise((r) => setTimeout(r, ms));
    ac.abort();
    await pump;
    return got.map((g) => g.event || g.data?.event || g).filter(Boolean);
}

try {
    const pid = (await trpc('projects.list'))[0].id;
    ok(
        'pretty model names',
        prettyModelName('glm-5.3-flash') === 'GLM 5.3 Flash' && prettyModelName('gpt-5-mini') === 'GPT 5 Mini'
    );

    // Connections: Test (the replay model answers the tiny call), stamped on the connection.
    await trpc('settings.saveConnection', { connection: { id: 'replay', kind: 'mock', name: 'Replay' } }, true);
    const t = await trpc('settings.testConnection', { id: 'replay' }, true);
    ok('test: replay connection replies', t.ok && t.replyChars > 0 && t.model === 'replay', JSON.stringify(t));
    let s = await trpc('settings.get');
    const rep = s.connections.find((c: any) => c.id === 'replay');
    ok(
        'test: checkedAt and status stamped',
        rep.status === 'ready' && !!rep.checkedAt && /Replied in/.test(rep.message)
    );

    // z.ai: /models through the key, the built-in names kept for known ids.
    await trpc(
        'settings.saveConnection',
        { connection: { id: 'zai', kind: 'zai', name: 'z.ai' }, apiKey: 'zai-test-key-abcdef123456' },
        true
    );
    const models = await trpc('settings.fetchModels', { id: 'zai' }, true);
    ok(
        'models: fetched from the provider',
        models.map((m: any) => m.id).join() === 'glm-4.7,glm-5.3,glm-5.3-flash',
        models.map((m: any) => m.id).join()
    );
    ok('models: known ids keep their names', models.find((m: any) => m.id === 'glm-5.3')?.name === 'GLM 5.3');
    ok(
        'models: bearer key sent to z.ai only',
        seen.some(
            (x) => x.url === 'https://api.z.ai/api/paas/v4/models' && x.auth === 'Bearer zai-test-key-abcdef123456'
        )
    );

    // Anthropic: a provider error comes back scrubbed of the key.
    await trpc(
        'settings.saveConnection',
        { connection: { id: 'ant', kind: 'anthropic', name: 'Anthropic' }, apiKey: 'sk-ant-secret-0123456789' },
        true
    );
    const bad = await call('settings.fetchModels', { id: 'ant' }, true);
    ok(
        'models: provider error without the key',
        !!bad.error && /invalid x-api-key/.test(bad.error) && !bad.error.includes('0123456789'),
        bad.error
    );
    const t2 = await trpc('settings.testConnection', { id: 'ant' }, true);
    ok('test: failure reported, scrubbed', !t2.ok && !String(t2.message).includes('0123456789'));

    // Hidden models stay in the list but leave the picker.
    s = await trpc('settings.get');
    const z = s.connections.find((c: any) => c.id === 'zai');
    const { key: _k, needsKey: _n, ...zc } = z;
    await trpc(
        'settings.saveConnection',
        { connection: { ...zc, models: zc.models.map((m: any) => ({ ...m, hidden: m.id === 'glm-5.3-flash' })) } },
        true
    );
    const picker = await trpc('models');
    const zp = picker.find((g: any) => g.connectionId === 'zai');
    ok(
        'picker: hidden model left out',
        !zp.models.some((m: any) => m.id === 'glm-5.3-flash') && zp.models.some((m: any) => m.id === 'glm-5.3')
    );

    // Prices: a user price wins and shows its source; null goes back.
    await trpc('settings.setPrice', { key: 'zai:glm-5.3', price: { input: 2, cached: 0.5, output: 8 } }, true);
    let prices = await trpc('settings.prices');
    let gp = prices.find((p: any) => p.key === 'zai:glm-5.3');
    ok('prices: user price', gp.price.input === 2 && gp.price.source === 'set by you');
    await trpc('settings.setPrice', { key: 'zai:glm-5.3', price: null }, true);
    prices = await trpc('settings.prices');
    gp = prices.find((p: any) => p.key === 'zai:glm-5.3');
    ok('prices: back to the bundled table', gp.price.input === 1.4);

    // Per-project override: new chats in the project start with it.
    await trpc('settings.setDefault', { which: 'chat', model: { connectionId: 'replay', model: 'replay' } }, true);
    await trpc(
        'settings.setProjectDefault',
        { projectId: pid, which: 'chat', model: { connectionId: 'zai', model: 'glm-5.3' } },
        true
    );
    let c = await trpc('chats.create', { projectId: pid }, true);
    ok('override: new chat uses the project model', c.model?.connectionId === 'zai');
    await trpc('settings.setProjectDefault', { projectId: pid, which: 'chat', model: null }, true);
    c = await trpc('chats.create', { projectId: pid }, true);
    ok('override: cleared back to the default', c.model?.connectionId === 'replay');
    s = await trpc('settings.get');
    ok('override: empty entry removed', !s.projects[pid]);

    // Instances over the profiles API.
    let ck = await trpc('profiles.checkOAuthClient', { instance: 'acme-dev' }, true);
    ok('profiles: React Portal sign-in check passes on an instance with the client', ck.state === 'ok' && ck.builtIn);
    ck = await trpc('profiles.checkOAuthClient', { instance: 'old-dev' }, true);
    ok(
        'profiles: an instance without the client is reported with the message',
        ck.state === 'missing_client' && /React Portal's sign-in client/.test(ck.message)
    );
    const missing = await call(
        'profiles.save',
        { name: 'dev', instance: 'acme-dev', kind: 'basic', user: 'dana' },
        true
    );
    ok('profiles: a required secret is enforced', /Missing: password/.test(missing.error || ''));
    await trpc(
        'profiles.save',
        { name: 'dev', instance: 'acme-dev', kind: 'basic', user: 'dana', secrets: { password: 'hunter2-not-real' } },
        true
    );
    let pl = await trpc('profiles.list');
    ok(
        'profiles: listed, secrets by name only',
        pl.profiles[0].name === 'dev' &&
            pl.profiles[0].secrets.join() === 'password' &&
            !JSON.stringify(pl).includes('hunter2')
    );
    ok('profiles: projects using it', pl.profiles[0].projects.length === 1);
    ok(
        'profiles: kinds and secrets per kind',
        pl.kinds.includes('oauth-code') && pl.kindSecrets.basic.required[0] === 'password'
    );
    const v = await trpc('profiles.verify', { name: 'dev' }, true);
    ok('profiles: verify returns /status', v.user === 'dana.reyes');

    // Browser sign-in: started, listed while waiting, finished by a pasted address, reported as an event.
    await trpc('profiles.save', { name: 'test', instance: 'acme-test', kind: 'oauth-code' }, true);
    let loginId = '';
    const evs = await eventsDuring(async () => {
        const started = await trpc('profiles.login', { name: 'test', openBrowser: false }, true);
        loginId = started.id;
        pl = await trpc('profiles.list');
        ok(
            'login: listed while waiting with its link',
            pl.logins.some((l: any) => l.id === loginId && /oauth_auth\.do/.test(l.url))
        );
        const wrong = await call(
            'profiles.loginPaste',
            { id: loginId, value: 'http://localhost:8765/callback?code=x&state=other' },
            true
        );
        ok('login: a foreign state is refused', /state mismatch/.test(wrong.error || ''));
        await trpc(
            'profiles.loginPaste',
            { id: loginId, value: 'http://localhost:8765/callback?code=abc&state=s1' },
            true
        );
    });
    const done = evs.find((e: any) => e.type === 'profiles' && e.login?.id === loginId);
    ok(
        'login: outcome event',
        done?.login.ok === true && done.login.user === 'dana.reyes',
        JSON.stringify(evs.slice(-3))
    );
    pl = await trpc('profiles.list');
    ok('login: no longer listed', !pl.logins.length);
    await trpc('profiles.setDefault', { name: 'test' }, true);
    pl = await trpc('profiles.list');
    ok('profiles: default switched', pl.default === 'test');
    await trpc('profiles.remove', { name: 'dev' }, true);
    pl = await trpc('profiles.list');
    ok('profiles: removed with its secrets', pl.profiles.length === 1 && !profiles.secrets.has('dev'));

    // ---- F6 part 2 ----
    // Accent color and the initials badge: two connections of one kind both get the badge.
    await trpc(
        'settings.saveConnection',
        { connection: { id: 'zai-a', kind: 'zai', name: 'z.ai', models: [] }, apiKey: 'sk-zai-aaaaaaaaaaaaaaaa' },
        true
    );
    await trpc(
        'settings.saveConnection',
        {
            connection: { id: 'zai-b', kind: 'zai', name: 'z.ai Work', models: [], accentColor: '#7c3aed' },
            apiKey: 'sk-zai-bbbbbbbbbbbbbbbb',
        },
        true
    );
    const badAccent = await call(
        'settings.saveConnection',
        { connection: { id: 'zai-c', kind: 'zai', name: 'c', models: [], accentColor: 'purple' } },
        true
    );
    ok('accent: only #rrggbb is accepted', !!badAccent.error);
    let groups = await trpc('models');
    const ga = groups.find((g: any) => g.connectionId === 'zai-a');
    const gb = groups.find((g: any) => g.connectionId === 'zai-b');
    ok('accent: both z.ai connections badged, accent passed', ga?.badge && gb?.badge && gb.accentColor === '#7c3aed');
    await trpc('settings.removeConnection', { id: 'zai-b' }, true);
    groups = await trpc('models');
    const zais = groups.filter((g: any) => g.kind === 'zai');
    ok(
        'accent: a plain connection is badged only while its kind is shared',
        zais.every((g: any) => g.badge === (zais.length > 1 || !!g.accentColor))
    );
    ok('remove: the key entry is gone', !mem.has('ai:zai-b'));

    // Environment: sensitive values go to the store, never forge.json or the browser; plain ones stay readable.
    await trpc(
        'settings.saveConnection',
        {
            connection: {
                id: 'claude',
                kind: 'claude-subscription',
                name: 'Claude',
                models: [],
                environment: [
                    { name: 'HTTPS_PROXY', value: 'http://proxy:8080', sensitive: false },
                    { name: 'ANTHROPIC_AUTH_TOKEN', value: 'tok-secret-123456789', sensitive: true },
                ],
            },
        },
        true
    );
    const fj = readFileSync(join(HOME, 'forge.json'), 'utf8');
    ok('env: the secret is not in forge.json', !fj.includes('tok-secret') && fj.includes('HTTPS_PROXY'));
    ok(
        'env: the secret is in the store',
        mem.get('ai:claude')?.['env:ANTHROPIC_AUTH_TOKEN'] === 'tok-secret-123456789'
    );
    let st = await trpc('settings.get');
    let cl = st.connections.find((c: any) => c.id === 'claude');
    const sec = cl.environment.find((v: any) => v.name === 'ANTHROPIC_AUTH_TOKEN');
    ok('env: the browser sees "set", not the value', sec.set === true && sec.value === undefined);
    ok(
        'env: plain values are readable',
        cl.environment.find((v: any) => v.name === 'HTTPS_PROXY')?.value === 'http://proxy:8080'
    );
    // A save without the value keeps the stored secret (write-only, like keys).
    await trpc(
        'settings.saveConnection',
        {
            connection: {
                ...cl,
                key: undefined,
                needsKey: undefined,
                environment: [{ name: 'ANTHROPIC_AUTH_TOKEN', sensitive: true }],
            },
        },
        true
    );
    ok('env: kept without the value', mem.get('ai:claude')?.['env:ANTHROPIC_AUTH_TOKEN'] === 'tok-secret-123456789');
    st = await trpc('settings.get');
    cl = st.connections.find((c: any) => c.id === 'claude');
    ok('env: a removed variable is gone', cl.environment.length === 1);

    // Diffs and keybindings.
    await trpc('settings.setDiffs', { colors: 'blue-orange', ignoreWhitespace: true }, true);
    st = await trpc('settings.get');
    ok(
        'diffs: saved, layout kept',
        st.diffs.colors === 'blue-orange' && st.diffs.ignoreWhitespace && st.diffs.layout === 'stacked'
    );
    await trpc('settings.setKeybinding', { command: 'usage.open', key: 'mod+shift+u' }, true);
    await trpc('settings.setKeybinding', { command: 'diff.toggle', key: '' }, true);
    st = await trpc('settings.get');
    ok(
        'keys: changed and unassigned',
        st.keybindings.length === 2 && st.keybindings.some((k: any) => k.command === 'diff.toggle' && k.key === '')
    );
    await trpc('settings.setKeybinding', { command: 'usage.open', key: null }, true);
    st = await trpc('settings.get');
    ok('keys: reset removes the entry', st.keybindings.length === 1);

    // Projects: display name and the projects folder.
    await trpc('projects.rename', { id: pid, name: 'Sales portal' }, true);
    let pls = await trpc('projects.list');
    ok('projects: renamed, folder untouched', pls[0].name === 'Sales portal' && pls[0].path === PROJ);
    await trpc('projects.rename', { id: pid, name: '' }, true);
    pls = await trpc('projects.list');
    ok('projects: back to the folder name', pls[0].name === 'proj');
    const relHome = await call('settings.setProjectsHome', { path: 'relative/folder' }, true);
    ok('projects home: a relative path is refused', !!relHome.error);
    const ph = await trpc('settings.setProjectsHome', { path: join(TMP, 'portals') }, true);
    ok(
        'projects home: saved',
        ph.projectsHome === join(TMP, 'portals') && (await trpc('meta')).projectsHome === ph.projectsHome
    );

    // About: the update state and a check; licenses parsed from the build's notices.
    const u0 = await trpc('about.update');
    ok('about: cached state', u0.current === '0.0.0-test' && u0.latest === null);
    const u1 = await trpc('about.checkUpdate', {}, true);
    ok('about: check finds a newer version', u1.newer && u1.latest === '9.9.9');
    const upEvents = await eventsDuring(async () => {
        const r = await trpc('about.runUpdate', {}, true);
        ok('update: handed off (job returned)', r.accepted && r.job?.id === 'job-test' && handoffs === 1);
    });
    ok(
        'update: every tab hears "updating"',
        upEvents.some((e: any) => e.type === 'update' && e.state?.status === 'updating')
    );
    const again = await trpc('about.runUpdate', {}, true);
    ok('update: a second click while handing off is refused', !again.accepted && handoffs === 1);
    const dis = await trpc('about.dismissUpdate', {}, true);
    ok('update: dismiss with no outcome is a no-op', dis.lastUpdate === null);
    const n = await trpc('about.notices');
    ok(
        'licenses: entries with license ids and text',
        n.entries.length === 2 &&
            n.entries[1].name === '@scope/beta' &&
            n.entries[1].license === 'Apache-2.0' &&
            n.entries[0].text === 'MIT License text'
    );
    const parsed = parseNotices(readFileSync(join(TMP, 'THIRD_PARTY_NOTICES.txt'), 'utf8'));
    ok('licenses: npm links', parsed.entries[0]?.sourceUrl === 'https://www.npmjs.com/package/alpha');
    await trpc('settings.setOnboarded', { done: true }, true);
    ok('onboarding: completed stamp', !!(await trpc('settings.get')).onboarding.completedAt);
} catch (e) {
    failed++;
    console.log('FAIL  threw', e);
} finally {
    await srv.close();
    globalThis.fetch = realFetch;
    rmSync(TMP, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
