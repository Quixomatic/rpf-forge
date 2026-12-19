/**
 * Approvals across restarts and tool calls left without a result (no network, no model calls: the replay model).
 * - an approval pending when the server restarts still runs after it (the signing key persists in the rpf home);
 * - an approval whose signature no longer verifies (the key file replaced) is issued again, not thrown;
 * - a new message after an unanswered or broken approval succeeds: the open call gets a synthetic result;
 * - the Claude path: an answer for a turn that is gone settles the stored request, and the chat stays usable.
 *
 *   bun run test/approvals.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { convertToModelMessages } from 'ai';
import { startForge, type ForgeCore, type ForgeServer } from '#src/server/index.ts';
import { approvalKeyFile, signApproval, verifyApproval } from '#src/server/approvals.ts';
import { settleOpenToolCalls } from '#src/server/agent/run.ts';
import type { ChatRecord } from '#src/server/store.ts';

process.env.FORGE_MOCK_DELAY_MS = '0';
let failed = 0;
/** Prints one check. */
const ok = (name: string, cond: boolean, extra = '') => {
    if (!cond) failed++;
    console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${extra && !cond ? `  (${extra})` : ''}`);
};

const TMP = mkdtempSync(join(tmpdir(), 'forge-approvals-'));
const HOME = join(TMP, 'home');
const PROJ = join(TMP, 'proj');
mkdirSync(PROJ, { recursive: true });
writeFileSync(join(PROJ, 'README.md'), '# Demo\n');

const mem = new Map<string, Record<string, string>>();
const core: ForgeCore = {
    version: '0.0.0-test',
    home: HOME,
    secrets: {
        get: (e) => ({ ...(mem.get(e) || {}) }),
        set: (e, s) => (Object.keys(s).length ? mem.set(e, s) : mem.delete(e)) && undefined,
        describe: () => ({ file: 'memory', keySource: 'test' }),
    },
    findWorkspace: () => '',
    workspaceFacts: () => null,
    mcpCommand: () => ({ command: 'false', args: [] }),
    agentGuide: () => '',
};

let srv!: ForgeServer;
let H: Record<string, string> = {};

/** Starts (or restarts) the server on the same home and refreshes the auth headers. */
async function start() {
    srv = await startForge({ core, appDir: join(TMP, 'noapp'), open: PROJ, devMock: true });
    const state = JSON.parse(readFileSync(join(HOME, 'forge-server.json'), 'utf8'));
    H = {
        cookie: `forge_run=${state.run}; forge_csrf=${state.csrf}`,
        'x-forge-token': state.csrf,
        'content-type': 'application/json',
    };
}

/** tRPC call; returns `{ data }` or `{ error }` so refusals can be checked. */
async function trpc(path: string, input?: unknown, mutation = false): Promise<{ data?: any; error?: any }> {
    const url =
        `${srv.url}/api/trpc/${path}` +
        (mutation ? '' : input === undefined ? '' : `?input=${encodeURIComponent(JSON.stringify(input))}`);
    const r = await fetch(url, {
        method: mutation ? 'POST' : 'GET',
        headers: H,
        body: mutation ? JSON.stringify(input ?? {}) : undefined,
    });
    const j: any = await r.json();
    return j.error ? { error: j.error } : { data: j.result.data };
}

/** POST /api/chat; returns the status, the stream text and any error chunks. */
async function chat(body: unknown): Promise<{ status: number; text: string; errors: string[]; code?: string }> {
    const r = await fetch(`${srv.url}/api/chat`, { method: 'POST', headers: H, body: JSON.stringify(body) });
    const text = await r.text();
    if (!r.ok) return { status: r.status, text, errors: [text], code: JSON.parse(text).code };
    const chunks = text
        .split('\n')
        .filter((l) => l.startsWith('data: ') && l !== 'data: [DONE]')
        .map((l) => JSON.parse(l.slice(6)));
    return { status: r.status, text, errors: chunks.filter((c) => c.type === 'error').map((c) => c.errorText) };
}

/** Asks to delete a file in a new chat; returns the chat id and the stored assistant message with the request. */
async function pendingDelete(pid: string, file: string) {
    writeFileSync(join(PROJ, file), 'x\n');
    const c = (await trpc('chats.create', { projectId: pid }, true)).data;
    // Ask mode: a file delete asks (Workspace mode runs it, since Undo restores a file).
    await trpc('chats.setApprovalMode', { projectId: pid, chatId: c.id, mode: 'ask' }, true);
    await chat({
        projectId: pid,
        chatId: c.id,
        message: { id: `u-${c.id}`, role: 'user', parts: [{ type: 'text', text: `delete ${file}` }] },
    });
    const rec = (await trpc('chats.get', { projectId: pid, chatId: c.id })).data;
    return { chatId: c.id as string, asst: structuredClone(rec.messages.at(-1)) };
}

/** Marks the delete request in a browser copy of the message as approved. */
function approve(asst: any) {
    const part = asst.parts.find((p: any) => p.type === 'tool-delete_path');
    part.state = 'approval-responded';
    part.approval = { ...part.approval, approved: true };
    return asst;
}

try {
    // Signatures match the AI SDK's own (it verifies what we re-sign).
    {
        const f = { approvalId: 'a1', toolCallId: 'c1', toolName: 'shell', input: { b: 1, a: [1, { z: 2, y: 3 }] } };
        const sig = signApproval('k'.repeat(64), f);
        ok('signature verifies under the same key', verifyApproval('k'.repeat(64), sig, f));
        ok('and not under another key', !verifyApproval('j'.repeat(64), sig, f));
        ok(
            'key order does not matter',
            verifyApproval('k'.repeat(64), sig, { ...f, input: { a: [1, { y: 3, z: 2 }], b: 1 } })
        );
    }

    await start();
    const pid = (await trpc('projects.list')).data[0].id;
    await trpc('settings.saveConnection', { connection: { id: 'mock', kind: 'mock', name: 'Replay' } }, true);
    await trpc('settings.setDefault', { which: 'chat', model: { connectionId: 'mock', model: 'replay' } }, true);
    const keyFile = approvalKeyFile(HOME);
    ok('approval key persisted', existsSync(keyFile));
    if (process.platform !== 'win32') ok('approval key is owner-only', (statSync(keyFile).mode & 0o077) === 0);

    // 1. Pending at restart, approved after it: runs.
    {
        const { chatId, asst } = await pendingDelete(pid, 'a.txt');
        await srv.close();
        await start();
        const r = await chat({ projectId: pid, chatId, message: approve(asst) });
        ok('approval after a restart runs', r.status === 200 && !r.errors.length, r.errors.join(' | '));
        ok('the approved delete happened', !existsSync(join(PROJ, 'a.txt')));
    }

    // 2. The key replaced: the approval is issued again (409 approval_expired), then approving works.
    {
        const { chatId, asst } = await pendingDelete(pid, 'b.txt');
        await srv.close();
        rmSync(keyFile);
        await start();
        const r = await chat({ projectId: pid, chatId, message: approve(structuredClone(asst)) });
        ok(
            'unverifiable approval → approval_expired, not a raw error',
            r.status === 409 && r.code === 'approval_expired',
            r.text
        );
        ok('nothing ran', existsSync(join(PROJ, 'b.txt')));
        const rec = (await trpc('chats.get', { projectId: pid, chatId })).data;
        const part = rec.messages.at(-1).parts.find((p: any) => p.type === 'tool-delete_path');
        ok('the request is pending again', part.state === 'approval-requested' && part.approval.approved === undefined);
        const r2 = await chat({ projectId: pid, chatId, message: approve(structuredClone(rec.messages.at(-1))) });
        ok(
            'approving the re-issued request runs',
            r2.status === 200 && !r2.errors.length && !existsSync(join(PROJ, 'b.txt')),
            r2.errors.join(' | ')
        );
    }

    // 3. An approval pending at restart, then a new message instead of an answer: succeeds.
    {
        const { chatId } = await pendingDelete(pid, 'c.txt');
        await srv.close();
        await start();
        const r = await chat({
            projectId: pid,
            chatId,
            message: { id: 'u-new-3', role: 'user', parts: [{ type: 'text', text: 'hello' }] },
        });
        ok(
            'a new message after an unanswered approval succeeds',
            r.status === 200 && !r.errors.length,
            r.errors.join(' | ')
        );
        const rec = (await trpc('chats.get', { projectId: pid, chatId })).data;
        const part = rec.messages[1].parts.find((p: any) => p.type === 'tool-delete_path');
        ok('the open call got a result', part.state === 'output-error' && /never answered/.test(part.errorText));
        ok('nothing ran', existsSync(join(PROJ, 'c.txt')));
    }

    // 4. James's broken chat: an approved call stored without a result (its run failed), then a new message.
    {
        const { chatId, asst } = await pendingDelete(pid, 'd.txt');
        const file = join(HOME, 'projects', pid, 'chats', `${chatId}.json`);
        const stored: ChatRecord = JSON.parse(readFileSync(file, 'utf8'));
        stored.messages[stored.messages.length - 1] = approve(structuredClone(asst));
        // Signed under some other key, as the old per-process key left it.
        (stored.messages.at(-1)!.parts as any[]).find((p) => p.type === 'tool-delete_path').approval.signature = 'bad';
        writeFileSync(file, JSON.stringify(stored));
        const r = await chat({
            projectId: pid,
            chatId,
            message: { id: 'u-new-4', role: 'user', parts: [{ type: 'text', text: 'run the check again' }] },
        });
        ok('a broken chat heals on the next send', r.status === 200 && !r.errors.length, r.errors.join(' | '));
        const rec = (await trpc('chats.get', { projectId: pid, chatId })).data;
        const part = rec.messages[1].parts.find((p: any) => p.type === 'tool-delete_path');
        ok(
            'the approved-but-never-run call reads as interrupted',
            part.state === 'output-error' && /Interrupted/.test(part.errorText)
        );
        ok('and did not run', existsSync(join(PROJ, 'd.txt')));
    }

    // 5. Settled parts make a valid model request: every call has a result.
    {
        const rec: ChatRecord = {
            format: 1,
            id: 'x',
            title: 't',
            createdAt: '',
            updatedAt: '',
            model: null,
            messages: [
                { id: 'u', role: 'user', parts: [{ type: 'text', text: 'go' }] },
                {
                    id: 'a',
                    role: 'assistant',
                    parts: [
                        { type: 'tool-read_file', toolCallId: 't1', state: 'input-available', input: { path: 'x' } },
                        { type: 'tool-ask', toolCallId: 't2', state: 'input-available', input: { question: 'q' } },
                        {
                            type: 'tool-shell',
                            toolCallId: 't3',
                            state: 'approval-responded',
                            input: { command: 'rm x' },
                            approval: { id: 'ap', approved: false },
                        },
                    ] as any,
                },
            ],
        };
        ok('three open calls, the denied one already has a result', settleOpenToolCalls(rec, false) === 2);
        const msgs = await convertToModelMessages(rec.messages as any);
        const calls = msgs
            .flatMap((m: any) => (Array.isArray(m.content) ? m.content : []))
            .filter((p: any) => p.type === 'tool-call');
        const results = msgs
            .flatMap((m: any) => (Array.isArray(m.content) ? m.content : []))
            .filter((p: any) => p.type === 'tool-result');
        ok(
            'every tool call has a result',
            calls.length === 3 && calls.every((c: any) => results.some((r: any) => r.toolCallId === c.toolCallId))
        );
    }

    // 7. An approval answer resumes the run on the same message: the turn keeps its start time and sums the usage of
    //    both segments (the GLM 5.3 Flash chat showed createdAt after finishedAt and only the last segment's usage).
    {
        const { chatId, asst } = await pendingDelete(pid, 'e.txt');
        const first = asst.metadata;
        const r = await chat({ projectId: pid, chatId, message: approve(structuredClone(asst)) });
        ok('the approved run resumes', r.status === 200 && !r.errors.length, r.errors.join(' | '));
        const rec = (await trpc('chats.get', { projectId: pid, chatId })).data;
        const meta = rec.messages.at(-1).metadata;
        ok('the resumed turn keeps its first start time', meta.createdAt === first.createdAt, JSON.stringify(meta));
        ok('createdAt is not after finishedAt', Date.parse(meta.createdAt) <= Date.parse(meta.finishedAt));
        ok(
            'the message sums both segments’ usage',
            meta.usage.input > first.usage.input && meta.usage.output >= first.usage.output,
            `${first.usage.input} → ${meta.usage.input}`
        );
        ok(
            'the resumed segment added its reply',
            rec.messages.at(-1).parts.some((p: any) => p.type === 'text' && /Deleted/.test(p.text))
        );
        const rows = readFileSync(join(HOME, 'projects', pid, 'usage.jsonl'), 'utf8')
            .trim()
            .split('\n')
            .map((l) => JSON.parse(l))
            .filter((u) => u.chatId === chatId);
        ok(
            'usage.jsonl keeps one row per segment, adding up to the message',
            rows.length === 2 && rows[0].input + rows[1].input === meta.usage.input,
            JSON.stringify(rows.map((u) => u.input))
        );
    }

    // 8. A run that fails (also right after an approval answer) stores its error on the message: no empty bubble.
    {
        const c = (await trpc('chats.create', { projectId: pid }, true)).data;
        const r = await chat({
            projectId: pid,
            chatId: c.id,
            message: { id: `u-${c.id}`, role: 'user', parts: [{ type: 'text', text: 'fail' }] },
        });
        ok(
            'a failing run streams its error',
            r.errors.some((e) => /scripted/.test(e)),
            r.text.slice(0, 400)
        );
        let rec = (await trpc('chats.get', { projectId: pid, chatId: c.id })).data;
        const last = rec.messages.at(-1);
        ok(
            'the failure is stored on the turn’s message',
            last.role === 'assistant' && /scripted/.test(last.metadata?.error || ''),
            JSON.stringify(last)
        );

        writeFileSync(join(PROJ, 'f.txt'), 'x\n');
        const c2 = (await trpc('chats.create', { projectId: pid }, true)).data;
        await trpc('chats.setApprovalMode', { projectId: pid, chatId: c2.id, mode: 'ask' }, true);
        await chat({
            projectId: pid,
            chatId: c2.id,
            message: { id: `u-${c2.id}`, role: 'user', parts: [{ type: 'text', text: 'delete f.txt then fail' }] },
        });
        rec = (await trpc('chats.get', { projectId: pid, chatId: c2.id })).data;
        const r2 = await chat({
            projectId: pid,
            chatId: c2.id,
            message: approve(structuredClone(rec.messages.at(-1))),
        });
        ok(
            'a continuation that fails streams its error',
            r2.errors.some((e) => /after the answer/.test(e)),
            r2.text
        );
        rec = (await trpc('chats.get', { projectId: pid, chatId: c2.id })).data;
        ok(
            'and stores it on the message',
            /after the answer/.test(rec.messages.at(-1).metadata?.error || ''),
            JSON.stringify(rec.messages.at(-1).metadata)
        );
        ok('the approved call still ran', !existsSync(join(PROJ, 'f.txt')));
        const status = (await trpc('chats.list', { projectId: pid })).data?.find?.((x: any) => x.id === c2.id);
        ok(
            'the sidebar row says Failed',
            !status || status.status === 'failed' || status.waiting === 'failed',
            JSON.stringify(status)
        );
    }

    // 6. The Claude path: a turn's approval pending at restart (the gate lived in memory), answered after it.
    {
        const c = (await trpc('chats.create', { projectId: pid }, true)).data;
        const file = join(HOME, 'projects', pid, 'chats', `${c.id}.json`);
        const stored: ChatRecord = JSON.parse(readFileSync(file, 'utf8'));
        stored.messages = [
            { id: 'cu', role: 'user', parts: [{ type: 'text', text: 'edit it' }] },
            {
                id: 'ca',
                role: 'assistant',
                metadata: { runner: 'claude' } as any,
                parts: [
                    {
                        type: 'tool-Bash',
                        toolCallId: 'toolu_1',
                        state: 'approval-requested',
                        input: { command: 'npm install' },
                        approval: { id: 'sdk:toolu_1' },
                    },
                ] as any,
            },
        ];
        writeFileSync(file, JSON.stringify(stored));
        const r = await trpc(
            'chats.answerSdk',
            { chatId: c.id, projectId: pid, approvalId: 'sdk:toolu_1', approved: true },
            true
        );
        ok(
            'a Claude answer for a gone turn says it expired',
            /expired/.test(r.error?.message || ''),
            JSON.stringify(r)
        );
        const rec = (await trpc('chats.get', { projectId: pid, chatId: c.id })).data;
        const part = rec.messages[1].parts[0];
        ok('the stored Claude request is settled', part.state === 'output-error' && !part.approval);
    }
} catch (e) {
    failed++;
    console.log('FAIL  threw', (e as Error).stack || e);
} finally {
    await srv!.close();
    rmSync(TMP, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : 'all ok');
process.exit(failed ? 1 : 0);
