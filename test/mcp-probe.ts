/**
 * F0 probe: the AI SDK's MCP client (stdio) against `rpf mcp` from source, in a temporary RPFORGE_HOME with no
 * profile. Lists the tools Forge would wrap and calls one local read tool. No instance is contacted.
 *
 *   bun run test/mcp-probe.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMCPClient } from '@ai-sdk/mcp';
import { StdioMCPTransport } from '@ai-sdk/mcp/mcp-stdio';

const home = mkdtempSync(join(tmpdir(), 'forge-mcp-'));
const cli = join(dirname(fileURLToPath(import.meta.resolve('@quixomatic/rpf/package.json'))), 'src', 'cli.ts');
const transport = new StdioMCPTransport({
    command: process.execPath,
    args: ['run', cli, 'mcp'],
    // A fake env-mode instance: tools/list needs no network; nothing below calls the instance.
    env: {
        ...process.env,
        RPFORGE_HOME: home,
        RPFORGE_KEY_SOURCE: 'env',
        RP_INSTANCE: 'https://forge-probe.invalid',
        RP_AUTH: 'basic',
        RP_USER: 'probe',
        RP_PASSWORD: 'probe',
    } as Record<string, string>,
    stderr: 'pipe',
});
const t0 = Date.now();
const client = await createMCPClient({ transport });
try {
    const tools = await client.tools();
    const names = Object.keys(tools).sort();
    console.log(`connected in ${Date.now() - t0} ms; ${names.length} tools`);
    console.log(names.join(', '));
    const dev = names.filter((n) => n.startsWith('dev_'));
    const ws = names.filter((n) => n.startsWith('workspace_'));
    console.log(
        `dev_* tools: ${dev.length}; workspace_* tools: ${ws.length}; switch_app offered: ${names.includes('switch_app')}`
    );
    if (tools.search_docs && process.env.PROBE_CALL) {
        const r: any = await (tools.search_docs as any).execute(
            { query: 'useServer' },
            { toolCallId: 'p1', messages: [] }
        );
        console.log('search_docs →', JSON.stringify(r).slice(0, 200));
    }
} finally {
    await client.close();
    rmSync(home, { recursive: true, force: true });
}
