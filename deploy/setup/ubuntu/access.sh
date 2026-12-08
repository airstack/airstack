#!/bin/bash
# access.sh — apply login access settings (airstack fleet access <machine> [--apply]). Runs as root.
#
# Every change can lock you out, so the script:
#   1. backs up each file it may touch, and the SSH admin's password state
#   2. starts a rollback timer (ROLLBACK_SECONDS): it restores the backup unless the controller
#      stops the timer after it has proven that a NEW SSH connection and sudo still work
#   3. checks sudoers (visudo -c) and sshd (sshd -t) before it reloads sshd; on any error it
#      restores the backup at once
#
# Input (environment; no secrets):
#   PLAN_ONLY=true|false      true = print what would change, change nothing
#   RUN_ID                    backup id (timestamp)
#   CONSOLE_KIND              managed | external | none | undeclared   (only "managed" changes anything)
#   CONSOLE_USER CONSOLE_SUDO (password|nopasswd|none) CONSOLE_TTYS ("tty1 ttyS0" or "") CONSOLE_SSH (true|false)
#   RESET_PASSWORD=true|false set the console password even when the user already has one
#   SU_MODE                   wheel | off | ""  ("" = not managed)
#   SSH_USER                  the SSH admin
#   LOCK_SSH_PASSWORD=true|false
#   ROLLBACK_SECONDS          default 300
#   SSH_KEYS_MANAGED=true|false  true = airstack owns the SSH keys of the users in SSH_KEYS
#   SSH_KEYS                  one "user authorized_keys-line" per line (host.ssh.authorizedKeys; public keys)
#   SSH_FORWARD_USERS         space-separated key users that get AllowTcpForwarding local (a key with forward:)
# Input (stdin, first line): the console password (managed console only). Never in argv or env.
#
# Output: lines "ok <text>", "-> <text>", "warn <text>", "fail <text>"; the last line is
# ROLLBACK_UNIT=<unit> (apply), PLAN_DONE (plan) or APPLY_FAILED.
set -uo pipefail
umask 077

PLAN_ONLY="${PLAN_ONLY:-true}"
RUN_ID="${RUN_ID:?RUN_ID not set}"
CONSOLE_KIND="${CONSOLE_KIND:-undeclared}"
CONSOLE_USER="${CONSOLE_USER:-}"
CONSOLE_SUDO="${CONSOLE_SUDO:-none}"
CONSOLE_TTYS="${CONSOLE_TTYS:-}"
CONSOLE_SSH="${CONSOLE_SSH:-false}"
RESET_PASSWORD="${RESET_PASSWORD:-false}"
SU_MODE="${SU_MODE:-}"
SSH_USER="${SSH_USER:?SSH_USER not set}"
LOCK_SSH_PASSWORD="${LOCK_SSH_PASSWORD:-false}"
ROLLBACK_SECONDS="${ROLLBACK_SECONDS:-300}"
SSH_KEYS_MANAGED="${SSH_KEYS_MANAGED:-false}"
SSH_KEYS="${SSH_KEYS:-}"
SSH_FORWARD_USERS="${SSH_FORWARD_USERS:-}"

SUDOERS_FILE=/etc/sudoers.d/airstack-console
SSHD_FILE=/etc/ssh/sshd_config.d/10-airstack-console.conf
ACCESS_CONF=/etc/security/access.conf
PAM_LOGIN=/etc/pam.d/login
PAM_SU=/etc/pam.d/su
# Keys for other users: root-owned, so the user cannot add a key; sshd reads only this file for them.
KEYS_DIR=/etc/airstack/ssh-keys
SSHD_KEYS_FILE=/etc/ssh/sshd_config.d/20-airstack-keys.conf
FILES=("$SUDOERS_FILE" "$SSHD_FILE" "$SSHD_KEYS_FILE" "$ACCESS_CONF" "$PAM_LOGIN" "$PAM_SU")
BK_ROOT=/var/lib/airstack/access-backup
BK="$BK_ROOT/$RUN_ID"
UNIT="airstack-access-rollback-$RUN_ID"
MARK_BEGIN="# >>> airstack console login (airstack fleet access)"
MARK_END="# <<< airstack console login"
SU_TAG="# airstack: su wheel"

