#!/bin/bash
set -euo pipefail
# harden.sh — UFW, SSH hardening, swap, fail2ban, sysctl, unattended-upgrades.
# From: Playbook 02, steps 2.3, 2.4, 2.5
#
# Two-phase operation:
#   Phase 1 (default): Sets up the hardened SSH port next to the bootstrap port, configures
#     all security. The bootstrap port stays open as a safety net.
#   Phase 2 (FINALIZE=true): Closes the bootstrap port, restricts AllowUsers.
#
# Required env:
#   SSH_PORT             Current SSH port (default: 22)
#   SSH_HARDENED_PORT    Target hardened SSH port
#   SUDO_USER            Admin user for AllowUsers (default: admin)
#
# Optional env:
#   SSH_CURRENT_USER     Current SSH user to keep during transition (default: root)
#   SWAP_SIZE            Swap file size from host.swap (8G, 512M), or none. Empty = no swap file.
#   FINALIZE             If "true", run phase 2 (close the bootstrap port)
#   SSH_BOOTSTRAP_PORT   Port of the fresh machine (default: 22)
#   SSH_EXPOSE           host.ssh.expose. tailscale = when lockdown already closed the public SSH port,
#                        keep it closed (a re-run must not undo the lockdown). harden never closes it.
#
# Output: SETUP_HARDEN_OK or SETUP_HARDEN_FINALIZE_OK

CURRENT_STEP=""
trap 'if [ $? -ne 0 ]; then echo "FAILED during: ${CURRENT_STEP:-unknown step}" >&2; fi' EXIT

SSH_PORT="${SSH_PORT:-22}"
BOOT_PORT="${SSH_BOOTSTRAP_PORT:-22}"   # the port a fresh machine answers on (host.ssh.bootstrapPort)
SUDO_USER="${SUDO_USER:-admin}"
SSH_CURRENT_USER="${SSH_CURRENT_USER:-root}"
SWAP_SIZE="${SWAP_SIZE:-}"   # host.swap: no default, so an airstack update never changes it
FINALIZE="${FINALIZE:-false}"

if [ -z "${SSH_HARDENED_PORT:-}" ]; then
  echo "ERROR: SSH_HARDENED_PORT is required" >&2
  exit 1
fi
if [ -n "$SWAP_SIZE" ] && [ "$SWAP_SIZE" != "none" ] && ! printf '%s' "$SWAP_SIZE" | grep -Eq '^[1-9][0-9]*[MG]$'; then
  echo "ERROR: SWAP_SIZE '${SWAP_SIZE}' is not a size such as 8G or 512M, or none" >&2
  exit 1
fi

# ── Phase 2: Finalize ───────────────────────────────────────────────────────

if [ "${FINALIZE}" = "true" ]; then
  echo "==> Finalizing SSH hardening (closing port ${SSH_BOOTSTRAP_PORT:-22})..."

  # Update socket to hardened port only
  CURRENT_STEP="socket override (finalize)"
  mkdir -p /etc/systemd/system/ssh.socket.d
  cat > /etc/systemd/system/ssh.socket.d/override.conf << EOF
[Socket]
ListenStream=
ListenStream=0.0.0.0:${SSH_HARDENED_PORT}
ListenStream=[::]:${SSH_HARDENED_PORT}
EOF

  # Restrict AllowUsers to admin only
  CURRENT_STEP="SSH AllowUsers (finalize)"
  if [ -f /etc/ssh/sshd_config.d/hardening.conf ]; then
    sed -i "s/^AllowUsers .*/AllowUsers ${SUDO_USER}/" /etc/ssh/sshd_config.d/hardening.conf
  fi

  # Apply
  CURRENT_STEP="restart ssh.socket (finalize)"
  systemctl daemon-reload
  systemctl restart ssh.socket

  # Remove the bootstrap port (default 22) from UFW

  CURRENT_STEP="UFW remove port ${BOOT_PORT}"
  if [ "${BOOT_PORT}" != "${SSH_HARDENED_PORT}" ]; then
    ufw delete allow "${BOOT_PORT}/tcp" 2>/dev/null || true
  fi

  # Verify the bootstrap port is no longer listening
  if ss -tlnH | awk '{print $4}' | grep -qE "[:.]${BOOT_PORT}$"; then
    echo "WARNING: something still listens on port ${BOOT_PORT}" >&2
  else
    echo "  Port ${BOOT_PORT} closed"
  fi

  echo "  AllowUsers restricted to: ${SUDO_USER}"
  echo ""
  echo "SSH hardening finalized."
  echo "SETUP_HARDEN_FINALIZE_OK"
  exit 0
