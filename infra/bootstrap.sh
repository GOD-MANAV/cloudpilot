#!/usr/bin/env bash
# CloudPilot one-shot deploy. Run in Azure Cloud Shell (Bash):
#
#   git clone https://github.com/<you>/cloudpilot.git && cd cloudpilot
#   bash infra/bootstrap.sh
#
# Running it again later is safe: it finds the existing deployment, keeps your keys,
# republishes the control plane, and applies CP_SSH_FROM (an address, or "off") and
# CP_BUDGET_USD if you set them.
#
# Options (env vars): CP_RG, CP_LOCATION, CP_PREFIX, CP_DNS_LABEL, CP_VM_SIZE,
#                     CP_BUDGET_USD, CP_BUDGET_EMAIL, CP_REPO, CP_REF, CP_TZ
set -euo pipefail

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
info() { printf '  \033[36m›\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
die() { printf '  \033[31m✗\033[0m %s\n' "$*" >&2; exit 1; }

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RG="${CP_RG:-cloudpilot-rg}"
PREFIX="${CP_PREFIX:-cloudpilot}"
VM_SIZE="${CP_VM_SIZE:-Standard_B2als_v2}"
BUDGET_USD="${CP_BUDGET_USD:-8}"
BUDGET_EMAIL="${CP_BUDGET_EMAIL:-}"
REPO="${CP_REPO:-$(git -C "$ROOT" remote get-url origin 2>/dev/null || echo '')}"
REF="${CP_REF:-main}"
TZ_ID="${CP_TZ:-India Standard Time}"

bold "CloudPilot bootstrap"
az account show >/dev/null 2>&1 || die "Not logged in. In Cloud Shell this is automatic; elsewhere run: az login"
SUB_NAME=$(az account show --query name -o tsv)
info "Subscription: $SUB_NAME"

# Build the control-plane zip and upload it to the Function app.
publish_control() {
  pushd "$ROOT" >/dev/null
  npm ci --workspace packages/shared --workspace packages/control --include-workspace-root --no-audit --no-fund
  npm run build --workspace packages/shared --workspace packages/control
  local zip
  zip=$(bash packages/control/pack.sh)
  popd >/dev/null
  az functionapp deployment source config-zip -g "$RG" -n "$1" --src "$zip" -o none
}

# ---------------------------------------------------------------- already deployed?
# Re-running must never replace your keys, address or machine. On an existing
# deployment we only update the control plane and apply the options you passed.
if az vm show -g "$RG" -n "${PREFIX}-vm" -o none 2>/dev/null; then
  bold "Found an existing CloudPilot in $RG: updating it (your keys and machine stay as they are)"
  FUNC=$(az functionapp list -g "$RG" --query "[?starts_with(name, '${PREFIX}-ctl-')].name | [0]" -o tsv)
  [[ -n "$FUNC" ]] || die "Couldn't find the control-plane Function app in $RG."

  if [[ -n "${CP_SSH_FROM:-}" ]]; then
    NSG="${PREFIX}-nsg"
    if [[ "$CP_SSH_FROM" == "off" ]]; then
      az network nsg rule delete -g "$RG" --nsg-name "$NSG" -n ssh -o none 2>/dev/null || true
      info "SSH closed."
    elif [[ "$CP_SSH_FROM" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}/[0-9]{1,2}$ ]]; then
      az network nsg rule create -g "$RG" --nsg-name "$NSG" -n ssh --priority 110 --direction Inbound \
        --access Allow --protocol Tcp --source-address-prefixes "$CP_SSH_FROM" --destination-port-ranges 22 -o none
      info "SSH open for $CP_SSH_FROM only. Close it again with CP_SSH_FROM=off."
    else
      die "CP_SSH_FROM must look like 203.0.113.7/32, or be 'off'."
    fi
  fi

  if [[ -n "${CP_BUDGET_USD:-}" ]]; then
    [[ "$CP_BUDGET_USD" =~ ^[0-9]+$ ]] || die "CP_BUDGET_USD must be a whole number of dollars."
    az functionapp config appsettings set -g "$RG" -n "$FUNC" --settings "CP_BUDGET_USD=$CP_BUDGET_USD" -o none
    info "Monthly budget is now \$$CP_BUDGET_USD."
  fi

  bold "Publishing the latest control plane"
  publish_control "$FUNC"
  bold "✅ Updated"
  cat <<EOF
  Your owner key, authenticator and devices are unchanged.
  ▸ Update the software on the machine: start it, then either run  sudo cloudpilot-update
    in the app's Terminal tab (not here: Cloud Shell is a different computer), or run this here:
      az vm run-command invoke -g $RG -n cloudpilot-vm --command-id RunShellScript --scripts cloudpilot-update --query "value[0].message" -o tsv
  ▸ To start over from scratch, delete the resource group first: az group delete -n $RG
