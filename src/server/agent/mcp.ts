import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { jsonSchema, tool, type ToolSet } from 'ai';
import { createMCPClient } from '@ai-sdk/mcp';
import { StdioMCPTransport } from '@ai-sdk/mcp/mcp-stdio';
import type { ForgeContext } from '#src/server/context.ts';
import { projectDir } from '#src/server/paths.ts';
import type { ModelSelection } from '#src/server/settings.ts';
import { describeReferenceImage } from '#src/server/describe.ts';
import { attachmentsDir } from '#src/server/attachments.ts';
import { childMcpRefusal } from '#src/server/claude/gate.ts';
import { killTree } from '#src/server/shutdown.ts';

/**
 * rpf's MCP tools for the agent (design §5.1): one `rpf mcp --profile <p>` child per open project (stdio, the CLI's
 * own entry, so the same tools, read-only flags and gates apply), with FORGE_WORKSPACE_ROOTS set to the project and the
 * agent browser attached (FORGE_DEV_ATTACH, the headless browser Forge runs for the project).
 *
 * Forge wraps each tool: the `workspace` argument is removed from the schema and pinned to the project (the model can't
 * point elsewhere); effect classes decide approvals (§5.2); `switch_app` is never offered; screenshots become blobs.
 */

/** Effect classes (§5.2) as they apply to MCP tools. */
export type McpEffect = 'read' | 'local-write' | 'workspace-write' | 'remote-write' | 'push' | 'capture' | 'never';

/**
 * rpf tools that only create new local files in the project (never overwrite, never reach the instance), like Forge's
 * own write_file: allowed without a click, and their files go into the edit ledger.
 */
export const LOCAL_CREATE_TOOLS = new Set(['scaffold_component']);

/**
 * The reference tools that write (references/ only, .plans/forge-portal-builder.md §7): allowed in plan mode too,
 * since studying references is part of planning. ref_capture of an external URL still asks each time.
 */
export const REF_WRITE_TOOLS = new Set(['ref_add', 'ref_capture']);

/**
 * Whether a call needs the user's click before it runs: instance and workspace writes always; ref_capture when it
 * opens an external URL (egress beyond Forge's list, §7.4: an approval row each time, never "always allow"), not for
 * a page of the instance.
 * @param effect the tool's effect class
 * @param input the call's input
 */
export function mcpNeedsApproval(effect: McpEffect, input: any): boolean {
    if (effect === 'capture') return !input?.instance;
    return effect === 'remote-write' || effect === 'workspace-write';
}

/**
 * The effect class of an MCP tool.
 * @param name the tool name
 * @param readOnly the tool's `readOnlyHint` annotation
 */
export function classifyMcpTool(name: string, readOnly: boolean): McpEffect {
    if (name === 'switch_app') return 'never';
    if (name === 'workspace_push') return 'push';
    // The agent browser is read-only (rpf refuses its instance writes), so driving it is a read.
    if (name.startsWith('dev_')) return 'read';
    // A capture opens a page in the capture browser; keeping files as a reference only writes references/.
    if (name === 'ref_capture') return 'capture';
    if (name === 'ref_add') return 'local-write';
    // plan_check only ticks a parity item and writes its `> check:` line in the plan file (§9.4): a local write.
    if (name === 'plan_check') return 'local-write';
    if (LOCAL_CREATE_TOOLS.has(name)) return 'local-write';
    // workspace_check only reports (Prettier and lint findings, compiles, the push dry run): never an approval, even
    // when an older rpf still annotates it as a local write.
    if (name === 'workspace_check') return 'read';
    // workspace_pull / resolve / rename rewrite local files from the instance or change the manifest.
    if (name.startsWith('workspace_')) return readOnly ? 'read' : 'workspace-write';
    return readOnly ? 'read' : 'remote-write';
}

/** The per-chat switches that widen what the agent may do (the Safety chip, design §3.4). */
export interface Safety {
    remoteWrites: boolean;
    browserWrites: boolean;
}

/** One rpf tool as the Claude path's gate sees it. */
export interface McpToolInfo {
    name: string;
    readOnly: boolean;
    effect: McpEffect;
    /** The tool takes a `workspace` argument (Forge pins it to the project; other tools reject the extra field). */
    pinned: boolean;
}