PASSWORD=""
if [[ "$CONSOLE_KIND" == managed ]]; then IFS= read -r PASSWORD || true; fi

changes=0
say() { printf '%s\n' "$*"; }
# change DESCRIPTION CMD...: plan mode prints it, apply mode runs it
change() {
  local d="$1"; shift
  changes=$((changes + 1))
  if [[ "$PLAN_ONLY" == true ]]; then say "-> would $d"; return 0; fi
  if "$@"; then say "ok $d"; else say "fail $d"; abort; fi
}

restore_now() { [[ -x "$BK/restore.sh" ]] && "$BK/restore.sh" >/dev/null 2>&1; systemctl stop "$UNIT.timer" >/dev/null 2>&1 || true; }
abort() { say "fail restoring the previous files"; restore_now; say APPLY_FAILED; exit 1; }

# ── 1. Backup + rollback timer (apply only) ──────────────────────────────────
if [[ "$PLAN_ONLY" != true ]]; then
  mkdir -p "$BK/files" && chmod 700 "$BK_ROOT" "$BK" || { say "fail cannot create $BK"; say APPLY_FAILED; exit 1; }
  : >"$BK/absent"
  for f in "${FILES[@]}"; do
    if [[ -e "$f" ]]; then cp -a "$f" "$BK/files/$(printf '%s' "$f" | tr / _)"; else printf '%s\n' "$f" >>"$BK/absent"; fi
  done
  if [[ -d "$KEYS_DIR" ]]; then cp -a "$KEYS_DIR" "$BK/ssh-keys"; fi
  passwd -S "$SSH_USER" 2>/dev/null | awk '{ print $2 }' >"$BK/ssh-user-status"
  cat >"$BK/restore.sh" <<RESTORE
#!/bin/bash
# Written by airstack fleet access ($RUN_ID): put the login files back as they were.
for f in ${FILES[*]}; do
  b="$BK/files/\$(printf '%s' "\$f" | tr / _)"
  if [ -e "\$b" ]; then cp -a "\$b" "\$f"; elif grep -qxF "\$f" "$BK/absent"; then rm -f "\$f"; fi
done
rm -rf "$KEYS_DIR"; if [ -d "$BK/ssh-keys" ]; then cp -a "$BK/ssh-keys" "$KEYS_DIR"; fi
if [ "\$(cat "$BK/ssh-user-status")" = P ] && [ "\$(passwd -S "$SSH_USER" | awk '{ print \$2 }')" = L ]; then usermod -U "$SSH_USER"; fi
systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true
logger -t airstack-access "restored login files from $BK"
RESTORE
  chmod 700 "$BK/restore.sh"
  if ! systemd-run --quiet --unit "$UNIT" --on-active="${ROLLBACK_SECONDS}s" /bin/bash "$BK/restore.sh"; then
    say "fail cannot start the rollback timer (systemd-run)"; say APPLY_FAILED; exit 1
  fi
  say "ok backup in $BK; rollback in ${ROLLBACK_SECONDS}s unless confirmed"
fi

