# rpf-forge

`@quixomatic/rpf-forge` is Forge, the local agent workspace behind `rpf forge`. React Portal is a ServiceNow
application for building portals with React. The application is a paid product, sold separately; the rpf tools that
work with it are free and MIT-licensed.

Forge is a web app that runs on your machine: a Vite + React 19 client and a Node server (Hono and tRPC). It opens a
React Portal workspace as a project, lets you work on it with an AI agent next to a live preview of the portal, and
pushes the result to the instance through the same workspace engine as the `rpf` CLI. It is an opt-in add-on to
[rpf](https://github.com/Quixomatic/rpf-cli): rpf loads it only for `rpf forge`.

## Requirements

- Node 24 or newer, and [`@quixomatic/rpf`](https://www.npmjs.com/package/@quixomatic/rpf) at the same version.
- A ServiceNow instance with React Portal installed and Forge enabled, and a user with a React Portal Studio role.
- A model connection: a Claude plan through Claude Code, or an API key for Anthropic, OpenAI, Google, z.ai or an
  OpenAI-compatible endpoint.
- Chrome or Edge on the machine, for the agent's browser.

## Install

```sh
npm i -g @quixomatic/rpf @quixomatic/rpf-forge
```

Or run `rpf forge` without the add-on: rpf offers to install it.

## Usage

```sh
rpf forge                  # open Forge in your browser
rpf forge ./hr-portal      # open it on a project folder
rpf forge --no-open        # print the link instead of opening the browser
rpf forge --port 4310      # a fixed port (default: the last one used, else a free one)
rpf forge --new-key        # rotate the local run key (browsers that entered before need the new link)
```

What Forge does:

- **Instances.** The welcome page and Settings › Instances add the instances you work on, in the same profiles as
  `rpf auth`. The first choice, **React Portal sign-in** (recommended), takes only the instance: it signs in in your
  browser through the OAuth client React Portal installs (`react-portal-forge-mcp`, PKCE, redirect
  `http://localhost:8765/callback`), and the profile is named after the instance. When the instance doesn't have that
  client (React Portal not installed there, or too old), Forge says so before opening the browser and moves to
  **Browser OAuth (your client)**; passwords, API keys, certificates and the other OAuth grants are there as before.
- **Projects.** A wizard creates a new draft portal (or a component-only workspace) on the instance, or pulls an
  existing portal, into a local folder. Projects and chats are kept under the rpf home (`~/.rpforge`); Forge writes
  into a project folder only through its file tools and pushes.
- **Chats.** Conversations with an agent working in the project: build mode, or plan mode (investigate read-only,
  then propose a plan). Tool calls that need you ask for approval in the chat. Commands in the composer (`/model`,
  `/plan`, `/clear`, `/compact`, `/push`, `/usage`), `$` mentions for Claude Code skills (the project's, your own, and
  the ones bundled with rpf), attachments, queued messages and parallel sub-agents.
- **Models.** The Claude connection runs your Claude plan through Claude Code (the Claude Agent SDK). Other
  connections use the AI SDK with your API key; keys are kept in rpf's encrypted credential store and never sent to
  the browser. A Usage view shows tokens per run, and cost where a price is known.
- **Preview.** The project's `rpf dev` server, started when the project opens, shows the portal live. "Point at it"
  annotates elements of the running portal for the agent to change.
- **Agent browser.** The agent drives the preview in its own read-only browser (Chrome or Edge, headless by default)
  through rpf's MCP tools, with a live view in the Agent tab. Instance writes from that browser are refused unless you
  turn on browser writes for the chat and approve each one.
- **Voice input.** In the [desktop app](https://github.com/Quixomatic/rpf-desktop), dictate into the composer; speech
  becomes text on your computer. Off until you turn it on in Settings › Voice. `rpf forge` from npm doesn't include it.
- **Plans.** A plan file in `.plans/` is reviewed, checked and approved explicitly, then built phase by phase. An edit
  after approval stops the build until you approve again.
- **References and compare.** Design references (images, captured pages, linked source folders) and comparisons of a
  reference with a route of the preview in layers: source values, computed styles, pixels.
- **Diffs, undo and push.** Every file edit is recorded, and undo reverses one edit with a three-way merge when the
  file has changed since. The push dialog shows a dry run Forge made itself; Push sends exactly that plan's hash, so
  the instance refuses it if anything changed in between. Pushes are never undone by Forge.
- **Terminal.** Your own shells in the project folder, and read-only views of the agent's commands.
- **Updates.** An update button and Settings › About check for updates and install them; Forge restarts on the
  same port.

Forge listens on 127.0.0.1 only. Entering needs the run key in the link Forge prints or opens; the key sets an
HttpOnly, SameSite=Strict cookie, and every API call carries a CSRF token. One Forge runs per rpf home: a second
`rpf forge` hands its project to the running one. The [desktop app](https://github.com/Quixomatic/rpf-desktop) runs
the same server and shares the rpf home and that lock.

## How it fits

| Repository | npm | What |
|---|---|---|
| [rpf-core](https://github.com/Quixomatic/rpf-core) | `@quixomatic/rpf-core` | The shared core, TypeScript source |
| [rpf-dev-host](https://github.com/Quixomatic/rpf-dev-host) | `@quixomatic/rpf-dev-host` | The browser host behind `rpf dev` |
| [rpf-mcp](https://github.com/Quixomatic/rpf-mcp) | bundled in `@quixomatic/rpf` (not on npm) | The Forge MCP server |
| [rpf-cli](https://github.com/Quixomatic/rpf-cli) | `@quixomatic/rpf` | The `rpf` command |
| [rpf-forge](https://github.com/Quixomatic/rpf-forge) (this one) | `@quixomatic/rpf-forge` | `rpf forge`, the local agent workspace (add-on) |
| [rpf-desktop](https://github.com/Quixomatic/rpf-desktop) | not on npm | React Portal Forge, the desktop app |

The CLI bundles rpf-core, rpf-mcp and the rpf-dev-host build, so `@quixomatic/rpf` is the one package most people
install. Forge is an add-on installed next to it: rpf hands the Forge server its core through a versioned host
interface (`rpf.forgeHostApi` in package.json) and refuses an add-on it doesn't speak. The desktop app bundles rpf and
rpf-forge. All public packages are released in lockstep with the same version (1.x).

## Contributing / development

The rpf repositories are developed side by side in one folder, linked by a pnpm workspace:

```yaml
# pnpm-workspace.yaml, in the folder that holds the checkouts
packages:
  - rpf-core
  - rpf-dev-host
  - rpf-mcp
  - rpf-cli
  - rpf-forge
  - rpf-desktop
nodeLinker: hoisted
```

`pnpm install` at the workspace root links them; dependencies between the packages are `workspace:*` (publishing
replaces them with the exact version). The package scripts run with Bun, so install Bun 1.4+ as well. To run Forge
from source, build it here (`pnpm build`) and run `pnpm dev forge` in rpf-cli: it loads this repository's server
sources and the built client.

- **Imports.** This repository's own code is imported through the `#src/*` alias (package.json
  `"imports": { "#src/*": "./src/*" }` plus the matching tsconfig `paths`), never through `../` chains. The client
  also uses `@/` for `src/client` (the shadcn convention). Other packages are imported by name, e.g.
  `@quixomatic/rpf-core/refs/refs.ts`.
- **Style.** Prettier with the shared `.prettierrc.json`: semicolons, single quotes, 4 spaces, 120 columns. JSDoc on
  every function.
- **Changelog.** Every change gets a `CHANGELOG.md` entry.

Scripts:

| Script | What |
|---|---|
| `pnpm build` | Builds `dist/app` (the client, Vite), `dist/server.mjs` (the server; the Claude Agent SDK and the terminal's PTY stay regular dependencies) and `dist/THIRD_PARTY_NOTICES.txt` |
| `pnpm dev:client` | The Vite dev server for the client |
| `pnpm test` | The server and client unit tests, then the build and a smoke test of `dist/` |
| `pnpm typecheck` | `tsc --noEmit` |

## License

MIT © TurboForge LLC (see [LICENSE](./LICENSE)). React Portal itself, the ServiceNow application, is a separate
proprietary product. The bundled libraries keep their own licenses (`dist/THIRD_PARTY_NOTICES.txt`).
