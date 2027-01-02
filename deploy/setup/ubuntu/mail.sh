#!/bin/bash
set -euo pipefail
# mail.sh — turn off the local mail server and block port 25 in UFW (host.mail: off).
# Ubuntu's cronie package can pull in Postfix, which then listens on every address.
#
# Safe to run again. It removes no package and no queued mail.
# Undo by hand: docs/cli/deploy.md, "Mail".
#
# Output: SETUP_MAIL_OK on success

CURRENT_STEP=""
trap 'if [ $? -ne 0 ]; then echo "FAILED during: ${CURRENT_STEP:-unknown step}" >&2; fi' EXIT

echo "==> Turning off mail servers..."
found=""
for svc in postfix exim4 sendmail; do
  CURRENT_STEP="turn off ${svc}"
  systemctl cat "${svc}.service" >/dev/null 2>&1 || continue
  found=yes
  # A masked service does not start at boot, by hand, or after a package update.
  systemctl disable --now "${svc}.service" >/dev/null 2>&1 || true
  systemctl mask "${svc}.service" >/dev/null
  if systemctl is-active --quiet "${svc}.service"; then
    echo "ERROR: ${svc} still runs" >&2
    exit 1
  fi
  echo "  ${svc}: stopped and masked"
done
[ -n "${found}" ] || echo "  no mail server installed"

echo "==> Blocking port 25..."
CURRENT_STEP="UFW port 25"
# UFW uses the first rule that matches, so the block goes before an older "allow 25" or "allow Postfix".
# It skips a rule that exists, so delete ours first: that moves it to the top.
ufw delete deny in 25/tcp >/dev/null 2>&1 || true
ufw delete reject out 25/tcp >/dev/null 2>&1 || true
ufw prepend deny in 25/tcp comment 'airstack mail off' >/dev/null
ufw prepend reject out 25/tcp comment 'airstack mail off' >/dev/null
echo "  UFW: 25/tcp blocked in and out"
if ! ufw status | grep -q '^Status: active'; then
  echo "  WARNING: UFW is not active, so the rules do nothing yet (airstack deploy <machine> --install --step harden)" >&2
fi

CURRENT_STEP="check port 25"
if ss -tlnH | awk '{print $4}' | grep -qE '[:.]25$'; then
  echo "  WARNING: another program still listens on port 25: sudo ss -tlnp" >&2
fi

CURRENT_STEP=""
echo "SETUP_MAIL_OK"