# ── 2. Console user ──────────────────────────────────────────────────────────
write_file() { printf '%s\n' "$2" >"$1.airstack-new" && chmod 440 "$1.airstack-new" && mv "$1.airstack-new" "$1"; }
set_password() { printf '%s:%s\n' "$CONSOLE_USER" "$PASSWORD" | chpasswd; }
remove_keys() { rm -f "$1"/.ssh/authorized_keys "$1"/.ssh/authorized_keys2; }
access_block() {  # rewrite the airstack block in access.conf (empty TTYS = remove it)
  local tmp; tmp=$(mktemp)
  [[ -f "$ACCESS_CONF" ]] && awk -v b="$MARK_BEGIN" -v e="$MARK_END" '$0 == b { skip = 1; next } $0 == e { skip = 0; next } !skip' "$ACCESS_CONF" >"$tmp"
  if [[ -n "$CONSOLE_TTYS" ]]; then printf '%s\n-:%s:ALL EXCEPT %s\n%s\n' "$MARK_BEGIN" "$CONSOLE_USER" "$CONSOLE_TTYS" "$MARK_END" >>"$tmp"; fi
  chmod 644 "$tmp" && mv "$tmp" "$ACCESS_CONF"
}
pam_access_on() {  # enable pam_access for console logins
  if grep -qE '^#[[:space:]]*account[[:space:]]+required[[:space:]]+pam_access\.so' "$PAM_LOGIN"; then
    sed -i -E '0,/^#[[:space:]]*(account[[:space:]]+required[[:space:]]+pam_access\.so.*)$/s//\1/' "$PAM_LOGIN"
  else printf 'account    required   pam_access.so\n' >>"$PAM_LOGIN"; fi
}

if [[ "$CONSOLE_KIND" == managed ]]; then
  [[ -n "$CONSOLE_USER" ]] || { say "fail CONSOLE_USER not set"; [[ "$PLAN_ONLY" == true ]] || abort; exit 1; }
  if ! id "$CONSOLE_USER" >/dev/null 2>&1; then
    change "create the console user $CONSOLE_USER" useradd -m -s /bin/bash "$CONSOLE_USER"
    new_user=true
  else new_user=false; say "ok $CONSOLE_USER exists"; fi
  st=$(passwd -S "$CONSOLE_USER" 2>/dev/null | awk '{ print $2 }')
  if [[ "$new_user" == true || "$st" != P || "$RESET_PASSWORD" == true ]]; then
    [[ -n "$PASSWORD" ]] || { say "fail no console password on stdin"; [[ "$PLAN_ONLY" == true ]] || abort; exit 1; }
    change "set the console password of $CONSOLE_USER" set_password
  else say "ok $CONSOLE_USER has a password (unchanged)"; fi

  home=$(getent passwd "$CONSOLE_USER" | cut -d: -f6); home="${home:-/home/$CONSOLE_USER}"
  if [[ "$CONSOLE_SSH" == false ]]; then
    if [[ -s "$home/.ssh/authorized_keys" || -s "$home/.ssh/authorized_keys2" ]]; then change "remove the SSH keys of $CONSOLE_USER" remove_keys "$home"; fi
    want="DenyUsers $CONSOLE_USER"
    if [[ "$(cat "$SSHD_FILE" 2>/dev/null)" != "$want" ]]; then change "deny SSH logins for $CONSOLE_USER ($SSHD_FILE)" write_file "$SSHD_FILE" "$want"; fi
  elif [[ -e "$SSHD_FILE" ]]; then change "allow SSH logins for $CONSOLE_USER (remove $SSHD_FILE)" rm -f "$SSHD_FILE"
  fi

  case "$CONSOLE_SUDO" in
    password) rule="$CONSOLE_USER ALL=(ALL) ALL" ;;
    nopasswd) rule="$CONSOLE_USER ALL=(ALL) NOPASSWD:ALL" ;;
    *) rule="" ;;
  esac
  if [[ -n "$rule" && "$(cat "$SUDOERS_FILE" 2>/dev/null)" != "$rule" ]]; then change "give $CONSOLE_USER sudo ($CONSOLE_SUDO)" write_file "$SUDOERS_FILE" "$rule"
  elif [[ -z "$rule" && -e "$SUDOERS_FILE" ]]; then change "remove the sudo rule of $CONSOLE_USER" rm -f "$SUDOERS_FILE"; fi

  cur=$(awk -v b="$MARK_BEGIN" -v e="$MARK_END" '$0 == b { on = 1; next } $0 == e { on = 0 } on' "$ACCESS_CONF" 2>/dev/null)
  want_line=""; [[ -n "$CONSOLE_TTYS" ]] && want_line="-:$CONSOLE_USER:ALL EXCEPT $CONSOLE_TTYS"
  if [[ "$cur" != "$want_line" ]]; then
    if [[ -n "$CONSOLE_TTYS" ]]; then change "limit $CONSOLE_USER to console logins on $CONSOLE_TTYS (access.conf)" access_block
    else change "remove the console tty limit (access.conf)" access_block; fi
  fi
  if [[ -n "$CONSOLE_TTYS" ]] && ! grep -qE '^[[:space:]]*account[[:space:]]+[a-z]+[[:space:]]+pam_access\.so' "$PAM_LOGIN"; then
    change "enable pam_access for console logins ($PAM_LOGIN)" pam_access_on
  fi
