# Self-hosting CloudPilot on Azure

## 0. What you need
- An Azure subscription. **Azure for Students** works; the bootstrap script picks a region and VM size your policy allows.
- A public GitHub fork of this repo, which the VM clones on first boot.
- Optional: a Google account for Drive and email delivery.

## 0b. Set up your copy on GitHub (5 minutes)
Nothing personal goes into GitHub: all keys are generated in Azure during step 1, and no GitHub secrets are required.

1. **Fork** this repo (top right → *Fork*). Keep it **public**: the machine clones it on first boot and on every update.
   You can also skip the fork and clone this repo directly; your machine then follows this repo's updates instead of yours.
2. **Turn on Actions.** Forks start with workflows off. Open your fork's **Actions** tab and click *I understand my workflows, go ahead and enable them*.
3. **Build your Android app:** **Actions → Android APK → Run workflow**. In about 20 minutes, **Releases → CloudPilot Android (latest)** in your fork has `CloudPilot.apk`. After that it rebuilds by itself whenever the app's code changes. (Just want the app? The APK on this repo's release page works with any deployment too.)
4. **Optional: your own signing key.** Without one, builds are signed with React Native's standard debug key. Updates still install over each other, but that key is public, so anyone could build an app that installs over yours. To prevent that, create your own key once and store it as a repository secret (switching keys means uninstalling the app once and pairing again):
   ```bash
   keytool -genkeypair -keystore cp.keystore -storetype PKCS12 -storepass android -keypass android \
     -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=CloudPilot"
   base64 -w0 cp.keystore   # copy the output
   ```
   In your fork: **Settings → Secrets and variables → Actions → New repository secret**, name `ANDROID_KEYSTORE_BASE64`, paste the output. Keep `cp.keystore` somewhere safe and never commit it.
5. **Optional: the website.** **Settings → Pages → Build and deployment → Source: GitHub Actions**. Then **Actions → Website (GitHub Pages) → Run workflow → publish**. It appears at `https://<you>.github.io/<repo-name>/`. Run it with *unpublish* to take it down. The site only holds the app's code; you still sign in with your owner key and authenticator code.

## 1. Deploy (Azure Cloud Shell)
Open <https://portal.azure.com> → the `>_` icon → **Bash**.

```bash
git clone https://github.com/<you>/cloudpilot.git && cd cloudpilot
CP_BUDGET_EMAIL=you@example.com bash infra/bootstrap.sh
```

Optional environment variables:

| Var | Default | Meaning |
|---|---|---|
| `CP_LOCATION` | first allowed of centralindia, southindia, eastasia, … | Region |
| `CP_VM_SIZE` | `Standard_B2als_v2` | VM size (`Standard_B2s` if v2 sizes are blocked) |
| `CP_BUDGET_USD` | `8` | Monthly budget; the VM refuses to start past it unless you override |
| `CP_TZ` | `India Standard Time` | Time zone for the 02:00 safety shutdown. Use your own Windows time-zone name, e.g. `W. Europe Standard Time`, `Eastern Standard Time` (list: `tzutil /l` on Windows) |
| `CP_RG` | `cloudpilot-rg` | Resource group |

The script prints two QR codes:
- **Authenticator QR.** Add it to Google Authenticator, Aegis or 1Password. Signing in always needs the 6-digit code.
- **Pairing QR.** Scan it from the app's *Pair this phone* screen. It contains the Control URL and your **owner key**.

The owner key is shown once, so keep it in a password manager. Signing in needs both the key and a fresh code, and 5 wrong attempts from the same network lock sign-in from there for 15 minutes.

**More devices:** you don't need the terminal again. On any signed-in device open **Settings → Add a device** (phone) or **AI access → Add a device** (web). It shows a QR code that works once, for 10 minutes, and never contains your owner key. Scan it from the new phone (or paste its link on the web sign-in page), then enter your authenticator code. A phone also remembers its pairing, so signing in again later needs only the 6-digit code.

### Updating later
In Cloud Shell (it keeps no files between sessions, so this fetches the code again):
```bash
rm -rf ~/cloudpilot && git clone https://github.com/<you>/cloudpilot.git ~/cloudpilot && bash ~/cloudpilot/infra/bootstrap.sh
```
The script sees the existing deployment and **keeps your keys, address and machine**. It only:
- republishes the control plane (the Azure Function);
- opens SSH for one address with `CP_SSH_FROM=<your-ip>/32`, or closes it with `CP_SSH_FROM=off`;
- changes the monthly budget with `CP_BUDGET_USD=<dollars>`.