/**
 * The environment entries rpf's MCP child needs from Forge's own: its home, key source and an env-mode instance
 * (`RPFORGE_*`, `RP_*`). Claude Code starts its MCP children from its cleaned environment, which drops them.
 */
export function rpfEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(source)) if (typeof v === 'string' && /^(RPFORGE_|RP_)/.test(k)) out[k] = v;
    return out;
}

interface Entry {
    client: Awaited<ReturnType<typeof createMCPClient>>;
    /** The `rpf mcp` child's pid (for killing it with its children). */
    pid?: number;
    /** Whether it was started with the agent browser to attach to; without it, its dev_* tools open one of their own. */
    attached: boolean;
    /** When it was started (ms since the epoch). */
    startedAt: number;
    defs: { name: string; description?: string; inputSchema: any; annotations?: { readOnlyHint?: boolean } }[];
}

/** The blob extension for an image type (PNG unless JPEG or WebP). */
function blobExt(mime: string): string {
    return mime.includes('jpeg') ? '.jpg' : mime.includes('webp') ? '.webp' : '.png';
}

/**
 * The image type of a blob id, by its extension.
 * @param id the blob id (sha256 + extension)
 */
export function blobMediaType(id: string): string {
    return id.endsWith('.jpg') ? 'image/jpeg' : id.endsWith('.webp') ? 'image/webp' : 'image/png';
}

/** Writes a screenshot (base64) as a content-addressed blob of the project; returns its id (sha256 + extension). */
export function saveBlob(home: string, projectId: string, base64: string, mime: string): string {
    const buf = Buffer.from(base64, 'base64');
    const id = createHash('sha256').update(buf).digest('hex') + blobExt(mime);
    const dir = join(projectDir(home, projectId), 'blobs');
    mkdirSync(dir, { recursive: true });
    const f = join(dir, id);
    if (!existsSync(f)) writeFileSync(f, buf);
    return id;
}

/** Reads a blob (null when missing or the id is malformed). */
export function readBlob(home: string, projectId: string, id: string): Buffer | null {
    if (!/^[0-9a-f]{64}\.(png|jpg|webp)$/.test(id)) return null;
    const f = join(projectDir(home, projectId), 'blobs', id);
    return existsSync(f) ? readFileSync(f) : null;
}

/**
 * The agent browser's results for the model, without the parts that repeat on every call and rarely matter: the AMB
 * channel table (a count and any channel that isn't subscribed) and successful server calls (a count; failures stay
 * whole). The UI's copy of the result keeps everything. rpf's dev_open / dev_act already return this shape unless
 * verbose; an already summarized report passes through unchanged.
 */
export function digestDev(result: any): any {
    if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
    const out: any = { ...result };
    if (out.amb && typeof out.amb === 'object' && Array.isArray(out.amb.channels)) {
        const channels: any[] = out.amb.channels;
        const odd = channels.filter((c) => c?.status !== 'subscribed');
        out.amb = {
            connection: out.amb.state?.connection,
            channels: channels.length,
            ...(odd.length ? { notSubscribed: odd.map((c) => ({ channel: c.channel, status: c.status })) } : {}),
        };
    }
    if (Array.isArray(out.serverLog)) {
        const failed = out.serverLog.filter((e: any) => !(Number(e?.status) >= 200 && Number(e?.status) < 400));
        const kinds: Record<string, number> = {};
        for (const e of out.serverLog) kinds[e?.kind || 'call'] = (kinds[e?.kind || 'call'] || 0) + 1;
        out.serverLog = {
            calls: out.serverLog.length,
            ok: out.serverLog.length - failed.length,
            kinds,
            ...(failed.length ? { failed } : {}),
        };
    }
    return out;
}

/**
 * Hands the files a local-create tool reported (`files`: paths relative to the project) to the edit ledger as
 * creations, so undo and the diff views cover them like write_file's.
 * @param root the project folder
 * @param r the MCP result
 * @param onCreate records one created file
 */
