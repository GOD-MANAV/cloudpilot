# CloudPilot: notes for Claude

An on-demand Azure computer that one person controls from an **Android app** (main) or a **website**.
It has two jobs: an AI dev box (Claude and others connect over MCP) and a meeting assistant (joins
Teams/Zoom/Meet, takes screenshots, sends them to Drive and email). It runs on student credit, about $8 a month.

**Nothing runs on the developer's PC.** The code is edited there; it runs on Azure and on the phone.

## Where things run

| Part | Runs on | How a change reaches it |
|---|---|---|
| `packages/control` | Azure Function (always on, nearly free) + Table Storage | `bash infra/bootstrap.sh` in Azure Cloud Shell |
| `packages/agent` | the VM, only while it is on | `cloudpilot-update` on the VM |
| `infra/vm-setup.sh` | the VM: desktop, packages, services; safe to run again | run separately, after `cloudpilot-update` |
| `apps/mobile` | Expo Android app | push to main builds the APK; the app then offers the update |
| `apps/web` | GitHub Pages | only when the Pages workflow is run by hand |
| `packages/shared` | all of them | schemas, API client, calendar parser, tokens, desktop page script |

- **A push to main that touches `apps/mobile/**`, `packages/shared/**` or `android.yml` starts an app build.**
- New app + old control plane or old VM must not crash: update the control plane and VM first.
- Cloud Shell keeps no files between sessions, so always give the fresh-clone command:

```bash
rm -rf ~/cloudpilot && git clone https://github.com/<you>/cloudpilot.git ~/cloudpilot && bash ~/cloudpilot/infra/bootstrap.sh
```

VM update (the machine must be on; stop it afterwards or it keeps costing money):

```bash
az vm run-command invoke -g cloudpilot-rg -n cloudpilot-vm --command-id RunShellScript --scripts "cloudpilot-update && bash /opt/cloudpilot/infra/vm-setup.sh" --query 'value[0].message' -o tsv
```

## How it works

```
Android app / website ──► control plane (Azure Function, always on) ──► Azure: start, stop, resize the VM
        │                         ▲ the agent asks every 30 s: which meetings are due, which links are revoked
        └────────────────► VM (only while on): Caddy :443 ──► agent :8787
 AI tools over MCP ───────►                    Caddy :8443 ──► KasmVNC live desktop :6901
```

- **Sign-in.** Owner key + authenticator code, or a one-time pairing code/QR from a signed-in device (10 minutes) + authenticator
  code. Gives a device token (phone 30 days, browser 12 h). AI links are tokens with fewer rights (scopes: owner, machine, meetings,
  view, terminal, files, mcp) and an expiry; revoking works within 30 s. The agent checks tokens itself with the shared signing key.
- **Start.** `POST /vm/start` checks the budget, picks the size for the purpose (dev or meetings) and, when Azure has no room,
  tries up to 4 sizes of the same shape, with the preferred CPU maker first.
- **Stop.** Four independent ways: Stop in the app; the agent's idle stop (20 min, 60 min while "Keep on", both can be changed);
  `tick()` in the control plane every 5 minutes (budget guard, safety stop after 8 h); Azure's nightly stop at 02:00.
  The budget guard and safety stop never cut off a running meeting.