Then update the machine itself. Start it from the app, wait until Home shows it's ready, and run this in Cloud Shell:
```bash
az vm run-command invoke -g cloudpilot-rg -n cloudpilot-vm --command-id RunShellScript --scripts "cloudpilot-update && bash /opt/cloudpilot/infra/vm-setup.sh" --query 'value[0].message' -o tsv
```
It ends with `CloudPilot setup: OK`. Stop the machine afterwards; the new desktop look applies the next time it starts. To start over from scratch, delete the resource group first (`az group delete -n cloudpilot-rg`).

## 1b. Install the Android app (no Expo account needed)
GitHub builds the APK for you on every change to the app.
1. On your phone or tablet, open **github.com/<you>/cloudpilot → Releases → "CloudPilot Android (latest)"**.
2. Tap **CloudPilot.apk**. When Android asks, allow your browser to *install unknown apps*.
3. Open CloudPilot, tap **Scan pairing QR**, then enter the 6-digit authenticator code.

You can also start a build by hand under **Actions → Android APK → Run workflow**. The APK is unsigned for the Play Store but fine to sideload, and newer builds install over older ones.

**Notifications:** install the free **ntfy** app, then in CloudPilot go to **Settings → Notifications → Subscribe in ntfy**. No account or Google services are needed.

The website is optional and **offline by default**. Publish it with **Actions → Website (GitHub Pages) → Run workflow (publish)**, and take it down again with *unpublish*.

## 2. Sign in to Teams (once)
The bot joins meetings with **your** Microsoft account, signed in once in the VM's own Chrome.
1. In the app go to **Settings → Meeting accounts → Microsoft Teams → Sign in**. The live desktop opens on Microsoft's sign-in page.
2. Enter your work or school email and password. If tapping the page doesn't bring up your keyboard, type in the **keyboard bar** under the desktop and press **Send**, then **Enter**. Use *Hide text* for the password.
3. Approve the request in Microsoft Authenticator if asked, and choose **Stay signed in**.
4. Back in the app, tap **Check**. It should say *Signed in*.

Your password goes straight to Microsoft. CloudPilot doesn't store it; only Chrome's normal login cookies stay on the VM disk. Each time the machine boots, it checks that the accounts your upcoming meetings need are still signed in, and notifies you if not.

Zoom and Google work the same way and are optional. Meetings can also be set to **Join as a guest** (name only), which most Teams and Zoom meetings allow; the organiser may need to admit you.

## 3. Google Drive + email (optional)
1. Go to <https://console.cloud.google.com> → create a project.
2. **APIs & Services → Library**: enable **Google Drive API** and **Gmail API**.
3. **OAuth consent screen**: External, add your email as a test user, then click **Publish app** so it's **In production**.
   > ⚠️ Apps left in *Testing* lose access every **7 days**. Publishing a personal app is fine. You'll see an "unverified app" warning; click *Advanced → Go to …*.
4. **Credentials → Create OAuth client → Web application**. Authorised redirect URI: `https://<your-fqdn>/google/callback`. The app's Settings page shows the exact value.
5. In the app go to **Settings → Google**: paste the client ID and secret, then tap **Connect**.

Scopes requested:
- `drive.file`: only files CloudPilot creates, inside a `CloudPilot/` folder
- `gmail.send`: send-only

No Google? Use **Settings → SMTP** with any provider instead. For Gmail that means an *app password*, which you enter yourself.

## 4. Give an AI session access
Go to **App → AI Access → New link**. Pick the scopes (`mcp` is enough for coding) and an expiry. Then:

- **Claude Code:**
  ```bash
  claude mcp add --transport http cloudpilot https://<fqdn>/mcp --header "Authorization: Bearer <token>"
  ```
- **Clients that can't set headers** (for example a claude.ai custom connector): use `https://<fqdn>/mcp/<token>` as the URL.
- **Terminal:** use the terminal in the app. SSH is closed by default; to open it for one address, re-run `CP_SSH_FROM=<your-ip>/32 bash infra/bootstrap.sh` (and `CP_SSH_FROM=off` to close it again).

