#!/usr/bin/env bash
# Makes a new owner key when the old one is lost (for example ~/cloudpilot-credentials.txt is gone).
# Run in Azure Cloud Shell (Bash):
#   curl -fsSL https://raw.githubusercontent.com/GOD-MANAV/cloudpilot/main/infra/reset-owner-key.sh | bash
# The old owner key stops working. Signed-in devices, access links and your authenticator stay as they are.
set -euo pipefail
RG="${CP_RG:-cloudpilot-rg}"
PREFIX="${CP_PREFIX:-cloudpilot}"

FUNC=$(az functionapp list -g "$RG" --query "[?starts_with(name, '${PREFIX}-ctl-')].name | [0]" -o tsv)
[[ -n "$FUNC" ]] || { echo "No CloudPilot control plane found in resource group $RG." >&2; exit 1; }
# Flex Consumption apps don't always fill defaultHostName at the top level.
HOST=$(az functionapp show -g "$RG" -n "$FUNC" --query "defaultHostName || properties.defaultHostName || hostNames[0]" -o tsv 2>/dev/null || true)
[[ "$HOST" == *.* ]] || HOST=$(az resource show -g "$RG" -n "$FUNC" --resource-type Microsoft.Web/sites --query "properties.defaultHostName || properties.hostNames[0]" -o tsv 2>/dev/null || true)
[[ "$HOST" == *.* ]] || { echo "Couldn't read the control plane's address for $FUNC. Nothing was changed." >&2; exit 1; }
CONTROL_URL="https://$HOST/api"

OWNER_TOKEN="cp_$(openssl rand -hex 24)"
OWNER_SHA=$(printf '%s' "$OWNER_TOKEN" | sha256sum | cut -d' ' -f1)
az functionapp config appsettings set -g "$RG" -n "$FUNC" --settings "CP_OWNER_TOKEN_SHA256=$OWNER_SHA" -o none

PAIR_URI="cloudpilot://pair?c=$(jq -rn --arg v "$CONTROL_URL" '$v|@uri')&k=$OWNER_TOKEN"
CRED="$HOME/cloudpilot-credentials.txt"
( umask 077; cat >"$CRED" <<EOF
CloudPilot owner key (reset $(date -u +%F)). Save it in a password manager, then delete this file: rm $CRED
Control URL : $CONTROL_URL
Owner key   : $OWNER_TOKEN
Pairing URI : $PAIR_URI
EOF
)

echo
echo "New owner key set (the control plane restarts; give it about a minute)."
echo "  Control URL : $CONTROL_URL"
echo "  Owner key   : $OWNER_TOKEN"
echo "  Saved to    : $CRED"
echo
echo "In the CloudPilot app tap 'Scan pairing QR' and scan this, then enter your authenticator code:"
if command -v qrencode >/dev/null; then qrencode -t ansiutf8 "$PAIR_URI"
elif python3 -c "import qrcode" 2>/dev/null || pip install --user -q qrcode 2>/dev/null; then
  python3 -c "import qrcode,sys; q=qrcode.QRCode(border=1); q.add_data(sys.argv[1]); q.print_ascii(invert=True)" "$PAIR_URI"
else echo "  (no QR tool here: type the Control URL and Owner key into the app by hand)"; fi