fi

# ── Phase 1: Full hardening, the bootstrap port stays open as a safety net ──────────────────────────

# ── 1. UFW Firewall ─────────────────────────────────────────────────────────

CURRENT_STEP="UFW firewall"
echo "==> Configuring UFW firewall..."

ufw default deny incoming
ufw default allow outgoing

# Only lockdown closes the public SSH port (with its checks and rescue timer). With expose: tailscale,
# harden keeps a box that lockdown already closed closed, and otherwise adds the public rules as usual.
locked_to_tailnet() {
  [ "${SSH_EXPOSE:-public}" = tailscale ] || return 1
  st=$(ufw status 2>/dev/null) || return 1
  printf '%s\n' "$st" | grep -qE "^${SSH_HARDENED_PORT}/tcp[[:space:]]+on tailscale0[[:space:]]+ALLOW" || return 1
  ! printf '%s\n' "$st" | grep -qE "^${SSH_HARDENED_PORT}/tcp([[:space:]]+\(v6\))?[[:space:]]+(ALLOW|LIMIT)"
}
if locked_to_tailnet; then
  ufw --force enable
  echo "  UFW active: SSH port ${SSH_HARDENED_PORT} stays on tailscale0 only (closed by lockdown; host.ssh.expose: tailscale)"
else
  # Keep the bootstrap port during the transition, and add the hardened port
  ufw allow "${BOOT_PORT}/tcp"
  ufw allow "${SSH_HARDENED_PORT}/tcp"

  # Enable (--force skips interactive prompt)
  ufw --force enable

  echo "  UFW active: ports ${BOOT_PORT} and ${SSH_HARDENED_PORT} allowed"
fi

# ── 2. SSH Hardening ────────────────────────────────────────────────────────

CURRENT_STEP="SSH config backup"
echo "==> Configuring SSH hardening..."

# Backup original if not already backed up
if [ ! -f /etc/ssh/sshd_config.backup ]; then
  cp /etc/ssh/sshd_config /etc/ssh/sshd_config.backup
fi

# Write hardened SSH config
CURRENT_STEP="SSH hardening.conf"
cat > /etc/ssh/sshd_config.d/hardening.conf << EOF
# Hardened SSH config — generated by vps-setup harden
Port ${SSH_HARDENED_PORT}

# Disable root login
PermitRootLogin no

# Key-only authentication
PasswordAuthentication no
ChallengeResponseAuthentication no
KbdInteractiveAuthentication no

# Required on Ubuntu for proper auth
UsePAM yes

# Allow admin + current user during transition (finalized later)
AllowUsers ${SUDO_USER} ${SSH_CURRENT_USER}

# Connection limits
MaxAuthTries 3
MaxSessions 3
LoginGraceTime 30

# Disable unused features
X11Forwarding no
AllowTcpForwarding no
AllowAgentForwarding no
PermitEmptyPasswords no
PermitUserEnvironment no

# Strong algorithms only
KexAlgorithms sntrup761x25519-sha512@openssh.com,curve25519-sha256@libssh.org,diffie-hellman-group16-sha512
Ciphers chacha20-poly1305@openssh.com,aes256-gcm@openssh.com
MACs hmac-sha2-512-etm@openssh.com,hmac-sha2-256-etm@openssh.com
EOF