export function recordCreated(root: string, r: any, onCreate: (rel: string, text: string) => void): void {
    let json: any;
    try {
        json = JSON.parse(String(r?.content?.[0]?.text || ''));
    } catch {
        return;
    }
    for (const rel of Array.isArray(json?.files) ? json.files : []) {
        if (typeof rel !== 'string') continue;
        const abs = join(root, ...rel.split('/'));
        // Only files inside the project (the tool's paths are relative; anything else is ignored).
        const back = relative(root, abs);
        if (!back || back.startsWith('..') || isAbsolute(back) || !existsSync(abs)) continue;
        onCreate(rel, readFileSync(abs, 'utf8'));
    }
}

/** How long an MCP child that started without the agent browser runs before the browser is tried again. */
const REATTACH_MS = 2 * 60_000;

/** The longest text result handed to the model (F5 replaces this with stored full output + head/tail digest). */
const MAX_TEXT = 24_000;

export class McpManager {
    private entries = new Map<string, Promise<Entry>>();
    /** Each project's `rpf mcp` child pid, known as soon as it is spawned (before its tools are listed). */
    private pids = new Map<string, number>();
    constructor(private readonly ctx: ForgeContext) {}

    /** Starts (once) the project's MCP child and lists its tools. */
    private entry(projectId: string): Promise<Entry> {
        let e = this.entries.get(projectId);
        if (!e) {
            e = this.start(projectId);
            this.entries.set(projectId, e);
            // A failed start is retried on the next run instead of being cached.
            e.catch(() => {
                this.entries.delete(projectId);
                this.pids.delete(projectId);
            });
        }
        return e;
    }

    /**
     * Ends an MCP child that runs without the agent browser (its launch failed), so that the next start tries the
     * browser again: otherwise one slow launch leaves the Agent tab empty until Forge restarts. Only between runs, as
     * the child's own browser and its pages go with it.
     * @param projectId the project
     * @param chatId the chat whose run is about to start
     */
    private async reattach(projectId: string, chatId: string): Promise<void> {
        const entry = this.entries.get(projectId);
        const e = await entry?.catch(() => null);
        if (!e || e.attached || Date.now() - e.startedAt < REATTACH_MS || !this.ctx.browsers.available()) return;
        const others = [...this.ctx.runs.keys()].some((id) => id !== chatId && this.ctx.store.chat(projectId, id));
        // Another run may have replaced it meanwhile.
        if (others || this.entries.get(projectId) !== entry) return;
        // Its own browser holds the profile the new one needs. The child closes it when it is asked to end, which
        // Windows can't do: there the whole tree goes.
        await this.stop(projectId, process.platform === 'win32');
    }

    private async start(projectId: string): Promise<Entry> {
        const project = this.ctx.store.project(projectId);
        if (!project) throw new Error('Unknown project');
        const cmd = this.ctx.core.mcpCommand();
        const profile = this.ctx.core.profileFor ? this.ctx.core.profileFor(project.path) : '';
        // Without a profile `rpf mcp` can't start: say so instead of launching a browser for nothing.
        if (!profile && !process.env.RP_INSTANCE)
            throw new Error('no rpf profile matches this workspace’s instance (add one in Settings › Instances)');
        const browser = await this.ctx.browsers.endpoint(projectId).catch(() => '');
        const env: Record<string, string> = {};
        for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v;
        Object.assign(env, {
            FORGE_WORKSPACE_ROOTS: project.path,
            FORGE_DEV_HEADLESS: '1',
            // ref_add may copy chat attachments from this project's store (and only from there and the workspace).
            FORGE_ATTACHMENTS_DIR: attachmentsDir(this.ctx.core.home, projectId),
            ...(browser ? { FORGE_DEV_ATTACH: browser } : {}),
        });
        const transport = new StdioMCPTransport({
            command: cmd.command,
            args: [...cmd.args, ...(profile ? ['--profile', profile] : [])],
            env,
            cwd: project.path,
            stderr: 'pipe',
        });
        // The transport keeps its child private: its pid, read as soon as start() spawns it (before the handshake,
        // which may hang), lets an update end the child and its own children.
        let pid: number | undefined;
        const start = transport.start.bind(transport);
        transport.start = () => {
            const started = start();
            const child = (transport as unknown as { process?: ChildProcess }).process;
            pid = child?.pid;
            if (pid) {
                const own = pid;
                this.pids.set(projectId, own);
                // A pid is forgotten once its process exits: never kill a recycled pid later.
                child!.once('exit', () => {
                    if (this.pids.get(projectId) === own) this.pids.delete(projectId);
                });
            }
            return started;
        };
        const client = await createMCPClient({ transport });
        const listed = await client.listTools();
        return { client, pid, attached: !!browser, startedAt: Date.now(), defs: listed.tools as Entry['defs'] };
    }