EOF
  exit 0
fi

[[ -n "$REPO" ]] || die "Set CP_REPO to the public git URL of your CloudPilot fork."
[[ "$REPO" == https://* ]] || die "CP_REPO must be an https:// git URL the VM can clone (got: $REPO)"

# ---------------------------------------------------------------- region & SKU
bold "1/6 Finding a region your subscription allows"
ALLOWED=$(az policy assignment list --query "[].parameters.listOfAllowedLocations.value[]" -o tsv 2>/dev/null | sort -u || true)
if [[ -n "$ALLOWED" ]]; then
  info "Policy allows: $(echo "$ALLOWED" | tr '\n' ' ')"
else
  info "No region policy found (all regions allowed)."
fi
PREFERRED=("${CP_LOCATION:-}" centralindia southindia eastasia southeastasia uaenorth eastus2 eastus westus2 northeurope westeurope)
LOCATION=""
for loc in "${PREFERRED[@]}"; do
  [[ -z "$loc" ]] && continue
  if [[ -n "$ALLOWED" ]] && ! grep -qx "$loc" <<<"$ALLOWED"; then continue; fi
  ok=$(az vm list-skus -l "$loc" --size "$VM_SIZE" --resource-type virtualMachines \
        --query "[?name=='$VM_SIZE' && length(restrictions)==\`0\`] | length(@)" -o tsv 2>/dev/null || echo 0)
  if [[ "$ok" == "1" ]]; then LOCATION="$loc"; break; fi
  warn "$VM_SIZE not available in $loc"
done
[[ -n "$LOCATION" ]] || die "No allowed region offers $VM_SIZE. Try CP_VM_SIZE=Standard_B2s or set CP_LOCATION."
info "Using $LOCATION / $VM_SIZE"

# ---------------------------------------------------------------- providers
bold "2/6 Registering resource providers (first run only)"
for ns in Microsoft.Compute Microsoft.Network Microsoft.Storage Microsoft.Web Microsoft.DevTestLab Microsoft.Consumption; do
  az provider register -n "$ns" >/dev/null 2>&1 || true
done

# ---------------------------------------------------------------- secrets
bold "3/6 Generating your owner token and SSH key"
OWNER_TOKEN="cp_$(openssl rand -hex 24)"
SIGNING_KEY=$(openssl rand -hex 32)
TOTP_SECRET=$(python3 -c "import base64,os;print(base64.b32encode(os.urandom(20)).decode())")
OWNER_SHA=$(printf '%s' "$OWNER_TOKEN" | sha256sum | cut -d' ' -f1)
SSH_PUB="${HOME}/.ssh/id_ed25519.pub"
[[ -f "$SSH_PUB" ]] || ssh-keygen -t ed25519 -N '' -f "${HOME}/.ssh/id_ed25519" -q
DNS_LABEL="${CP_DNS_LABEL:-${PREFIX}-$(openssl rand -hex 3)}"

# ---------------------------------------------------------------- infra
bold "4/6 Deploying infrastructure (≈5 min)"
az group create -n "$RG" -l "$LOCATION" -o none
OUT=$(az deployment group create -g "$RG" -n cloudpilot \
  --template-file "$ROOT/infra/main.bicep" \
  --parameters location="$LOCATION" prefix="$PREFIX" dnsLabel="$DNS_LABEL" vmSize="$VM_SIZE" \
               sshPublicKey="$(cat "$SSH_PUB")" ownerTokenSha256="$OWNER_SHA" signingKey="$SIGNING_KEY" totpSecret="$TOTP_SECRET" sshAllowFrom="${CP_SSH_FROM:-}" \
               agentRepo="$REPO" agentRef="$REF" budgetUsd="$BUDGET_USD" budgetEmail="$BUDGET_EMAIL" \
               autoShutdownTimeZone="$TZ_ID" \
  --query properties.outputs -o json)
FQDN=$(jq -r .fqdn.value <<<"$OUT")
CONTROL_URL=$(jq -r .controlUrl.value <<<"$OUT")
FUNC=$(jq -r .functionAppName.value <<<"$OUT")

# ---------------------------------------------------------------- control plane code
bold "5/6 Publishing the control plane"
publish_control "$FUNC"

# ---------------------------------------------------------------- your keys
# Shown now, before the long wait: Cloud Shell can close an idle session after ~20 minutes,
# and the keys are never shown again. They're also saved to a private file in your
# Cloud Shell home (your own storage) in case the window closes.
qr() {
  if command -v qrencode >/dev/null; then qrencode -t ansiutf8 "$1";
  elif python3 -c "import qrcode" 2>/dev/null || pip install --user -q qrcode 2>/dev/null; then
    python3 -c "import qrcode,sys; q=qrcode.QRCode(border=1); q.add_data(sys.argv[1]); q.print_ascii(invert=True)" "$1";
  else echo "  (install qrencode to see a QR code)"; fi
}
PAIR_URI="cloudpilot://pair?c=$(jq -rn --arg v "$CONTROL_URL" '$v|@uri')&k=$OWNER_TOKEN"
OTP_URI="otpauth://totp/CloudPilot:$DNS_LABEL?secret=$TOTP_SECRET&issuer=CloudPilot&algorithm=SHA1&digits=6&period=30"

CRED="$HOME/cloudpilot-credentials.txt"
( umask 077; cat >"$CRED" <<EOF
CloudPilot credentials (created $(date -u +%F)). Save them in a password manager, then delete this file: rm $CRED
Control URL       : $CONTROL_URL
Machine           : https://$FQDN
Owner key         : $OWNER_TOKEN
Authenticator key : $TOTP_SECRET
Authenticator URI : $OTP_URI
Pairing URI       : $PAIR_URI
EOF
)

bold "✅ Azure is set up. Your keys (shown once; also saved to $CRED)"
cat <<EOF
  Control URL : $CONTROL_URL
  Machine     : https://$FQDN
  SSH         : closed by default (re-run with CP_SSH_FROM=<your-ip>/32 to open it); use the app's terminal

EOF
bold "Step A — add CloudPilot to your authenticator app (Google Authenticator, Aegis, 1Password…)"
qr "$OTP_URI"
echo "  Manual key: $TOTP_SECRET"
echo
bold "Step B — in the CloudPilot app tap 'Pair this phone' and scan:"
qr "$PAIR_URI"
cat <<EOF

  Owner key (keep it in a password manager):
  $OWNER_TOKEN

  ▸ Signing in = owner key (from the QR) + the 6-digit code from your authenticator.
  ▸ Each phone/browser gets its own session you can revoke under AI access → Devices.
  ▸ Lost this window? Run: cat $CRED   (then delete it once saved: rm $CRED)
    If your Cloud Shell is "ephemeral" (no storage), that file is gone when the session ends: save the key now.

EOF

# ---------------------------------------------------------------- first boot
bold "6/6 Waiting for the machine's first-time setup (usually 10–25 min; you can pair your phone meanwhile)"
UP=0
for _ in $(seq 1 210); do
  if curl -fsS --max-time 10 "https://$FQDN/health" >/dev/null 2>&1; then UP=1; info "CloudPilot is answering."; break; fi
  sleep 10
done
if [[ "$UP" == 1 ]]; then
  info "Letting the last setup steps finish…"
  az vm run-command invoke -g "$RG" -n "${PREFIX}-vm" --command-id RunShellScript \
    --scripts "cloud-init status --wait >/dev/null; cloud-init status" --query "value[0].message" -o tsv 2>/dev/null | grep -i "status" || true
  # Nothing should run (or cost credit) until you ask for it.
  az vm deallocate -g "$RG" -n "${PREFIX}-vm" --no-wait -o none
  bold "✅ CloudPilot is ready and the machine is now OFF. Start it from the app whenever you need it (about a minute)."
else
  warn "The machine didn't answer within 35 minutes. Your keys above are still valid; nothing needs redeploying yet."
  warn "Check what first-time setup is doing (takes about a minute):"
  echo "    az vm run-command invoke -g $RG -n ${PREFIX}-vm --command-id RunShellScript --query 'value[0].message' -o tsv \\"
  echo "      --scripts 'cloud-init status --long; systemctl is-active cloudpilot-agent caddy; journalctl -u cloudpilot-agent -n 30 --no-pager; tail -n 40 /var/log/cloudpilot-setup.log'"
fi