AI links run as the unprivileged `dev` user. They can build and test in `/home/dev` but cannot read your meeting sign-ins, Google tokens or the machine's keys. See [SECURITY.md](SECURITY.md).

Revoke a link at any time. Revocation reaches the VM within 30 seconds.

## 5. Day to day
- **The machine is off unless you start it.** Setup turns it off when it finishes. It only starts:
  - when you tap **Start** (or **Join now** on a meeting), or
  - for a meeting you switched to *Start the machine and join by itself*. New meetings are **scheduled only** by default; change that default under *Settings → Machine → New meetings start the machine*.
- It turns itself off after **20 idle minutes** (60 while *Keep on* is active; both can be changed or switched off in *Settings → Machine*). These count as use: a meeting, using the live desktop (on the website: moving its mouse), typing in the terminal and its output for 2 hours after that, AI commands, file transfers, and a busy CPU. An app or page that is only left open doesn't. As safety nets it also stops:
  - after the **safety stop** time (default 8 hours, *Settings → Machine*; never during a meeting),
  - every night at 02:00,
  - when the monthly budget is used up (never during a meeting).
- While it's off you pay only for its disk (about $2.40 a month) and pennies for the control plane.
- **Credit left:** Microsoft doesn't let apps read a student balance. Copy it once from [its balance page](https://www.microsoftazuresponsorships.com/Balance) into *Settings → Azure credit left*. CloudPilot counts down from there every 5 minutes, and *History* shows the cost per day (UTC). It's an estimate of what CloudPilot itself costs; correct the amount whenever you like.
- **Reminder:** you get a notification every 2 hours the machine has been on (*Settings → Notifications*).
- **Live desktop:** the phone works as a trackpad. Tap **?** on that screen for all gestures. *Keyboard* types straight onto the desktop, and *Copy* and *Paste* share text with your phone.
- **Files:** *Home → Files* sends files from your phone to the desktop's Downloads folder, and saves files from there to your phone. On the website it's on the Overview page.
- **Update the agent:** see [Updating later](#updating-later).
- **Bigger machine for AI work:** *Settings → Machine → Advanced: machine size* has two sizes. One applies when you start the machine yourself (AI links, terminal, builds). The other applies when a meeting starts it. Both begin at the size `bootstrap.sh` set up, and the machine switches size each time it starts. Sizes above 4 vCPU may need a quota increase on Azure for Students. If Azure refuses a meeting size, the meeting still starts at the current size. If the machine is already running at another size, *Restart at this size* stops it and brings it back at your work size in about 2 minutes (not while a meeting is running).

## Troubleshooting
| Symptom | Fix |
|---|---|
| `https://<fqdn>/health` doesn't answer after setup | First boot can take 25 minutes. Then look inside: `az vm run-command invoke -g cloudpilot-rg -n cloudpilot-vm --command-id RunShellScript --query 'value[0].message' -o tsv --scripts 'cloud-init status --long; systemctl is-active cloudpilot-agent caddy; journalctl -u cloudpilot-agent -n 30 --no-pager; tail -n 40 /var/log/cloudpilot-setup.log'` |
| Machine is running but the app says *Starting services…* forever, or Desktop/Terminal can't connect | Repair it in place (keeps your keys): in Cloud Shell, `cd ~/cloudpilot && git pull`, then `az vm run-command invoke -g cloudpilot-rg -n cloudpilot-vm --command-id RunShellScript --scripts @infra/vm-setup.sh --query 'value[0].message' -o tsv`. It ends with `CloudPilot setup: OK` or shows what failed. |
| `NotAvailableForSubscription` | `CP_VM_SIZE=Standard_B2s bash infra/bootstrap.sh`, or choose another `CP_LOCATION` |
| Meet says "You can't join this video call" | Sign in to Google in the VM's Chrome (step 2), or ask the host to allow guests |
| Drive or email stopped after a week | Your OAuth app is still in *Testing*. Publish it and reconnect |
| App says "budget reached" | Settings → Budget → *Allow this month*, or re-run `CP_BUDGET_USD=<dollars> bash infra/bootstrap.sh` |
| Lost the owner key (`~/cloudpilot-credentials.txt` is gone) and no device is signed in | In Cloud Shell: `curl -fsSL https://raw.githubusercontent.com/<you>/cloudpilot/main/infra/reset-owner-key.sh \| bash`. It sets a new owner key and prints its pairing QR; your authenticator, devices and links keep working |