    /**
     * The MCP tools exactly as the server lists them (name, description, input schema), for the Claude path's tool
     * fingerprint (claude/tool-fingerprint.ts): Claude Code starts its own child from the same command, so it lists the
     * same definitions.
     * @param projectId the project
     * @returns null when the MCP server can't start
     */
    async listing(projectId: string): Promise<{ name: string; description?: string; inputSchema?: unknown }[] | null> {
        try {
            return (await this.entry(projectId)).defs.map((d) => ({
                name: d.name,
                description: d.description,
                inputSchema: d.inputSchema,
            }));
        } catch {
            return null;
        }
    }

    /**
     * The rpf tools as Forge classifies them, for the Claude subscription path (Claude Code runs its own `rpf mcp`
     * child; this list comes from Forge's, which is the same CLI entry and so lists the same tools): each tool's
     * effect class and whether it takes the `workspace` argument Forge pins.
     * @returns null when rpf's MCP server can't start (no profile)
     */
    async definitions(projectId: string): Promise<McpToolInfo[] | null> {
        let e: Entry;
        try {
            e = await this.entry(projectId);
        } catch {
            return null;
        }
        return e.defs.map((d) => ({
            name: d.name,
            readOnly: d.annotations?.readOnlyHint !== false,
            effect: classifyMcpTool(d.name, d.annotations?.readOnlyHint !== false),
            pinned: !!d.inputSchema?.properties?.workspace,
        }));
    }

