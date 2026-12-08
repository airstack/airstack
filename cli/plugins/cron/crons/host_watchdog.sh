#!/bin/sh
# host_watchdog.sh — alerts when the host alerter stops running (issue #21).
#
# It shares nothing with the alerter except the Telegram settings. It does not source crons/.env,
# and it does not use plugins/cron/ (lib/, host-status/). So a bad crons/.env or a broken alerter
# cannot stop it. Cron gives it only its own env file (crons/env.d/<project>_host_watchdog.env).
#
# Checks:
#   health.json (written by every 15-minute host_alerter run) is older than WATCHDOG_HEALTH_MAX_MIN
#   report-sent-ok (written after Telegram accepts the daily report) is older than
#     WATCHDOG_REPORT_MAX_HOURS
# A missing file counts from the first watchdog run, so a new machine gets time to write it.
# One message per incident, and one recovery message. State: <state dir>/host-health/watchdog-state.
#
# Env (from the cron's env: block):
#   TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID   where to send (without them: log line only)
#   REPORT_TITLE                           first word of the message (default: hostname)
#   WATCHDOG_HEALTH_MAX_MIN (45)           0 = do not check health.json
#   WATCHDOG_REPORT_MAX_HOURS (26)         0 = do not check the daily report
#   HEARTBEAT_URL                          optional: GET this URL on each run (outside heartbeat)
#   STATE_DIR, INSTALL_DIR                 tests only: default from this script's location
#
# POSIX sh: runs on Linux (dash) and in the tests on macOS.
set -u

INSTALL_DIR="${INSTALL_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
STATE_DIR="${STATE_DIR:-${INSTALL_DIR}/.stack-state}"
HEALTH_DIR="${STATE_DIR}/host-health"
HEALTH_FILE="${HEALTH_DIR}/health.json"
REPORT_FILE="${HEALTH_DIR}/report-sent-ok"
STATE_FILE="${HEALTH_DIR}/watchdog-state"
SINCE_FILE="${HEALTH_DIR}/watchdog-since"
ALERTER_LOG="${INSTALL_DIR}/logs/host_alerter.log"
HEALTH_MAX_MIN="${WATCHDOG_HEALTH_MAX_MIN:-45}"
REPORT_MAX_HOURS="${WATCHDOG_REPORT_MAX_HOURS:-26}"

now=$(date +%s)
mkdir -p "$HEALTH_DIR" || { echo "$(date): fail: cannot create $HEALTH_DIR"; exit 2; }
[ -f "$SINCE_FILE" ] || echo "$now" > "$SINCE_FILE"
since=$(cat "$SINCE_FILE" 2>/dev/null)
case "$since" in ''|*[!0-9]*) since=$now ;; esac

# mtime FILE -> seconds since the epoch (Linux stat, then BSD stat).
mtime() { stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null; }

# age_of FILE -> seconds. A missing file counts from the first watchdog run.
age_of() {
  if [ -f "$1" ]; then t=$(mtime "$1"); else t=$since; fi
  case "$t" in ''|*[!0-9]*) t=$since ;; esac
  echo $(( now - t ))
}

# human SECONDS -> "2 h 5 min" / "40 min"
human() {
  h=$(( $1 / 3600 )); m=$(( $1 % 3600 / 60 ))
  if [ "$h" -gt 0 ]; then echo "${h} h ${m} min"; else echo "${m} min"; fi
}

problems=""   # message lines
keys=""       # what is wrong (no ages): the state, so a growing age does not send again

if [ "$HEALTH_MAX_MIN" -gt 0 ]; then
  age=$(age_of "$HEALTH_FILE")
  if [ "$age" -gt $(( HEALTH_MAX_MIN * 60 )) ]; then
    if [ -f "$HEALTH_FILE" ]; then what="is $(human "$age") old"; else what="is missing ($(human "$age") since the first watchdog run)"; fi
    problems="${problems}- ${HEALTH_FILE} ${what} (limit ${HEALTH_MAX_MIN} min). The 15-minute host alerter does not run.
"
    keys="${keys}health "
  fi
fi

if [ "$REPORT_MAX_HOURS" -gt 0 ]; then
  age=$(age_of "$REPORT_FILE")
  if [ "$age" -gt $(( REPORT_MAX_HOURS * 3600 )) ]; then
    if [ -f "$REPORT_FILE" ]; then what="was $(human "$age") ago"; else what="is not recorded ($(human "$age") since the first watchdog run)"; fi
    problems="${problems}- The last daily report sent ok ${what} (limit ${REPORT_MAX_HOURS} h). File: ${REPORT_FILE}
"
    keys="${keys}report "
  fi
fi

# Outside heartbeat: proves this machine and its cron run. Best effort.
if [ -n "${HEARTBEAT_URL:-}" ]; then
  curl -fsS -m 10 -o /dev/null "$HEARTBEAT_URL" 2>/dev/null || echo "$(date): warn: heartbeat GET failed"
fi

previous=$(cat "$STATE_FILE" 2>/dev/null || true)
[ "$keys" = "$previous" ] && exit 0

title="${REPORT_TITLE:-$(hostname)}"
if [ -n "$keys" ]; then
  message="${title}: Watchdog alert
${problems}-> Look at ${ALERTER_LOG}
-> Then run: sudo airstack doctor (it tests the cron env files)"
else
  message="${title}: Watchdog recovery: the host alerter runs again."
fi

if [ -z "${TELEGRAM_BOT_TOKEN:-}" ] || [ -z "${TELEGRAM_CHAT_ID:-}" ]; then
  echo "$(date): warn: no TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID, so no message was sent"
  printf '%s\n' "$message"
  exit 1
fi

response=$(curl -s -m 30 "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage" \
  --data-urlencode "chat_id=${TELEGRAM_CHAT_ID}" --data-urlencode "text=${message}")
case "$response" in
  *'"ok":true'*)
    printf '%s' "$keys" > "$STATE_FILE"
    echo "$(date): ok: sent: $(printf '%s' "$message" | head -n 2 | tail -n 1)"
    ;;
  *)
    # The state stays as it was, so the next run tries again.
    echo "$(date): fail: Telegram send failed"
    exit 2
    ;;
esac
exit 0
