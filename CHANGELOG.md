# Changelog

All notable changes to @quixomatic/rpf-forge. The public rpf packages are released in lockstep:
every release round gives all of them the same version.

## 1.0.16 (2026-12-29)

- **Security: approvals no longer remember command prefixes.** "Always allow this session" used to remember the start
  of a command line, which could cover more than the command that was approved, and in Claude subscription chats it
  only took effect when the chat reopened. Both are fixed: an approval now grants a rule, and it applies to the next
  call at once.
- **Approval modes per chat: Ask, Workspace (the default) and Full access**, in a chip next to Build / Plan and
  Safety. Workspace runs work inside the project without asking (reads, file changes, local git, workspace changes,
  deleting a file Undo can restore, the project's checks); the project's other scripts and build tools, folder deletes,
  reading outside the project, other programs, requests to this machine and dev-instance writes ask once per chat. Full access runs those
  too; looking at other programs on this machine still asks once per chat. The chip lists what is "Allowed in this
  chat", each with a remove button and Clear all. Forks keep the mode and grants; sub-agents follow their parent.
- **"Allow for this chat" grants a rule, not text**: file changes inside this project, the project's build tools, one
  named program on project files, a given rpf tool on the dev instance. Commands are read with PowerShell's own
  parser on Windows (a POSIX reader elsewhere) and judged command by command, so a line runs without asking only when
  every command in it may, and the card says which command needs the answer.
- **Always a card, in every mode** (Approve and Decline only): instance writes on a production instance (by the
  instance's own verdict; unknown counts as production), the instance and credentials through the shell, requests
  beyond the instance and this machine, installs, writes or deletes outside the project, stopping programs, captures
  of other sites, and anything the gate can't read. `rpf push` stays with the push dialog, and a browser's debugging
  port is refused (use the dev_* tools). rpf tools' reads and dry runs run.
- **Decline with your words.** A message sent while a Claude approval waits declines it and goes to Claude as the
  decline's feedback ("The user declined this tool call and said: …"), so Claude reads a redirect instead of a bare
  no; the declined row keeps the words. The composer says "Send feedback to decline this request". An approval that
  arrives while you're typing waits until typing pauses, so finishing a sentence can't decline a request you never saw.
- **Honest Claude API errors.** A failed Claude call shows its HTTP status, its error code and what the code means,
  in place of Claude Code's guess at a cause (a 403 `oauth_org_not_allowed` no longer reads "your plan has ended or a
  payment is past due").
- **Images the agent looks at show in the chat.** Images in Claude tool results (dev screenshots, reference views,
  image files it reads) are saved and shown on their rows, up to 8 per row, as in API-key chats.
- rpf's MCP server reaches Claude Code over stdin when its version allows (`mcpServersDelivery`), so its environment
  is no longer on Claude Code's command line; an older Claude Code keeps the command line.
- **A Claude chat whose rpf tools changed starts a fresh session.** Claude Code keeps the tool definitions a session
  loaded, so after an rpf update a resumed chat still read the old ones (new options looked missing). Forge now
  records which tool definitions each Claude session was given; when they differ at the next message, it starts a new
  session that carries the conversation over and tells the agent which tools changed, with one row in the chat
  ("Tools changed since this chat started: session restarted"). Unchanged tools keep resuming as before.
- **Finished plans send nothing; later builds send one phase.** Approve or Build on a plan whose phases are all
  ticked marks it completed and says "Every phase is done" instead of sending "phase 1" again. Auto-continue and
  Build phase N send the plan path and that phase's section, not the whole plan each time.
- **Project scripts ask once per chat in Workspace mode; checks run.** npm scripts, `node`, `npx` and the project's
  build tools ask once per chat (Allow for this chat covers the rest of it). Lint, test and typecheck run in every
  mode, as scripts (`npm run lint`) or directly (`tsc --noEmit`, `eslint` without fixes). A script that reaches
  beyond the project (publishing, deploying, installing) asks every time, whatever its name.
- **The shell rules place paths by the line's shell, not the computer's.** A PowerShell path reads `\` and `/` as
  separators on every OS, and a Windows drive path never counts as inside the project on Linux or macOS. Protected
  files and folders (`.git`, `.forge`, `forge.workspace.json`) and credential files are matched however Windows lets
  them be spelled (case, trailing dots and spaces, streams), short names ask, and a path that can't be placed for sure
  asks instead of running. The file tools match protected names the same way.
- **A revised plan shows what changed.** When an approved plan is edited beyond ticks and notes, its card reads
  "Revised, waiting for approval" and names the revision ("new phase 3; changed phase 2"), with the added and removed
  lines against the approved copy (Hide changes folds them) and Approve again. A finished plan that is written again
  gets the same card.
- **The terminal drawer no longer stays on its spinner.** With a file tab open on a file inside a folder, the file tree
  kept re-rendering the page, so the drawer's terminal never finished loading after a reload. The tree now renders
  only when its folders change, which also stops the busy page.

## 1.0.15 (2026-12-15)

- **Forge's page has a Content-Security-Policy**, in the desktop app and in a browser: only Forge's own scripts run and
  it talks only to its own server. An image of another site in a chat answer is now a link to it.
- **Git runs nothing a project's own settings name** (rpf-core): the branch and changes in the bar, the diffs, the
  background check, the git pull and the commit after a push. Your own git settings, signing and credentials apply, and
  your repository's hooks run on the commits you make. The background check never opens a sign-in window; a pull you
  start still can.
- A workspace whose Prettier configuration is a script is formatted in React Portal's style, and the push dialog says so.
- **Security: "Always allow this session" on a command is narrower and applies at once.** A remembered command now
  covers only that one plain command, never a line that chains, pipes or redirects, and commands that start with a
  variable, a script keyword or a delete are never remembered. In Claude subscription chats the choice now applies to
  the next command right away, not only after the chat reopened.

## 1.0.14 (2026-12-15)

- **Opening a project runs nothing from its `portal.mjs`**: the preview, the behind check and the route picker read the
  file as data (rpf-core). A file with code in it shows its line and column in the Preview.
- The Preview no longer stays on "Starting the dev server…" when a start fails while the page is still loading.
- Annotations sent from the Preview are saved as the user's own (rpf-core keeps them apart from what the preview page
  saves by itself).

## 1.0.13 (2026-12-12)

- **New project wizard: global applications and plain Global.** Applications are picked by id and shown with their
  label and kind badge, so two global applications (both scope `global`) are told apart. For both Global kinds the
  update set list leaves out Default sets and never pre-selects one, and the App step asks for the component
  namespace (suggested from a global application's name; plain Global has none). The Review step shows the app's
  label, the namespace and the dependency on React Portal the instance plans; the push dialog shows a planned
  dependency too.
- `create-shapes.ts`: app rows carry `kind`, `label`, `badge`, `allowed` and `reason` (derived on older instances),
  update sets `writable`, plans `dependency` (one line) and `namespace`. The mock engine lists every kind (two global
  applications sharing the scope name, plain Global) with not-writable Default sets and planned dependencies.
- Workspace facts carry the app's id and label: the agent prompt and Settings name the app by label, and the wizard
  preselects the open project's app by id.

## 1.0.12 (2026-12-11)

- Settings › Voice: when voice input needs the Microsoft Visual C++ runtime, the address to install it from is a link
  you can click, there and in the setup.
- Dictation says what to do when the speech engine stops in two cases that still showed a raw error: the engine ends
  just as audio is sent to it ("write EPIPE"), and the graphics card fails a recording and the processor, tried next,
  fails too.
- The agent's browser gets up to a minute to start on a slow or busy computer. It had 20 seconds, and when that wasn't
  enough, the Agent tab could stay empty until Forge restarted. A browser that still fails to start is tried again on a
  later message, the Agent tab says why it failed, and closing Forge no longer waits for one that is starting.

## 1.0.11 (2026-12-11)

- **Voice input, in the desktop app.** Dictate into the chat composer: your speech becomes text on your own computer,
  and no audio leaves it. It is off until you turn on Settings › Voice › "Voice input (on this computer)", which asks
  for your language, downloads a speech model with its size and progress shown, and lets you pick a microphone. Models
  come from Hugging Face at fixed versions and are checked by size and SHA-256.
    - The mic sits next to Send. Recording shows the time against the 5-minute limit, a waveform, and your words as you
      speak, with Cancel and Finish. Ctrl/⌘+Shift+D starts and finishes it (tap, or hold to talk), Esc cancels, and Send
      while you speak sends once the words are in. A failed recording says why and offers to record again. If the speech
      engine itself stops, the composer says what to do about it, with the install link when the PC's Microsoft Visual C++
      runtime is too old.
    - Settings › Voice has the model list with each model's size, accuracy, speed and license, the microphone order,
      silence filtering, filler word removal, hardware, and a dictionary of your own names and terms.
    - While it is off, nothing of it loads or runs. `rpf forge` from npm doesn't include the speech engine and says that
      voice input needs the desktop app.
- **The update button shows what's new.** When an update is available, pointing at the button (or tabbing to it) opens a
  card with the new version's changes and those of the four versions before it, grouped by Forge, CLI and MCP, Preview
  and Desktop app. Settings › About has the same list. In the desktop app the card opens by itself once the update is
  downloaded, with "Restart to update". With `rpf forge` from npm the notes come from the public changelogs; offline,
  the update is offered without them.
- The chat composer has a strip under it, always visible, with the chat's settings and usage: Build / Plan, Safety, the
  history to compact, and the cost. It mirrors the banner above the composer. The composer itself keeps what every
  message uses: attach, the model picker, and send / stop. The controls stay in place at every width and while an
  approval waits; in a narrow chat the chips show their icons only (screen readers still get the names), and the cost
  truncates. Compacting waits while an approval is open.
- Claude's questions all reach you. A call with several questions shows them one after the other ("2 of 3") and sends
  every answer back; only the first one used to be asked. The card shows the question's title, what each choice means
  and its preview, and lets you pick several where the question allows it.
- The send button no longer shrinks to an oval in a narrow chat, and the model name truncates instead of pushing it.
- A narrow chat column beside the sidebar and right panel uses small side margins (before, only a narrow window did),
  and a pending approval there shows what it asks on its own line above Decline and Approve.

- Build messages say what sent them. Approve still sends "PLEASE IMPLEMENT PHASE 1 …"; the Build button now sends
  "RESUME BUILDING PHASE 2 …" and a phase Forge starts by itself "CONTINUE WITH PHASE 2 …". Each one, and the agent's
  instructions, say it is never approval to push or publish.
- A build no longer runs past a question the agent asks in plain text: it stops, says so on the plan's card, and offers
  Build for when you have answered. A polite "let me know if you want changes" doesn't stop it.
- When Forge can't start the next phase (the request failed, or the finished turn never closed), the chat and the
  plan's card say why, with the Build button. Before, the build just stopped.
- Own-key models can give the choices of a question a description and a preview too, and two questions asked in one step
  are answered together.
- Saving chats, settings and the project list waits out a file that a virus scanner or an indexer has open on Windows,
  instead of failing.
- The Diff tab's "vs git HEAD" says "No commits yet" in a new repository (it listed every file as added), "Not a git
  repository" in a plain folder, and why when git doesn't answer.
- A CLAUDE.md that only repeats AGENTS.md (a copy, or just `@AGENTS.md`) isn't sent to the agent twice, and `@path`
  lines in either file bring in the project file they name.
- The floating agent preview comes up for every page the agent opens, also with models that reuse call ids and in a chat
  you open while its turn runs.
- A Preview annotation sent while you edit a queued message keeps its screenshot.
- Undo merges in Forge's own data folder instead of the system's temp folder, and clears it afterwards.
- The agent's shell refuses more spellings of `rpf push`, such as `npx -y @quixomatic/rpf push` and
  `rpf --workspace . push`. These used to ask for approval.

## 1.0.10 (2026-12-09)

- The chat's work rows show rpf's new `dev_snapshot` ("Read the page", with its refs count, or its changes for a
  delta) and expand to the snapshot's lines as text; `dev_act` rows show what the action changed ("3 changes",
  "no change", "navigated") and expand to those lines above the raw result.
- The agent prompt tells the agent to read the dev page with `dev_snapshot` and act by ref (`@e12`), to use
  `dev_act`'s observation instead of reading the page again, and to take a new snapshot after a navigation.
- `dev_act` rows name the new actions ("Filled", "Checked", "Unchecked"), and a refused action shows its code and
  message ("covered: <button#save> is covered by <div#consent-banner> …") instead of the start of the raw JSON
  (any coded rpf error reads this way).
- The agent prompt says `dev_act` refuses hidden, disabled, off-screen and covered targets (deal with the named
  cover instead of retrying), introduces `fill`, `check` / `uncheck` and combobox `select`, and asks the agent to
  read `action.warnings` (`value_changed`).

## 1.0.9 (2026-12-08)

- Lockstep release with the other rpf packages. Forge picks up rpf-core 1.0.9: `lookup_api` returns the "how to
  use it" fields (`use`, `usages`, `effects`) and `search_catalog` ranks with the instance's synonyms. No changes in
  this package.

## 1.0.8 (2026-12-06)

- The agent mini player (the floating view of the agent's browser in the chat) now moves and resizes like T3 Code's
  preview mini player (`preview/previewMiniPlayerLayout.ts`, `preview/previewMiniPlayerGesture.ts`,
  `chat/chatCanvasLayout.ts`). Drag it by its header; the drag starts after 6 px and keeps it 12 px inside the chat
  area. Resize it from any edge or corner: it keeps the page's shape, from 240 x 150 up to the size of the chat area.
  The chat remembers its position and size until a reload, and closing it with its X forgets them. It starts at the
  bottom right of the chat area, which ends above the composer, so it never covers the composer. When a chat column
  at least 640 px wide (was 560) fits beside the player, the column and the composer move left to clear it, and a
  drag stops where that column would drop below 640 px (a resize may cover it, as in T3; the column then keeps to
  the left at 640 px). When no such column fits, the old top-right fallback is gone: the
  player floats over the chat at the bottom right, the chat stays where it is, and the timeline's end grows so the
  newest messages scroll up clear of the player. It still opens when the agent opens a page while the Agent tab isn't
  in view, and closes when the turn ends. Rules: `client/lib/mini-player-layout.ts`. Test: `test/mini-player.ts`
  (the old placement checks in `test/composer.ts` are gone).

## 1.0.7 (2026-12-05)

- The Build plan tab reads at a glance. A sticky head holds the plan, a stepped bar with one segment per phase
  (sized by its items, filled by the ticked ones, colored done / in progress / failing / blocked / not started,
  with a legend), and summary chips for items, parity (passed, failing, to check) and reuse. Hovering a segment
  shows the phase, its state, its items and its parity results; a click scrolls to the phase. The parity and reuse
  chips scroll to their sections, so those numbers no longer sit at the bottom of a long plan. Following T3 Code's
  share bar (`usage/UsageShareBar.tsx`) for the bar and legend, its review guide (`pullRequest/guide/GuideTour.tsx`)
  and workflow feed (`workflows/WorkflowRunFeed.tsx`) for the layout: at 56rem and wider the parity checklist and
  the reuse report become a sticky side column next to the phases; narrower, they follow the phases. Phase cards
  take their state's tone and a Failing or Blocked tag. The state rules are in `client/lib/plan-progress.ts`.
  Test: `test/plan-progress.ts`.
- A phase item's owner badge finds its sub-agent by the item id again: the id pattern was built in a template
  literal, where `\b` became a backspace, so only a title match ever worked.
- Resize drags no longer get stuck over the Preview. Dragging the right panel's divider, the sidebar's edge, the
  terminal drawer's top or the file explorer's edge across an iframe (the Preview, Compare, the component stage)
  used to lose the pointerup inside the iframe, so the drag went on until the next click. Every resizer now uses
  one drag (`client/lib/drag.ts`, after T3 Code's `browser/useBrowserViewportResize.ts`): the handle captures the
  pointer, only that pointer moves it, and it ends on pointerup, pointercancel, a lost capture, a lost window or
  Escape. While it runs, iframes take no pointer events and the resize cursor shows everywhere. Test: `test/drag.ts`.
- Usage opened from Settings has a way back: its heading reads "Settings / Usage", and Settings returns to the
  section it was opened from (`?from=<section>`); browser and app Back do the same. Opened from the sidebar, the
  command palette, the /usage command or its shortcut, it stays top level ("Usage"). T3 Code's usage breadcrumb
  (`components/WorkspaceBreadcrumb.tsx` in `usage/UsagePage.tsx`) and Forge's Settings breadcrumb are the pattern.
  The other places checked had no dead end: in-Settings jumps (a project's "Add" and "Change", "View licenses")
  stay in Settings with its navigation; links that open Settings over a page (the Preview's "Add a profile", the
  wizard's "Add an instance") close back to that page; Settings › About › "Open" (onboarding) is a page navigation
  that Back returns from to Settings; Push's "Pull first" hands over to the Pull dialog on purpose.
- The Usage view's centerpiece is React Portal's chart-gallery "Cloud spend" chart, copied into Forge: a rose of
  wedges in plain SVG; click a wedge (or its row) and the rose turns it to face the side panel, which slides in with
  its details; hover reads it in the centre; the frame, toolbar, "..." menu (CSV, copy summary, view as table, reset)
  and footer as in the gallery; reduced motion drops the turn and the slide. Forge's data drives it: cost (with the
  API-equivalent estimate) or tokens, grouped by provider, model, project or chat (the toolbar select), over the
  Usage view's range. Usage has no budgets, so the gallery's dashed ring is the previous period of the same length:
  a wedge's width is its share of this period and its length is this period ÷ the same slice's previous period,
  inside the ring for less, past it (the gallery's hatched band) for more; a slice new this period runs full length
  marked "New" (never a division by zero). The gallery's at-risk arc is gone: a rolling range has no time left to
  warn about. For all time there is no previous period, so wedges run full length and show their shares. The
  labels, the centre, the panel ("vs previous period: +N%", the bar to the previous period), the rows ("Vs Prev"),
  the legend, the summary, the CSV and table columns (Previous period, Vs previous) and the sort menu (Vs Previous)
  say so. The panel also shows the slice's tokens in and out, its cost and estimate, its trend over the range, and
  what it splits into (a project's chats, a model's or provider's projects, a chat's models). New `usage.slices`
  query (server/usage.ts `usageSlices` with each slice's `prev`, `rangeDays`).
  Files copied from react-portal, changed only for Forge (imports, Forge's menu and select, raw tokens instead of
  `--color-*`, the data): `components/charts/usage-spend.tsx` from
  `scripts/seed/components/@charts/cloud-spend/main.tsx`; `charts/chart-kit.tsx` and `charts/palette.ts` from
  `scripts/seed/components/@charts/chart-kit/`; `charts/chart.tsx` from `packages/portal-host/src/components/ui/chart.jsx`;
  `charts/chart-frame.tsx` from `.../ui/chart-frame.jsx`; `charts/frame.tsx` from `.../ui/frame.jsx` (ReUI's Frame,
  MIT, its notice kept). The wedge math is in `client/lib/usage-spend.ts`. Test: `test/usage-spend.ts`.

## 1.0.6 (2026-12-05)

- Preview annotation is safe against forged messages (security audit 2026-12-04, T1): each "Point at it" starts
  a session with its own nonce, and Forge takes a page message only while that session is on, from the preview
  frame's window, at the dev server's origin, with the nonce (rpf-core `annotations/channel.ts`). The session ends
  with the first submit, cancel or "mode off", so a script on the dev origin can no longer post a `submit` that
  sends a chat turn as you.
- In a component workspace "Point at it" now works: the component stage relays the session to its component
  frame (rpf-dev-host 1.0.6).

- Loading states, the Studio 1.79.2 pattern rebuilt in Forge's stack (`components/ui/loading.tsx`): skeletons shaped
  like the content (rows, two-line items, card grids, tables, lines, forms), a centered loader for big areas, and an
  error state with Retry instead of an endless "Loading…". Every placeholder waits 150 ms before it shows (a CSS
  animation delay, no timer around content), so fast loads show nothing; reduced motion stops the pulse. Nothing
  ever holds content back: content renders the moment its data arrives.
- The Preview while the dev server boots shows the real phase from the server: "Starting the dev server…",
  "Signing in…", "Loading your user and theme…", "Compiling components (3/12)…" with a progress bar and the last
  log line, then "Loading the page…" until the page draws (its ready message or its load event, whichever is
  first). A failed boot shows the error and Restart; an unreadable dev status is a failure with Restart, never an
  endless loader; a stopped server offers "Start it".
- Placeholders where a real wait exists: the chat timeline while a chat opens (and "Couldn't open this chat" with
  Retry), the file tree and the file view, References, Compare, Build plan, Push plan (the workspace status), the
  diff list, the terminal, Usage, the instance profiles, the new-project wizard's portal and component lists, the
  push and pull dialogs' plans (with Retry), the home page's workspace facts and the first behind check. The
  sidebar's lists and the settings pages show the error with Retry when a read fails. Settings data in the
  server's memory gets no placeholder.
- The dev server's startup phases reach the browser as `dev` events marked `phase` (at most one per 200 ms), which
  refresh only the dev status. Tests: `test/loading.ts`.

## 1.0.5 (2026-12-05)

- The agent browser launch retries when Chrome exits at once (its profile still locked by the browser before it)
  until the 20 s deadline, and reads DevToolsActivePort safely while Chrome writes it.
- Tests: "agent browser running, headless" asks `agent.info` until the browser runs (30 s) instead of once (it failed
  with `{"running":false}` in Publish run 47411536278); `test/server.ts` (the saved turn, the dev server state) and
  `test/sync.ts` (the check after a pull) poll for their state instead of fixed 30–50 ms waits.

- Ctrl/Cmd+click on an import in the file view opens its target in a file tab: the workspace file (relative paths,
  `components:` / `utilities:<ns>/<key>` records), the read-only `.forge/deps` copy of a record outside the project,
  or the `declare module` line of the host kit or `@portal/runtime` in `.forge/types` (rpf-core
  `workspace/import-targets.ts`, resolved by the new `files.resolveImport` query). Holding the modifier underlines the
  specifier under the pointer; the click never reaches the editor. An import with no file says so (refresh
  `.forge/deps` with `rpf types`). Test: `test/server.ts`.
- Opening a file at a line scrolls to the line's own row when it is rendered, and otherwise estimates from the rows
  rendered so far and tries again: with wrapped lines the old fixed-height estimate stopped hundreds of lines short
  (a declaration on line 1387 of `host-kit.d.ts` opened near line 7).
- `diffs.ts` uses rpf-core's `LOCAL_ONLY` instead of its own copy (now also `stage.json`).

## 1.0.4 (2026-12-04)

- The Diff tab's "vs instance" scope treats `tsconfig.json` as local only, like rpf-core (every pull now writes it for
  the editor types), so it never shows as an added file. Projects get the editor types through rpf's pull.

## 1.0.3 (2026-12-04)

- Lockstep release with the other rpf packages (rpf-core 1.0.3: the update-set capture check follows React Portal 1.80.0–1.86.0 table merges). No changes in this package.

## 1.0.2 (2026-12-02)

- Settings › General › "Check for upstream changes": how often an open project is checked against its instance and
  git remote (Off, 1, 5, 15 or 30 minutes; default 5; stored in forge.json as `sync.intervalMinutes`). The checks on
  opening a project and when Forge comes back into view stay on. tRPC `settings.setSync`.
- Behind the instance and behind git (.plans/forge-repull.md in react-portal): the project header shows "Behind the
  instance: N changes · Pull latest" and "Git behind origin/main: N · Pull" (checked on open, every 5 minutes while
  visible, on focus; answers under a minute old are reused), the chat shows a banner, and the pull dialog (in the push
  dialog's style) runs the re-pull's dry run first: what comes in, who changed it and when, the conflicts it keeps, the
  local changes it keeps; with git behind it offers "Pull git" first. Files a pull changes are `pull` edits in the
  ledger; "Undo pull" restores them. The push dialog makes "Pull first" the primary action when either upstream is
  ahead ("Push anyway" stays). The agent is warned before it edits a file that changed on the instance or in an incoming
  commit (Claude: PreToolUse context; BYOK: the write's `warning`). Command palette: "Pull latest from the instance…";
  the workspace bar shows `↓behind` for git. tRPC `sync.*`, event `sync`, `server/sync.ts`, test `test/sync.ts`.

## 1.0.1 (2026-12-01)

- **Nothing Forge started outlives it.** `close()` now reads the process table first (while every parent is still
  alive), runs the ordered closes as before, gives what is left 2 s to exit and then kills it: Claude Code finishing a
  turn after its stdin closed, its tool shells and MCP servers, and anything a terminal or a tool started detached
  (a background `rpf dev`, for example). Before, those could keep running after Forge exited, holding ports and the
  install's native modules (the EBUSY updates). New helpers in `server/shutdown.ts`: `listProcesses`,
  `descendantsOf` (follows recorded parent pids, guards against reused pids, skips spared subtrees), `snapshotTree`,
  `reapTree`, `killPids`, `pidAlive`. `ForgeServer.spare(pid)` keeps a process out of it (the update helper, which
  outlives Forge on purpose). Tests: `test/shutdown.ts`.
- React Portal sign-in on the welcome page and in Settings › Instances: the first, recommended sign-in choice takes
  only the instance (the name fills in from it) and shows the built-in client's facts (client ID, no secret, PKCE, the
  loopback redirect) instead of fields. Before saving, Forge asks the instance (`profiles.checkOAuthClient`); without
  React Portal's client it explains why and moves to "Browser OAuth (your client)", where the client ID is now
  required. The other kinds are unchanged; cards name the built-in client "React Portal sign-in".

## 1.0.0 (2026-11-30)

- First release as its own repository, split out of the React Portal tooling with its history. Earlier changes are in
  the history of this repository and in [rpf's changelog](https://github.com/Quixomatic/rpf-cli/blob/main/CHANGELOG.md).