    /**
     * The project's MCP tools as AI SDK tools for one run.
     * @param projectId the project
     * @param safety the chat's switches (remote write tools appear only with remoteWrites)
     * @param readOnly plan mode: only the read tools
     * @param model.imageFormat how the model's screenshots are encoded (pinned on every image tool: webp where the
     *   provider reads it, png otherwise; see imageFormatFor)
     * @param model.child a sub-agent's run (.plans/forge-portal-builder.md §8.3): dev_* calls drive its own page
     *   (`page` pinned, like `workspace`), a research sub-agent gets the read tools only, pushes and workspace writes
     *   stay with the parent, and scaffold_component only creates inside its owned paths
     * @returns the tools, or an error text explaining why none are available (no profile, start failure)
     */
    async tools(
        projectId: string,
        safety: Safety,
        chatId = '',
        onCreate?: (rel: string, text: string) => void,
        readOnly = false,
        model: {
            vision?: boolean;
            imageFormat?: 'webp' | 'png';
            chatModel?: ModelSelection;
            child?: { pageKey: string; role: 'research' | 'build'; owns?: string[] };
        } = {}
    ): Promise<{ tools: ToolSet; error?: string }> {
        const child = model.child;
        const project = this.ctx.store.project(projectId);
        if (!project) return { tools: {}, error: 'Unknown project' };
        // A sub-agent starts in the middle of its parent's run.
        if (!child) await this.reattach(projectId, chatId);
        let e: Entry;
        try {
            e = await this.entry(projectId);
        } catch (err) {
            return { tools: {}, error: String((err as Error)?.message || err).slice(0, 300) };
        }
        const out: ToolSet = {};
        for (const d of e.defs) {
            const effect = classifyMcpTool(d.name, d.annotations?.readOnlyHint !== false);
            if (effect === 'never') continue;
            if (effect === 'remote-write' && !safety.remoteWrites) continue;
            if (readOnly && effect !== 'read' && !REF_WRITE_TOOLS.has(d.name)) continue;
            // A sub-agent never sees the tools it may not use (the parent's pushes and workspace writes; a
            // researcher's writes).
            if (child && childMcpRefusal(d.name, effect, { id: 'x/probe' }, { role: child.role, owns: ['**'] }))
                continue;
            const schema = structuredClone(d.inputSchema || { type: 'object', properties: {} });
            const pinned = !!schema.properties?.workspace;
            if (pinned) {
                delete schema.properties.workspace;
                if (Array.isArray(schema.required))
                    schema.required = schema.required.filter((r: string) => r !== 'workspace');
            }
            // A sub-agent's dev_* tools (and ref_compare) drive its own page: the key is pinned, not the model's to choose.
            const pagePinned =
                !!child && (d.name.startsWith('dev_') || d.name === 'ref_compare') && !!schema.properties?.page;
            if (pagePinned) delete schema.properties.page;
            // The image encoding follows the provider, not the model's choice (z.ai and OpenAI-compatible get PNG).
            const formatPinned = !!schema.properties?.imageFormat;
            if (formatPinned) delete schema.properties.imageFormat;
            out[d.name] = tool({
                description: d.description || d.name,
                inputSchema: jsonSchema(schema),
                // Instance and workspace writes always wait for a click (§5.2: never automatic, never "always allow").
                // A real push is refused below: pushes go through the push dialog (F4), never the model.
                needsApproval: (input: any) => mcpNeedsApproval(effect, input),
                execute: async (input: any) => {
                    const args = { ...(input || {}) };
                    // The chat driving the browser decides about its writes (Browser writes, write-gate.ts).
                    if (d.name.startsWith('dev_') && chatId) this.ctx.writes.browserChat.set(projectId, chatId);
                    if (pinned) args.workspace = project.path;
                    if (pagePinned) args.page = child!.pageKey;
                    if (formatPinned) args.imageFormat = model.imageFormat || 'png';
                    // A builder creates components only inside the folders it owns.
                    if (child) {
                        const why = childMcpRefusal(d.name, effect, args, child);
                        if (why) return { refused: true, message: why };
                    }
                    if (effect === 'push') {
                        // A planHash means a real push: that only happens from the push dialog, after the user's review.
                        if (args.planHash)
                            return {
                                refused: true,
                                message:
                                    'Pushes run from the push dialog: plan one with dryRun: true, then ask the user to review and push it.',
                            };
                        args.dryRun = true;
                    }
                    // The agent opens a page: the chat's floating preview comes up.
                    if (d.name === 'dev_open' && chatId)
                        this.ctx.bus.emit({ type: 'agent', projectId, running: true, openedBy: chatId });
                    const r: any = await e.client.callTool({ name: d.name, arguments: args });
                    if (effect === 'local-write' && onCreate && !r?.isError) recordCreated(project.path, r, onCreate);
                    // The agent browser may have moved: the Preview's "Open <route>" chip follows it.
                    if (d.name.startsWith('dev_')) this.ctx.bus.emit({ type: 'agent', projectId, running: true });
                    if (REF_WRITE_TOOLS.has(d.name) && !r?.isError) this.ctx.bus.emit({ type: 'refs', projectId });
                    // A comparison is saved under .forge/compare (the Compare tab lists them); a parity result edits
                    // the plan file (the Build plan tab and the plan card re-read it).
                    if (d.name === 'ref_compare' && !r?.isError) this.ctx.bus.emit({ type: 'refs', projectId });
                    if (d.name === 'plan_check' && !r?.isError) this.ctx.bus.emit({ type: 'files', projectId });
                    // A model without vision gets ref_view's description instead of the image: made once by the
                    // vision helper and cached in ref.json (§10).
                    if (d.name === 'ref_view' && model.vision === false && !r?.isError)
                        return this.describeView(project, r, model.chatModel);
                    const converted: any = this.convert(projectId, r);
                    // A model without vision compares by numbers (§10): the composite stays out of its context; the
                    // UI still shows it from the compare id.
                    if (d.name === 'ref_compare' && model.vision === false && converted.screenshots) {
                        delete converted.screenshots;
                        converted.note =
                            "This model can't see images: comparison uses measurements (the source and style tables, the pixel numbers).";
                    }
                    return converted;
                },
                toModelOutput: ({ output }: { output: any }) => this.forModel(projectId, output, d.name),
            });
        }
        return { tools: out };
    }