fi

# ── 3. su ────────────────────────────────────────────────────────────────────
su_wheel_on() { sed -i -E "/^[[:space:]]*auth[[:space:]]+sufficient[[:space:]]+pam_rootok\.so/a auth       required   pam_wheel.so group=sudo  $SU_TAG" "$PAM_SU"; grep -q "$SU_TAG" "$PAM_SU"; }
su_wheel_off() { sed -i "/$SU_TAG/d" "$PAM_SU"; }
if [[ "$SU_MODE" == wheel ]]; then
  if grep -qE '^[[:space:]]*auth[[:space:]]+required[[:space:]]+pam_wheel\.so' "$PAM_SU"; then say "ok su is limited to the sudo group"
  elif grep -qE '^[[:space:]]*auth[[:space:]]+sufficient[[:space:]]+pam_rootok\.so' "$PAM_SU"; then change "limit su to the sudo group (pam_wheel in $PAM_SU)" su_wheel_on
  else say "warn $PAM_SU has no pam_rootok line; not changed (set pam_wheel by hand)"; fi
elif [[ "$SU_MODE" == off ]] && grep -q "$SU_TAG" "$PAM_SU"; then change "remove the su limit (pam_wheel)" su_wheel_off
fi

# ── 3b. SSH keys for other users (host.ssh.authorizedKeys) ───────────────────
key_users=()
fwd_users=()
declare -A key_lines=()
if [[ "$SSH_KEYS_MANAGED" == true ]]; then
  while IFS= read -r l; do
    [[ -n "$l" ]] || continue
    u="${l%% *}"; line="${l#* }"
    if [[ -z "${key_lines[$u]+x}" ]]; then key_users+=("$u"); key_lines[$u]=""; fi
    key_lines[$u]+="$line"$'\n'
  done <<<"$SSH_KEYS"
  for u in "${key_users[@]}"; do
    # Never the SSH admin or root: a Match block would make sshd ignore their own keys (lockout).
    if [[ "$u" == "$SSH_USER" || "$u" == root ]]; then say "fail $u may not have managed keys (it is the SSH admin or root)"; [[ "$PLAN_ONLY" == true ]] || abort; exit 1; fi
    if ! id "$u" >/dev/null 2>&1; then say "fail user $u does not exist (host.ssh.authorizedKeys)"; [[ "$PLAN_ONLY" == true ]] || abort; exit 1; fi
  done
  write_keys() { mkdir -p "$KEYS_DIR" && chmod 755 /etc/airstack "$KEYS_DIR" && printf '%s' "$2" >"$KEYS_DIR/$1.airstack-new" && chmod 644 "$KEYS_DIR/$1.airstack-new" && mv "$KEYS_DIR/$1.airstack-new" "$KEYS_DIR/$1"; }
  for u in "${key_users[@]}"; do
    want="# airstack: SSH keys of $u (host.ssh.authorizedKeys). Root-owned: $u cannot add keys."$'\n'"${key_lines[$u]}"
    if [[ "$(cat "$KEYS_DIR/$u" 2>/dev/null; printf x)" != "${want}x" ]]; then change "write the SSH keys of $u ($KEYS_DIR/$u)" write_keys "$u" "$want"
    else say "ok SSH keys of $u (unchanged)"; fi
  done
  for f in "$KEYS_DIR"/*; do
    [[ -f "$f" ]] || continue
    u="${f##*/}"; [[ "$u" == *.airstack-new ]] && continue
    if [[ -z "${key_lines[$u]+x}" ]]; then change "remove the SSH keys of $u ($KEYS_DIR/$u)" rm -f "$f"; fi
  done
  if (( ${#key_users[@]} > 0 )); then
    want_conf="# airstack: SSH logins for other users (host.ssh.authorizedKeys). AllowUsers lines add up across files."$'\n'"AllowUsers ${key_users[*]}"$'\n'"Match User $(IFS=,; printf '%s' "${key_users[*]}")"$'\n'"    AuthorizedKeysFile $KEYS_DIR/%u"
    fwd_users=()
    for u in $SSH_FORWARD_USERS; do [[ -n "${key_lines[$u]+x}" ]] && fwd_users+=("$u"); done
    # Local forwarding only (ssh -L). Each forward key limits its targets with permitopen=.
    if (( ${#fwd_users[@]} > 0 )); then want_conf+=$'\n'"Match User $(IFS=,; printf '%s' "${fwd_users[*]}")"$'\n'"    AllowTcpForwarding local"; fi
    if [[ "$(cat "$SSHD_KEYS_FILE" 2>/dev/null)" != "$want_conf" ]]; then change "allow SSH logins for ${key_users[*]} with their keys only ($SSHD_KEYS_FILE)" write_file "$SSHD_KEYS_FILE" "$want_conf"; fi
  elif [[ -e "$SSHD_KEYS_FILE" ]]; then change "remove SSH logins for other users ($SSHD_KEYS_FILE)" rm -f "$SSHD_KEYS_FILE"
  fi
fi

# ── 4. SSH admin password ────────────────────────────────────────────────────
if [[ "$LOCK_SSH_PASSWORD" == true ]]; then
  s=$(passwd -S "$SSH_USER" 2>/dev/null | awk '{ print $2 }')
  cst=""; [[ -n "$CONSOLE_USER" ]] && cst=$(passwd -S "$CONSOLE_USER" 2>/dev/null | awk '{ print $2 }')
  if [[ "$s" == L ]]; then say "ok the password of $SSH_USER is locked"
  elif [[ -n "$CONSOLE_USER" && "$cst" != P && "$PLAN_ONLY" != true ]]; then say "warn not locking $SSH_USER: the console user $CONSOLE_USER has no password"
  else change "lock the password of $SSH_USER (SSH keys still work)" passwd -l "$SSH_USER"; fi
fi

# ── 5. Validate + reload ─────────────────────────────────────────────────────
if [[ "$PLAN_ONLY" == true ]]; then
  (( changes == 0 )) && say "ok nothing to change"
  say PLAN_DONE; exit 0
fi
visudo -c -q >/dev/null 2>&1 || { say "fail sudoers check (visudo -c)"; abort; }
sshd -t 2>/dev/null || { say "fail sshd config check (sshd -t)"; abort; }
# The effective config must still let the SSH admin in, and give each key user only the root-owned file.
eff() { sshd -T -C "user=$1,host=localhost,addr=127.0.0.1" 2>/dev/null; }
allow=$(eff "$SSH_USER" | awk 'tolower($1) == "allowusers" { print $2 }')
if [[ -n "$allow" ]] && ! grep -qxF "$SSH_USER" <<<"$allow"; then say "fail sshd would refuse $SSH_USER (AllowUsers)"; abort; fi
for u in "${key_users[@]}"; do
  ak=$(eff "$u" | awk 'tolower($1) == "authorizedkeysfile" { $1 = ""; sub(/^ /, ""); print }')
  [[ "$ak" == "$KEYS_DIR/%u" ]] || { say "fail sshd does not read $KEYS_DIR/%u for $u (got: ${ak:-nothing})"; abort; }
done
for u in "${fwd_users[@]}"; do
  tf=$(eff "$u" | awk 'tolower($1) == "allowtcpforwarding" { print tolower($2) }')
  [[ "$tf" == local ]] || { say "fail sshd does not allow local forwarding for $u (got: ${tf:-nothing})"; abort; }
done
if (( changes > 0 )); then systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || { say "fail cannot reload sshd"; abort; }; fi
say "ROLLBACK_UNIT=$UNIT"
