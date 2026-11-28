import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { jsonSchema, tool, type ToolSet } from 'ai';
import { createMCPClient } from '@ai-sdk/mcp';
import { StdioMCPTransport } from '@ai-sdk/mcp/mcp-stdio';
import type { ForgeContext } from '../context.ts';
import { projectDir } from '../paths.ts';

/**
 * rpf's MCP tools for the agent (design §5.1): one `rpf mcp --profile <p>` child per open project (stdio, the CLI's
 * own entry, so the same tools, read-only flags and gates apply), with FORGE_WORKSPACE_ROOTS set to the project and the
 * agent browser attached (FORGE_DEV_ATTACH, the headless browser Forge runs for the project).
 *
 * Forge wraps each tool: the `workspace` argument is removed from the schema and pinned to the project (the model can't
 * point elsewhere); effect classes decide approvals (§5.2); `switch_app` is never offered; screenshots become blobs.
 */

/** Effect classes (§5.2) as they apply to MCP tools. */
export type McpEffect = 'read' | 'workspace-write' | 'remote-write' | 'push' | 'never';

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
    // workspace_pull / resolve / rename rewrite local files from the instance or change the manifest.
    if (name.startsWith('workspace_')) return readOnly ? 'read' : 'workspace-write';
    return readOnly ? 'read' : 'remote-write';
}

/** The per-chat switches that widen what the agent may do (the Safety chip, design §3.4). */
export interface Safety {
    remoteWrites: boolean;
    browserWrites: boolean;
}

interface Entry {
    client: Awaited<ReturnType<typeof createMCPClient>>;
    defs: { name: string; description?: string; inputSchema: any; annotations?: { readOnlyHint?: boolean } }[];
}

/** Writes a screenshot (base64) as a content-addressed blob of the project; returns its id (sha256 + extension). */
export function saveBlob(home: string, projectId: string, base64: string, mime: string): string {
    const buf = Buffer.from(base64, 'base64');
    const id = createHash('sha256').update(buf).digest('hex') + (mime.includes('jpeg') ? '.jpg' : '.png');
    const dir = join(projectDir(home, projectId), 'blobs');
    mkdirSync(dir, { recursive: true });
    const f = join(dir, id);
    if (!existsSync(f)) writeFileSync(f, buf);
    return id;
}

/** Reads a blob (null when missing or the id is malformed). */
export function readBlob(home: string, projectId: string, id: string): Buffer | null {
    if (!/^[0-9a-f]{64}\.(png|jpg)$/.test(id)) return null;
    const f = join(projectDir(home, projectId), 'blobs', id);
    return existsSync(f) ? readFileSync(f) : null;
}

/** The longest text result handed to the model (F5 replaces this with stored full output + head/tail digest). */
const MAX_TEXT = 24_000;

export class McpManager {
    private entries = new Map<string, Promise<Entry>>();
    constructor(private readonly ctx: ForgeContext) {}

    /** Starts (once) the project's MCP child and lists its tools. */
    private entry(projectId: string): Promise<Entry> {
        let e = this.entries.get(projectId);
        if (!e) {
            e = this.start(projectId);
            this.entries.set(projectId, e);
            // A failed start is retried on the next run instead of being cached.
            e.catch(() => this.entries.delete(projectId));
        }
        return e;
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
            ...(browser ? { FORGE_DEV_ATTACH: browser } : {}),
        });
        const transport = new StdioMCPTransport({
            command: cmd.command,
            args: [...cmd.args, ...(profile ? ['--profile', profile] : [])],
            env,
            cwd: project.path,
            stderr: 'pipe',
        });
        const client = await createMCPClient({ transport });
        const listed = await client.listTools();
        return { client, defs: listed.tools as Entry['defs'] };
    }

    /**
     * The project's MCP tools as AI SDK tools for one run.
     * @param projectId the project
     * @param safety the chat's switches (remote write tools appear only with remoteWrites)
     * @returns the tools, or an error text explaining why none are available (no profile, start failure)
     */
    async tools(projectId: string, safety: Safety, chatId = ''): Promise<{ tools: ToolSet; error?: string }> {
        const project = this.ctx.store.project(projectId);
        if (!project) return { tools: {}, error: 'Unknown project' };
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
            const schema = structuredClone(d.inputSchema || { type: 'object', properties: {} });
            const pinned = !!schema.properties?.workspace;
            if (pinned) {
                delete schema.properties.workspace;
                if (Array.isArray(schema.required))
                    schema.required = schema.required.filter((r: string) => r !== 'workspace');
            }
            out[d.name] = tool({
                description: d.description || d.name,
                inputSchema: jsonSchema(schema),
                // Instance and workspace writes always wait for a click (§5.2: never automatic, never "always allow").
                // A real push is refused below: pushes go through the push dialog (F4), never the model.
                needsApproval: effect === 'remote-write' || effect === 'workspace-write',
                execute: async (input: any) => {
                    const args = { ...(input || {}) };
                    // The chat driving the browser decides about its writes (Browser writes, write-gate.ts).
                    if (d.name.startsWith('dev_') && chatId) this.ctx.writes.browserChat.set(projectId, chatId);
                    if (pinned) args.workspace = project.path;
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
                    const r: any = await e.client.callTool({ name: d.name, arguments: args });
                    return this.convert(projectId, r);
                },
                toModelOutput: ({ output }: { output: any }) => this.forModel(projectId, output),
            });
        }
        return { tools: out };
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

    /** What the model sees: the result text (trimmed) plus the screenshots as images. */
    private forModel(projectId: string, output: any) {
        const body = output?.result !== undefined ? JSON.stringify(output.result) : output?.text || output?.error || '';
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
                    mediaType: id.endsWith('.jpg') ? 'image/jpeg' : 'image/png',
                    data: { type: 'data', data: b.toString('base64') },
                });
        }
        return { type: 'content' as const, value: parts };
    }

    /** Stops the project's MCP child (profile switch, project closed, Forge exiting). */
    async stop(projectId: string): Promise<void> {
        const e = this.entries.get(projectId);
        this.entries.delete(projectId);
        if (e) await e.then((x) => x.client.close()).catch(() => {});
    }

    async closeAll(): Promise<void> {
        await Promise.all([...this.entries.keys()].map((id) => this.stop(id)));
    }
}