    /**
     * ref_view for a model without vision: the image is left out, and its description is made with the vision helper
     * when the reference has none yet (then cached). A failed description says why instead.
     */
    private async describeView(project: { id: string; path: string }, r: any, chatModel?: ModelSelection) {
        const text = (r?.content || []).find((c: any) => c.type === 'text')?.text || '{}';
        let json: any = {};
        try {
            json = JSON.parse(text);
        } catch {
            json = {};
        }
        if (!json.description && json.id) {
            try {
                json.description = await describeReferenceImage(this.ctx, project, json.id, json.file, chatModel);
            } catch (e) {
                json.descriptionError = String((e as Error)?.message || e).slice(0, 300);
            }
        }
        json.note = "This model can't view images: this is the reference image's description.";
        return { result: json };
    }

    /** MCP result → our tool output: parsed JSON (or text), screenshots as blob ids, the error flag. */
    private convert(projectId: string, r: any) {
        const texts: string[] = [];
        const images: string[] = [];
        for (const c of r?.content || []) {
            if (c.type === 'text') texts.push(c.text);
            else if (c.type === 'image' && c.data)
                images.push(saveBlob(this.ctx.core.home, projectId, c.data, c.mimeType || 'image/png'));
        }
        const text = texts.join('\n');
        let json: unknown;
        try {
            json = text ? JSON.parse(text) : undefined;
        } catch {
            json = undefined;
        }
        return {
            ...(r?.isError ? { error: text.slice(0, 2000) || 'The tool failed' } : {}),
            ...(json !== undefined ? { result: json } : text ? { text: text.slice(0, MAX_TEXT * 4) } : {}),
            ...(images.length ? { screenshots: images } : {}),
        };
    }

    /** What the model sees: the result text (trimmed, dev tools digested) plus the screenshots as images. */
    private forModel(projectId: string, output: any, name = '') {
        const result = name.startsWith('dev_') ? digestDev(output?.result) : output?.result;
        const body = result !== undefined ? JSON.stringify(result) : output?.text || output?.error || '';
        const trimmed =
            body.length > MAX_TEXT
                ? body.slice(0, MAX_TEXT) + `\n… (${body.length - MAX_TEXT} more characters trimmed)`
                : body;
        const parts: any[] = [{ type: 'text', text: (output?.error ? 'Error: ' : '') + (trimmed || '(no output)') }];
        for (const id of output?.screenshots || []) {
            const b = readBlob(this.ctx.core.home, projectId, id);
            if (b)
                parts.push({
                    type: 'file',
                    mediaType: blobMediaType(id),
                    data: { type: 'data', data: b.toString('base64') },
                });
        }
        return { type: 'content' as const, value: parts };
    }

    /** Stops the project's MCP child (profile switch, project closed, Forge exiting). */
    /**
     * Stops the project's MCP child (profile switch, project closed, Forge exiting).
     * @param projectId the project
     * @param tree also kill what the child started (an update: its esbuild service runs from the install folder, and
     *   closing the client ends only the child itself)
     */
    async stop(projectId: string, tree = false): Promise<void> {
        const e = this.entries.get(projectId);
        const pid = this.pids.get(projectId);
        this.entries.delete(projectId);
        this.pids.delete(projectId);
        // Before the close: once the child is gone its children can't be found by its pid any more.
        if (tree) killTree(pid);
        if (e) await e.then((x) => x.client.close()).catch(() => {});
    }

    /**
     * Stops every project's MCP child.
     * @param tree also kill their children (see stop)
     */
    async closeAll(tree = false): Promise<void> {
        await Promise.all([...this.entries.keys()].map((id) => this.stop(id, tree)));
    }

    /**
     * Kills every MCP child with its children at once, without waiting (one still starting included): the update's
     * fallback when closeAll() didn't finish in time.
     */
    killAll(): void {
        for (const pid of this.pids.values()) killTree(pid);
        this.pids.clear();
        this.entries.clear();
    }
}
