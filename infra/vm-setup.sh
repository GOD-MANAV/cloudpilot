#!/usr/bin/env bash
# CloudPilot machine setup. Runs as root on the VM: on first boot (from cloud-init) and
# any time later to repair or finish a setup. Safe to run again: every step checks
# whether it is already done.
#
# Repair an existing machine from Azure Cloud Shell (inside your cloudpilot folder):
#   az vm run-command invoke -g cloudpilot-rg -n cloudpilot-vm --command-id RunShellScript \
#     --scripts @infra/vm-setup.sh --query 'value[0].message' -o tsv
#
# The files it relies on (/etc/cloudpilot/agent.env.tpl, the systemd units, the Caddyfile)
# are written by cloud-init before this runs.
set -u
export DEBIAN_FRONTEND=noninteractive

step() { printf '\n== %s\n' "$*"; }
warn() { printf '!! %s\n' "$*"; }

UNIT=/etc/systemd/system/cloudpilot-agent.service
ADMIN=$(sed -n 's/^User=//p' "$UNIT" 2>/dev/null | head -n 1)
if [ -z "$ADMIN" ] || ! id "$ADMIN" >/dev/null 2>&1; then
  echo "This doesn't look like a CloudPilot machine ($UNIT is missing)."
  exit 1
fi
HOME_DIR=$(getent passwd "$ADMIN" | cut -d: -f6)
REPO_DIR=/opt/cloudpilot
WALLPAPER=$REPO_DIR/infra/wallpaper.png

# Our config files (Caddyfile, kasmvnc.yaml) exist before their packages are installed.
# Without this, the installer stops to ask which copy to keep, and with nobody at the
# keyboard that question fails the install.
step "Package settings"
printf 'Dpkg::Options { "--force-confdef"; "--force-confold"; };\n' >/etc/apt/apt.conf.d/90cloudpilot-keep-config
dpkg --configure -a --force-confdef --force-confold || warn "some packages are still unconfigured"

step "Node.js"
if ! command -v node >/dev/null 2>&1; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt-get install -y nodejs || warn "Node.js install failed"
fi

step "Google Chrome"
if ! command -v google-chrome-stable >/dev/null 2>&1; then
  curl -fsSLo /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb &&
    apt-get install -y /tmp/chrome.deb || warn "Chrome install failed"
fi

# The meeting browser needs a flag that Chrome warns about in a bar on every page.
mkdir -p /etc/opt/chrome/policies/managed
echo '{ "CommandLineFlagSecurityWarningsEnabled": false }' >/etc/opt/chrome/policies/managed/cloudpilot.json

step "Caddy (HTTPS)"
if ! id caddy >/dev/null 2>&1 || ! command -v caddy >/dev/null 2>&1; then
  if [ ! -s /usr/share/keyrings/caddy-stable-archive-keyring.gpg ]; then
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' -o /etc/apt/sources.list.d/caddy-stable.list
  fi
  apt-get update
  apt-get install -y caddy || warn "Caddy install failed"
fi

step "KasmVNC (live desktop)"
if ! command -v vncserver >/dev/null 2>&1; then
  curl -fsSLo /tmp/kasmvnc.deb https://github.com/kasmtech/KasmVNC/releases/download/v1.5.2/kasmvncserver_ubuntu_noble_1.5.2_amd64.deb &&
    apt-get install -y /tmp/kasmvnc.deb || warn "KasmVNC install failed"
fi
usermod -aG ssl-cert,docker "$ADMIN" || warn "couldn't add $ADMIN to ssl-cert/docker"

step "Caddy settings"
# Machines set up before this fix: make the desktop's permission check a plain request
# (see the comment in infra/cloud-init.yaml), or the live desktop can't connect.
if [ -f /etc/caddy/Caddyfile ] && grep -q 'uri /auth/desktop' /etc/caddy/Caddyfile && ! grep -q 'header_up -Upgrade' /etc/caddy/Caddyfile; then
  sed -i 's#^\([[:space:]]*\)uri /auth/desktop$#&\n\1header_up -Upgrade\n\1header_up -Connection#' /etc/caddy/Caddyfile
  echo "Updated the Caddyfile for the live desktop."