- **Credit.** Microsoft has no way to read an Azure for Students balance (Cost Management doesn't support the offer either). The owner types it in once
  (Settings, `PUT /credit`) and `tick()` counts down from there: machine, IP, disk, control plane, per UTC day. Older months load one at a time (`GET /credit/2026-12`).
  An estimate that costs nothing extra; the budget guard still uses only the machine's own cost.
- **Meeting.** Added by hand, or from calendar (ICS) links read once an hour, 14 days ahead. Only auto-join (or "Join now") starts the
  machine, 8 minutes early. `runner.ts` opens Chrome with Playwright, an adapter (Teams, Zoom, Meet) joins, `shots.ts` takes
  screenshots (random times and slide changes), `recorder.ts` records. Afterwards `delivery/` sends it to Drive
  ("CloudPilot" folder, one folder per meeting: date, time, title) and email, then the machine goes idle and stops.
- **Live desktop.** App asks for a ticket (`POST /desktop/ticket`, works once, 60 s), which becomes a cookie for port 8443.
  Our script `desktop-page.ts` runs inside the KasmVNC page: trackpad gestures, keyboard, clipboard. Its header lists all messages.
- **Files.** Phone/website <-> the desktop's Downloads folder (`downloads.ts`). Uploads stay hidden until complete and leave 1 GB free.
- **AI work.** `/mcp` offers run_command, read_file, write_file, list_directory, machine_info, machine_keep_on, machine_stop.
  Commands and files run as the user `dev`, without sudo or access to `/data` (`sandbox.ts`). The owner sees it live, can stop a command or pause all AI.
- **App update.** CI puts the APK in the release `android-latest`; the app compares commits and opens Android's installer.

## Where to look

| To change | File |
|---|---|
| Start/stop rules, budget, meetings, calendars, tokens, sign-in | `packages/control/src/app.ts` (Azure calls: `azure.ts`, storage: `store.ts`) |
| Credit left and cost history in Settings | `packages/control/src/app.ts` (`credit`, `costMonth`, `tick`), `apps/*/src/credit.tsx` |
| What counts as use, idle stop | `packages/agent/src/idle.ts`, `server.ts` |
| VM API and who may call what | `packages/agent/src/server.ts` (`guard("scope")`) |
| Startup, sync loop, notifications | `packages/agent/src/main.ts` |
| Joining and in-meeting buttons | `packages/agent/src/bot/runner.ts`, `bot/adapters/*` |
| Photo or live phone camera in a meeting | `packages/agent/src/inject/media.js`, `apps/*/src/live.ts` |
| Drive, email | `packages/agent/src/delivery/*` |
| All data shapes, defaults, VM sizes and prices | `packages/shared/src/schemas.ts` |
| API client for app and website | `packages/shared/src/client.ts` |
| App screens | `apps/mobile/app/*` (tabs: Home `index`, `meetings`, `live`, `ai`; also `desktop`, `files`, `settings`, `terminal`) |
| Website pages | `apps/web/src/pages/*` |
| Azure resources, first boot, desktop look | `infra/main.bicep`, `infra/cloud-init.yaml`, `infra/vm-setup.sh` |

On the VM: data in `/data` (meetings, Chrome profile, settings), secrets in `/etc/cloudpilot/agent.env`, code in `/opt/cloudpilot`,
services `cloudpilot-agent`, `cloudpilot-desktop`, `cloudpilot-firewall`, `caddy`.
`docs/DESIGN.md` is the original plan; where it differs, the code is right.

## Commands

```bash
npm run build --workspace packages/shared   # first: the other packages use its dist
npm run typecheck
npm test
npm run build
```

## Rules

- **Money first.** The machine is off unless the owner starts it or a meeting with auto-join is due. Every path
  that starts it needs a path that stops it. Never weaken the idle stop, the safety stop or the budget guard.
- **No pre-recorded video as the camera** (see `docs/ETHICS.md`). Camera off, a still photo, or the owner's real camera.
- **Never ask for, store or type meeting passwords.** The owner signs in once on the live desktop.
- Keep docs and code generic: no personal details, `<you>` in repository URLs.
- Phone and website should offer the same things. Texts are short, plain English.
- Don't run a formatter: the repo isn't Prettier-formatted. Shell and YAML files stay LF.
- Commit, push and start app builds only when the owner asks.
- **Keep the notes current.** After each finished step update this file (how it works) and, if present, `CLAUDE.local.md`
  (status, next step). A conversation can be compacted without warning, so don't leave it for the end.

## Traps already hit

- zod 4: `schema.partial().parse(body)` fills in defaults and so resets fields that weren't sent. Use `parsePatch`.
- Live desktop: the trackpad runs *inside* the KasmVNC page (`packages/shared/src/desktop-page.ts`). Don't go back to
  a second connection with `xdotool`; that was the jerky version. The VM can't see this input, so the page
  reports "active" and the app calls `POST /active` to keep the idle stop away.
- Only actions count as use for the idle stop, never GETs: open apps poll all the time. New long-running work needs `idle.hold()`
  or `idle.touch()` while it makes progress.
- The bot's Chrome is run by Playwright, which throws downloads away; `runner.ts` saves them to the desktop's Downloads folder.
- KasmVNC picks H.265 video by itself once `ffmpeg` is installed (more than a whole core, and slower), and its WebGL drawing puts the picture
  above the real screen, so the pointer stops short of the top and taps miss. The link from `/desktop/login` and `desktop-page.ts` both ask for pictures and canvas2d.
- Playwright switches Chrome's sandbox off unless `chromiumSandbox: true`, and Chrome then shows a security warning on every page.
- The meeting browser fills the whole screen on purpose (no taskbar in recordings). "Show desktop" in the app sends Ctrl+Alt+D, set in `vm-setup.sh`.
- A desktop link works once; reconnecting always fetches a new one.
- Google Drive access is `drive.file`: the app can only use folders it made, so a pasted folder link can't work.
- Azure often has no capacity for a size; Start falls back to another one of the same shape.
- The public IP is released while the machine is off. Azure still says "deallocated" early in a start, so `tick()` must not release it then
  (`starting-at`), and it puts a missing one back. Start from the app, not with `az vm start`, which brings no IP and tries one size only.
