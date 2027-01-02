# Telegram host alerts

The host alerter sends VPS health alerts and a daily report to a Telegram chat. It runs from the
`airstack/cron` plugin (`host_alerter`, `host_alerter_report`). The daily report includes a
Security section ([HOST-SECURITY.md](HOST-SECURITY.md)).

## 1. Create a bot

1. Message [@BotFather](https://t.me/BotFather) in Telegram.
2. Send `/newbot`.
3. Choose a display name and a username that ends in `bot`.
4. BotFather replies with the **bot token** (`<digits>:<35 characters>`). Treat it as a secret.

A bot has one active token. Revoking it in BotFather breaks every place that uses the old one.

## 2. Get the chat ID

**Direct messages (simplest):**

1. Send any message to your bot.
2. Open `https://api.telegram.org/bot<TOKEN>/getUpdates` in a browser.
3. Find `"chat":{"id":123456789}`. That number is the chat ID.

**Group chat:**

1. Add the bot to a group.
2. Send a slash command in the group (for example `/start`). Bots have privacy mode on by default and
   see only slash commands in groups.
3. Check `getUpdates` as above. A group chat ID is negative (for example `-1001234567890`).

If slash commands do not show up, message `@BotFather`, send `/setprivacy`, pick the bot, choose
`Disable`, then remove and re-add the bot to the group.

## 3. Configure

Put both values in the machine's secrets file and reference them from the cron config with
`${NAME}` (the token never goes into a committed file):

```yaml
plugins:
  airstack/cron:
    reportTitle: "📊 VPS web-1"     # optional: first line of reports and alerts (default "📊 <hostname>")
    reportFull: true                # optional: list every check + a Details block (default: one summary line)
    crons:
      host_alerter:
        schedule: "*/15 * * * *"
        env:
          TELEGRAM_BOT_TOKEN: ${HOSTALERT_TELEGRAM_BOT_TOKEN}
          TELEGRAM_CHAT_ID: ${HOSTALERT_TELEGRAM_CHAT_ID}
      host_alerter_report:
        schedule: "9:30 AM"
        script: host_alerter.sh --report
        env:
          TELEGRAM_BOT_TOKEN: ${HOSTALERT_TELEGRAM_BOT_TOKEN}
          TELEGRAM_CHAT_ID: ${HOSTALERT_TELEGRAM_CHAT_ID}
```

On the VPS, cron `env:` values are written to root-owned `crons/env.d/*.env` files (mode 600),
never to `/etc/cron.d`.

`reportTitle` helps when several machines report to one chat: give each machine its own emoji and
label. It goes to every `host_` cron; a cron that sets `REPORT_TITLE` in its own `env:` keeps that.

## Watchdog

The alerter cannot report its own failure. A bad `crons/.env` stops it, and then no alert comes.
`host_watchdog` is a second, small cron that watches the alerter. Add it like the other host crons:

```yaml
      host_watchdog:
        schedule: "*/30 * * * *"
        env:
          TELEGRAM_BOT_TOKEN: ${HOSTALERT_TELEGRAM_BOT_TOKEN}
          TELEGRAM_CHAT_ID: ${HOSTALERT_TELEGRAM_CHAT_ID}
```

- It does not read `crons/.env`, and it does not use the alerter's scripts. It reads only its own
  env file.
- It alerts when `health.json` is older than 45 minutes (the 15-minute alerter did not run).
- It alerts when the last daily report that Telegram accepted is older than 26 hours. The report
  writes `<state dir>/host-health/report-sent-ok` after Telegram answers ok.
- It sends one message per problem and one recovery message.
- The message names the file, its age, and the alerter log to read next.
- Env knobs: `WATCHDOG_HEALTH_MAX_MIN` (45) and `WATCHDOG_REPORT_MAX_HOURS` (26). `0` turns a check off.
  Set `WATCHDOG_REPORT_MAX_HOURS: "0"` when the machine has no `host_alerter_report` cron. Deploy
  warns when you forget.
- A recovery message names the check that is ok again, and any check that is still not ok.
- curl reads the Telegram URL from stdin, so the bot token does not show in `ps`.

### Outside heartbeat (optional)

A watchdog on the machine cannot report when the machine or cron is down. For that, use an outside
service (healthchecks.io style). Set its ping URL:

```yaml
  airstack/cron:
    heartbeatUrl: ${HOST_HEARTBEAT_URL}   # optional; needs the host_watchdog cron
```

The watchdog sends a GET to this URL on each run. The service alerts when the pings stop. There is
no heartbeat unless you set the URL.

## How alerts work

`host_alerter` runs every 15 minutes and checks disk, memory, load, Docker and container health.
It sends a message only when the state changes, and a recovery message when all checks pass again.
Alert texts hold no live number (memory names a range, "about 90-95%"), so a value that moves a
little does not send a new message. When Telegram does not accept an alert, the next run sends it
again. While the disk is full, the same alert can come on each run, because the alerter cannot save
that it was sent.

Knobs in the cron's `env:` (set them on both `host_alerter` and `host_alerter_report`):

| Key | Default | Meaning |
|---|---|---|
| `DISK_THRESHOLD` | `85` | Alert when `/` is more than this % used. |
| `DISK_FREE_MIN_GB` | `0` (off) | Alert when `/` has less than this many GB free. |
| `MEMORY_THRESHOLD` | `90` | Alert when more than this % of memory is in use. |
| `SWAP_ACTIVITY_MB` | `0` (off) | Alert when the machine moves more than this many MB per minute to or from swap (measured between two runs). This means memory is short now. A swap that is only full is no alert: Linux keeps old idle pages there while memory is free. The daily report shows both. |
| `LOAD_ALERTS` | `true` | `false`: no load-average alert. Use it on busy dev boxes, where high load is normal. The daily report then shows load as a detail line. |

A memory value that moves back and forth across a 5% edge (for example 94% and 96%) still sends a
new message each time.

`host_alerter_report` sends the daily summary.

Both also run the checks of built-in plugins (`airstack machine plugin --checks`), for example
`airstack/pmg` ([PMG.md](PMG.md)) and `airstack/cleanup` ([CLEANUP.md](CLEANUP.md)). The 15-minute run lets a plugin repair what its config allows.
The daily report adds the slower checks. `PLUGIN_CHECKS: "false"` in a cron's `env:` turns this off.