fi

step "Live desktop settings"
# Machines set up before this change: a smoother picture (used from the desktop's next start).
if grep -q 'max_frame_rate: 24$' /etc/kasmvnc/kasmvnc.yaml 2>/dev/null; then
  sed -i 's/max_frame_rate: 24$/max_frame_rate: 60/' /etc/kasmvnc/kasmvnc.yaml
  echo "Raised the live desktop to 60 frames a second."
fi

step "Folders and the sandbox user"
mkdir -p /etc/cloudpilot /data
chown "$ADMIN:$ADMIN" /data && chmod 700 /data
chmod 750 "$HOME_DIR"
id dev >/dev/null 2>&1 || useradd --create-home --shell /bin/bash --user-group dev
chmod 750 /home/dev
systemctl daemon-reload
systemctl enable --now cloudpilot-firewall || warn "sandbox firewall didn't start"

step "Desktop password"
# Both halves must exist: the password KasmVNC checks (~/.kasmpasswd) and the copy Caddy
# sends (kasm.env). An earlier failed setup can leave only one, so redo both if either is missing.
if [ ! -s /etc/cloudpilot/kasm.env ] || [ ! -s "$HOME_DIR/.kasmpasswd" ]; then
  KASM_PW=$(openssl rand -hex 16)
  if printf '%s\n%s\n' "$KASM_PW" "$KASM_PW" | sudo -u "$ADMIN" -H vncpasswd -u "$ADMIN" -wo; then
    echo "CP_KASM_BASIC=$(printf '%s:%s' "$ADMIN" "$KASM_PW" | base64 -w0)" >/etc/cloudpilot/kasm.env
    chgrp caddy /etc/cloudpilot/kasm.env && chmod 640 /etc/cloudpilot/kasm.env
  else
    warn "couldn't set the desktop password (live desktop won't work yet)"
  fi
fi

step "Agent settings"
if [ ! -s /etc/cloudpilot/agent.env ]; then cp /etc/cloudpilot/agent.env.tpl /etc/cloudpilot/agent.env; fi
chown "root:$ADMIN" /etc/cloudpilot/agent.env && chmod 640 /etc/cloudpilot/agent.env

step "Desktop session"
sudo -u "$ADMIN" mkdir -p "$HOME_DIR/.vnc"
sudo -u "$ADMIN" touch "$HOME_DIR/.vnc/.de-was-selected"
cat >"$HOME_DIR/.vnc/xstartup" <<'XS'
#!/bin/sh
unset SESSION_MANAGER DBUS_SESSION_BUS_ADDRESS
pulseaudio --start --exit-idle-time=-1 || true
exec openbox-session
XS
chown "$ADMIN:$ADMIN" "$HOME_DIR/.vnc/xstartup" && chmod 755 "$HOME_DIR/.vnc/xstartup"
loginctl enable-linger "$ADMIN" || warn "enable-linger failed"