# Systemd socket override — listen on BOTH ports during transition.
# List each port once: systemd cannot bind one address twice ("Address already in use"),
# so a hardened port equal to the bootstrap port would take sshd down.
CURRENT_STEP="SSH socket override"
mkdir -p /etc/systemd/system/ssh.socket.d
{
  printf '[Socket]\nListenStream=\n'
  printf 'ListenStream=0.0.0.0:%s\nListenStream=[::]:%s\n' "${BOOT_PORT}" "${BOOT_PORT}"
  if [ "${SSH_HARDENED_PORT}" != "${BOOT_PORT}" ]; then
    printf 'ListenStream=0.0.0.0:%s\nListenStream=[::]:%s\n' "${SSH_HARDENED_PORT}" "${SSH_HARDENED_PORT}"
  fi
} > /etc/systemd/system/ssh.socket.d/override.conf

# Validate config before applying
CURRENT_STEP="SSH config validation"
if ! sshd -t; then
  echo "ERROR: sshd -t rejected the new SSH config. Removing the new config..." >&2
  rm -f /etc/ssh/sshd_config.d/hardening.conf
  rm -rf /etc/systemd/system/ssh.socket.d
  echo "The old SSH config is back in use. Fix the problem, then run harden again." >&2
  exit 1
fi
echo "  SSH config validated"

# Apply — ONLY restart socket, NEVER ssh.service
CURRENT_STEP="restart ssh.socket"
systemctl daemon-reload
systemctl restart ssh.socket

# Verify hardened port is listening
CURRENT_STEP="verify SSH ports"
if ! ss -tlnp | grep -q ":${SSH_HARDENED_PORT} "; then
  echo "ERROR: SSH does not listen on port ${SSH_HARDENED_PORT} after the restart" >&2
  exit 1
fi
echo "  SSH listening on ports ${BOOT_PORT} and ${SSH_HARDENED_PORT}"

# ── 3. Swap ─────────────────────────────────────────────────────────────────

CURRENT_STEP="swap configuration (${SWAP_SIZE:-not set})"
echo "==> Configuring swap (${SWAP_SIZE:-host.swap not set})..."

if swapon --show --noheadings | grep -q .; then
  # Any active swap (our /swapfile, zram, a swap partition) is enough.
  # It is never resized: change it by hand.
  echo "  Swap already active ($(swapon --show --noheadings | awk '{print $1 " " $3}' | paste -sd, -)), skipping creation"
elif [ -z "$SWAP_SIZE" ]; then
  echo "  WARNING: host.swap is not set in the machine file; no swap file created" >&2
elif [ "$SWAP_SIZE" = "none" ]; then
  echo "  host.swap: none; no swap file created"
else
  fallocate -l "${SWAP_SIZE}" /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  if swapon /swapfile; then
    # Persist across reboots
    grep -q '/swapfile' /etc/fstab || \
      echo '/swapfile none swap sw 0 0' >> /etc/fstab
  else
    # e.g. btrfs or container-backed root filesystems refuse swapfiles: not fatal.
    echo "  WARNING: swapon /swapfile failed (filesystem does not support swapfiles); continuing without swap" >&2
    rm -f /swapfile
  fi
fi

# Low swappiness: prefer RAM, only swap under pressure
sysctl -w vm.swappiness=10 > /dev/null
echo 'vm.swappiness=10' > /etc/sysctl.d/99-swap.conf

if swapon --show --noheadings | grep -q .; then
  echo "  Swap: $(swapon --show --noheadings | awk '{print $1 " " $3}' | paste -sd, -)"
elif [ -n "$SWAP_SIZE" ] && [ "$SWAP_SIZE" != "none" ]; then
  echo "  WARNING: no swap active" >&2
fi

# ── 4. Fail2ban ──────────────────────────────────────────────────────────────

CURRENT_STEP="fail2ban (port ${SSH_HARDENED_PORT})"
echo "==> Configuring fail2ban (SSH port ${SSH_HARDENED_PORT})..."

cat > /etc/fail2ban/jail.local << EOF
[DEFAULT]
bantime = 1h
findtime = 10m
maxretry = 5
backend = systemd

