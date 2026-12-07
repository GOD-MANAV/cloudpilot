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

## Traps already hit

- zod 4: `schema.partial().parse(body)` fills in defaults and so resets fields that weren't sent. Use `parsePatch`.
- Live desktop: the trackpad runs *inside* the KasmVNC page (`packages/shared/src/desktop-page.ts`). Don't go back to
  a second connection with `xdotool`; that was the jerky version. The VM can't see this input, so the page
  reports "active" and the app calls `POST /active` to keep the idle stop away.
- Only actions count as use for the idle stop, never GETs: open apps poll all the time. New long-running work needs `idle.hold()`
  or `idle.touch()` while it makes progress.
- The bot's Chrome is run by Playwright, which throws downloads away; `runner.ts` saves them to the desktop's Downloads folder.
- A desktop link works once; reconnecting always fetches a new one.
- Google Drive access is `drive.file`: the app can only use folders it made, so a pasted folder link can't work.
- Azure often has no capacity for a size; Start falls back to another one of the same shape.