step "Window and terminal look"
# Big dark title bars: openbox's own settings and its Breeze theme (it has the largest
# buttons) in our colours. One desktop only, or scrolling on the wallpaper hides every window.
# Ctrl+Alt+D shows the desktop: the app's "Show desktop" button sends it.
THEME="$HOME_DIR/.themes/CloudPilot/openbox-3"
sudo -u "$ADMIN" mkdir -p "$THEME" "$HOME_DIR/.config/openbox"
cp /usr/share/themes/Breeze-ob/openbox-3/*.xbm "$THEME/" || warn "window buttons not found"
cat >"$THEME/themerc" <<'TH'
# Written by infra/vm-setup.sh (rewritten on every run).
border.width: 1
padding.width: 10
padding.height: 3
window.handle.width: 0
window.client.padding.width: 0
window.label.text.justify: left
window.*.border.color: #344070
window.*.title.separator.color: #344070
window.active.title.bg: flat
window.active.title.bg.color: #263055
window.inactive.title.bg: flat
window.inactive.title.bg.color: #121933
window.*.label.bg: parentrelative
window.active.button.*.bg: flat
window.active.button.*.bg.color: #3a4780
window.active.button.*.hover.bg: flat
window.active.button.*.hover.bg.color: #6553f5
window.inactive.button.*.bg: parentrelative
window.active.label.text.color: #ffffff
window.inactive.label.text.color: #a3abc4
window.active.button.*.image.color: #ffffff
window.inactive.button.*.image.color: #a3abc4
menu.border.color: #344070
menu.separator.color: #344070
menu.title.bg: flat
menu.title.bg.color: #263055
menu.title.text.color: #ffffff
menu.items.bg: flat
menu.items.bg.color: #121933
menu.items.text.color: #ffffff
menu.items.active.bg: flat
menu.items.active.bg.color: #6553f5
menu.items.active.text.color: #ffffff
TH
sed -e 's|<name>Clearlooks</name>|<name>CloudPilot</name>|' -e 's|<titleLayout>NLIMC<|<titleLayout>LIMC<|' \
  -e '/<theme>/,/<\/theme>/{s|<name>sans</name>|<name>Noto Sans</name>|;s|<size>[0-9]*</size>|<size>16</size>|}' -e 's|<number>4</number>|<number>1</number>|' \
  -e 's|<keybind key="W-d">|<keybind key="C-A-d">|' /etc/xdg/openbox/rc.xml >/tmp/cp-rc.xml && mv /tmp/cp-rc.xml "$HOME_DIR/.config/openbox/rc.xml" || warn "window style not applied"
# xterm reads this file by itself each time it opens.
cat >"$HOME_DIR/.Xdefaults" <<'XD'
! Written by infra/vm-setup.sh (rewritten on every run).
*VT100.faceName: DejaVu Sans Mono
*VT100.faceSize: 14
*iconHint: none
*VT100.geometry: 80x22
*VT100.internalBorder: 12
*VT100.background: #0b1020
*VT100.foreground: #e8ebf7
*VT100.cursorColor: #2dd4bf
*VT100.color1: #ff6b81
*VT100.color4: #7c8cff
*VT100.color5: #d58cff
*VT100.color12: #a99dff
XD
chown -R "$ADMIN:$ADMIN" "$HOME_DIR/.themes" "$HOME_DIR/.config/openbox" "$HOME_DIR/.Xdefaults"
# Use it now too; open windows stay as they are.
if pgrep -u "$ADMIN" -x openbox >/dev/null; then
  sudo -u "$ADMIN" env DISPLAY=:1 openbox --reconfigure || warn "openbox didn't reload"
fi

step "Desktop taskbar"
# Package lists on a machine that has been around for a while point at files that are gone.
command -v tint2 >/dev/null 2>&1 && command -v xwallpaper >/dev/null 2>&1 && command -v pcmanfm >/dev/null 2>&1 || apt-get update || warn "couldn't refresh the package lists"
# A bar along the bottom: buttons for a browser, the files and a terminal, and the open windows, plus a
# "CloudPilot VM" label. It sits behind full-size windows, so meeting recordings don't show it.
command -v tint2 >/dev/null 2>&1 || apt-get install -y tint2 || warn "tint2 install failed"
command -v pcmanfm >/dev/null 2>&1 || apt-get install -y --no-install-recommends pcmanfm adwaita-icon-theme || warn "file manager install failed"
APPS="$HOME_DIR/.local/share/applications"
sudo -u "$ADMIN" mkdir -p "$APPS" "$HOME_DIR/.config/tint2" "$HOME_DIR/.config/openbox" "$HOME_DIR/Downloads"
# Its own profile: the meeting bot's Chrome keeps its profile locked while it runs. It leaves room for the bar.
cat >"$APPS/cloudpilot-browser.desktop" <<DESK
[Desktop Entry]
Type=Application
Name=Browser
Comment=Chrome for your own browsing (meeting sign-ins live in the meeting browser)
Exec=google-chrome-stable --user-data-dir=$HOME_DIR/.config/cloudpilot-browser --no-first-run --no-default-browser-check --password-store=basic --hide-crash-restore-bubble --window-position=0,0 --window-size=1280,744
Icon=google-chrome
DESK
cat >"$APPS/cloudpilot-files.svg" <<'SVG'
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" rx="12" fill="#0f9080"/><path d="M11 15h10l4 4h12v15H11z" fill="none" stroke="#fff" stroke-width="4" stroke-linejoin="round"/></svg>
SVG
cat >"$APPS/cloudpilot-files.desktop" <<DESK
[Desktop Entry]
Type=Application
Name=Files
Comment=Downloads, and what you send from your phone
Exec=pcmanfm $HOME_DIR/Downloads
Icon=$APPS/cloudpilot-files.svg
DESK
cat >"$APPS/cloudpilot-terminal.svg" <<'SVG'
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" rx="12" fill="#6553f5"/><path d="M13 16l9 8-9 8M25 33h11" fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></svg>
SVG
cat >"$APPS/cloudpilot-terminal.desktop" <<DESK
[Desktop Entry]
Type=Application
Name=Terminal
Exec=xterm -T Terminal
Icon=$APPS/cloudpilot-terminal.svg
DESK
cat >"$HOME_DIR/.config/tint2/tint2rc" <<RC
# Written by infra/vm-setup.sh (rewritten on every run).
rounded = 0
border_width = 0
background_color = #0b1020 92
border_color = #000000 0

rounded = 6
border_width = 0
background_color = #2a3560 100
border_color = #000000 0

panel_items = LTE
panel_size = 100% 56
panel_padding = 8 4 8
panel_position = bottom center horizontal
panel_layer = bottom
strut_policy = none
panel_background_id = 1
wm_menu = 1

launcher_padding = 4 2 12
launcher_icon_size = 44
launcher_tooltip = 1
launcher_item_app = $APPS/cloudpilot-browser.desktop
launcher_item_app = $APPS/cloudpilot-files.desktop
launcher_item_app = $APPS/cloudpilot-terminal.desktop

taskbar_mode = single_desktop
task_text = 1
task_icon = 1
task_maximum_size = 260 48
task_padding = 10 8 10
task_font = Noto Sans 14
task_font_color = #ffffff 100
task_background_id = 0
task_active_background_id = 2

execp = new
execp_command = echo "CloudPilot VM"
execp_interval = 0
execp_font = Noto Sans Bold 14
execp_font_color = #9fb0ff 100
execp_padding = 12 0
RC
# Set the background from here, not xstartup: the display resets if its only program exits.
BACKGROUND="xwallpaper --zoom $WALLPAPER || xsetroot -solid '#0b1020'"
grep -qxF "$BACKGROUND" "$HOME_DIR/.config/openbox/autostart" 2>/dev/null || echo "$BACKGROUND" >>"$HOME_DIR/.config/openbox/autostart"
grep -qx 'tint2 &' "$HOME_DIR/.config/openbox/autostart" 2>/dev/null || echo 'tint2 &' >>"$HOME_DIR/.config/openbox/autostart"
chown -R "$ADMIN:$ADMIN" "$APPS" "$HOME_DIR/.config/tint2" "$HOME_DIR/.config/openbox"
# Show it now too, without restarting the desktop (that would close a meeting in progress).
# A new or reloaded bar lands in front of open windows, so leave it alone while Chrome is open:
# it could be a meeting being recorded.
if pgrep -u "$ADMIN" -x chrome >/dev/null; then
  echo "Chrome is open: the taskbar changes when the desktop next starts."
elif command -v tint2 >/dev/null 2>&1 && ! pkill -USR1 -u "$ADMIN" -x tint2; then # USR1: reload settings
  sudo -u "$ADMIN" env DISPLAY=:1 setsid tint2 >/dev/null 2>&1 </dev/null &
fi

step "CloudPilot agent"
if [ ! -d "$REPO_DIR/.git" ]; then
  # An interrupted first boot may never have downloaded the code. The repo and branch this
  # machine was deployed from are still in its first-boot settings, so fetch it from there.
  CLONE_LINE=$(grep -h -o 'git clone --depth 1 --branch [^ ]* [^ ]*' \
    /var/lib/cloud/instance/scripts/runcmd /var/lib/cloud/instance/user-data.txt 2>/dev/null | head -n 1)
  read -r _ _ _ _ _ REF URL <<<"$CLONE_LINE"
  if [ -n "${URL:-}" ] && [ -n "${REF:-}" ]; then
    echo "Downloading CloudPilot ($URL, $REF)"
    rm -rf "$REPO_DIR"
    git clone --depth 1 --branch "$REF" "$URL" "$REPO_DIR" || warn "download failed"
  fi
fi
if [ ! -d "$REPO_DIR/.git" ]; then
  echo "The CloudPilot code isn't on this machine ($REPO_DIR) and couldn't be downloaded."
  echo "Redeploy: az group delete -n cloudpilot-rg --yes, then bash infra/bootstrap.sh"
  exit 1
fi
chown -R "$ADMIN:$ADMIN" "$REPO_DIR"
if [ ! -f "$REPO_DIR/packages/agent/dist/main.js" ]; then
  (cd "$REPO_DIR" && sudo -u "$ADMIN" npm ci --workspace packages/shared --workspace packages/agent --include-workspace-root) || warn "npm ci failed"
  (cd "$REPO_DIR" && sudo -u "$ADMIN" npm run build --workspace packages/shared --workspace packages/agent) || warn "build failed"
fi

step "Desktop wallpaper"
command -v xwallpaper >/dev/null 2>&1 || apt-get install -y xwallpaper || warn "xwallpaper install failed (plain background instead)"
# The code on an older machine may not have the picture yet: fetch just that file.
if [ ! -f "$WALLPAPER" ]; then
  (cd "$REPO_DIR" && sudo -u "$ADMIN" git fetch --depth 1 origin && sudo -u "$ADMIN" git checkout FETCH_HEAD -- infra/wallpaper.png) || warn "wallpaper download failed"
fi
# Show it now if the desktop is already running; otherwise it appears when the desktop starts.
if pgrep -u "$ADMIN" -x openbox >/dev/null; then
  sudo -u "$ADMIN" env DISPLAY=:1 xwallpaper --zoom "$WALLPAPER" || warn "couldn't show the wallpaper"
fi

step "Starting services"
systemctl daemon-reload
# Services that crashed during a broken setup may have hit systemd's restart limit.
systemctl reset-failed caddy cloudpilot-agent cloudpilot-desktop 2>/dev/null || true
systemctl enable --now cloudpilot-desktop || warn "desktop didn't start"
systemctl enable --now cloudpilot-agent || warn "agent didn't start"
systemctl enable caddy >/dev/null 2>&1
systemctl restart caddy || warn "Caddy didn't start"

# Optional, and last so it can never hold up the rest.
if ! command -v claude >/dev/null 2>&1; then
  npm install -g @anthropic-ai/claude-code >/dev/null 2>&1 || warn "Claude Code not installed (install it later from the terminal)"
fi

step "Result"
sleep 6
for s in caddy cloudpilot-agent cloudpilot-desktop; do printf '%-20s %s\n' "$s" "$(systemctl is-active "$s")"; done
printf 'agent health         %s\n' "$(curl -fsS --max-time 5 http://127.0.0.1:8787/health 2>/dev/null || echo 'not answering')"
if [ "$(systemctl is-active caddy)" = active ] && [ "$(systemctl is-active cloudpilot-agent)" = active ]; then
  echo "CloudPilot setup: OK"
else
  echo "CloudPilot setup: NOT READY"
  journalctl -u caddy -n 8 --no-pager 2>/dev/null
  journalctl -u cloudpilot-agent -n 8 --no-pager 2>/dev/null
fi