[sshd]
enabled = true
port = ${SSH_HARDENED_PORT}
filter = sshd
logpath = /var/log/auth.log
maxretry = 3
bantime = 24h
EOF

systemctl enable fail2ban
systemctl restart fail2ban

if ! systemctl is-active --quiet fail2ban; then
  echo "ERROR: fail2ban failed to start" >&2
  exit 1
fi
echo "  fail2ban active, SSH jail on port ${SSH_HARDENED_PORT}"

# ── 5. Unattended Upgrades ──────────────────────────────────────────────────

CURRENT_STEP="unattended-upgrades"
echo "==> Configuring unattended-upgrades..."

apt install -y unattended-upgrades

cat > /etc/apt/apt.conf.d/50unattended-upgrades << 'EOF'
Unattended-Upgrade::Allowed-Origins {
    "${distro_id}:${distro_codename}";
    "${distro_id}:${distro_codename}-security";
    "${distro_id}ESMApps:${distro_codename}-apps-security";
    "${distro_id}ESM:${distro_codename}-infra-security";
};
Unattended-Upgrade::AutoFixInterruptedDpkg "true";
Unattended-Upgrade::Remove-Unused-Kernel-Packages "true";
Unattended-Upgrade::Remove-Unused-Dependencies "true";
Unattended-Upgrade::Automatic-Reboot "false";
EOF

systemctl enable unattended-upgrades
echo "  Unattended security upgrades enabled"

# ── 6. Kernel Hardening (sysctl) ────────────────────────────────────────────

CURRENT_STEP="kernel hardening (sysctl)"
echo "==> Applying kernel hardening..."

cat > /etc/sysctl.d/99-security.conf << 'EOF'
# IP Spoofing protection
net.ipv4.conf.all.rp_filter = 1
net.ipv4.conf.default.rp_filter = 1

# Ignore ICMP broadcast requests
net.ipv4.icmp_echo_ignore_broadcasts = 1

# Disable source packet routing
net.ipv4.conf.all.accept_source_route = 0
net.ipv4.conf.default.accept_source_route = 0

# Ignore send redirects
net.ipv4.conf.all.send_redirects = 0
net.ipv4.conf.default.send_redirects = 0

# Block SYN attacks
net.ipv4.tcp_syncookies = 1
net.ipv4.tcp_max_syn_backlog = 2048
net.ipv4.tcp_synack_retries = 2

# Log Martians
net.ipv4.conf.all.log_martians = 1

# Ignore ICMP redirects
net.ipv4.conf.all.accept_redirects = 0
net.ipv4.conf.default.accept_redirects = 0

# Enable ASLR
kernel.randomize_va_space = 2

# Restrict dmesg access
kernel.dmesg_restrict = 1

# Restrict kernel pointer access
kernel.kptr_restrict = 2
EOF

# Some keys are refused on shared-kernel VMs/containers (e.g. kernel.dmesg_restrict under OrbStack
# or LXC): warn; the check below still fails if the networking keys did not apply.
if ! sysctl -p /etc/sysctl.d/99-security.conf; then
  echo "  WARNING: the kernel refused some parameters. This is common on container VPSes that share a kernel. See the lines above." >&2
fi

if [ "$(sysctl -n net.ipv4.tcp_syncookies)" != "1" ]; then
  echo "ERROR: Kernel sysctl parameters not applied" >&2
  exit 1
fi
echo "  Kernel parameters applied"

# ── Done ─────────────────────────────────────────────────────────────────────

CURRENT_STEP=""
echo ""
echo "System hardening complete."
echo ""
echo "IMPORTANT: from your own computer, test SSH on the new port:"
echo "  ssh -i <key> -p ${SSH_HARDENED_PORT} ${SUDO_USER}@<vps-ip>"
echo ""
echo "If it works, set host.ssh.user: ${SUDO_USER} and host.ssh.port: ${SSH_HARDENED_PORT} in the machine file."
echo "Then run: airstack deploy <machine> --install --step harden --finalize"
echo ""
echo "SETUP_HARDEN_OK"
