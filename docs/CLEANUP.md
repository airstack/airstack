# Cleanup tasks (airstack/cleanup)

The built-in plugin `airstack/cleanup` runs your own cleanup commands on a machine. There is one
schedule per machine and a list of tasks. Use it for things that only your projects know how to clean,
for example the git worktrees of coding agents.

`host_cleanup` ([HOST-CLEANUP.md](HOST-CLEANUP.md)) is a different job. It runs as root and cleans
fixed things: Docker images, caches, logs and `/tmp`.

## Config

Machine scope. In `machines/<machine>.yaml`:

```yaml
plugins:
  airstack/cleanup:
    schedule: "0 * * * *"            # look at the tasks every hour
    tasks:
      app-worktrees:
        user: devuser
        dir: /home/devuser/app
        run: just prune-worktrees
        when:
          disk:
            freeBelow: 90GB          # only when / has less than 90 GB free
        timeout: 45m
```

| Key | Meaning |
|---|---|
| `schedule` | When to look at the tasks: a cron expression with numbers, or a daily time such as `"4:00 AM"`. It is in the machine's timezone. Required. |
| `tasks.<name>` | One task. The name has `a-z`, `0-9` and `-`. |
| `user` | The account that runs the command. Required. `root` is refused: a task runs code from a user's folder. Everyone who can change that code runs code as `user`. |
| `dir` | The working directory. Required. When it does not exist, the task is skipped and you get a warning. |
| `run` | The shell command (bash). Required. Exit 0 means success. |
| `when` | Conditions. Optional. Without it, the task runs on every schedule. |
| `timeout` | Time limit: `30s`, `45m`, `2h`. Default `1h`, at most `24h`. |

A `%` or a quote in `run` needs no escape. Do not put a secret in `run`: every account on the machine can
read the manifest.

### when

| Condition | True when |
|---|---|
| `disk.freeBelow: 90GB` | `/` has less than this free. Units: `MB`, `GB`, `TB` (1 GB = 1024 MB, the same as `DISK_FREE_MIN_GB`). |

- All conditions in one `when` must be true.
- An unknown condition is an error. An older airstack on the machine does not run a task with a condition it does not know.
- While the disk stays below the limit, the task runs on every schedule, also when nothing is left to clean. Use a schedule that fits how long the command takes.
- Set `freeBelow` higher than `DISK_FREE_MIN_GB` of `host_alerter`. Then the cleanup starts before the alert.

Later versions can add conditions without a change to old files. These are ideas, **not** supported now:
`disk.freeBelow: 20%`, `disk.path`, `inodes.freeBelow`, `every: 24h`, and a list of `when` blocks
(any one of them is enough).

## How a run works

1. Cron starts `airstack machine plugin airstack/cleanup run`.
2. airstack reads the tasks from the machine manifest (`/etc/airstack/stacks/`, owned by root). Only a deploy changes them.
3. It takes the tasks one by one. It looks at the free space again before each task.
4. The command runs as `user`, as the systemd service `airstack-cleanup`. It has no terminal, and low CPU and disk priority.
5. A task that fails does not stop the next one.

`PATH` is fixed. airstack does not read the user's shell files (`.bashrc`, `.profile`):

`~/.local/share/safedep/pmg/bin`, `~/.local/bin`, `/home/linuxbrew/.linuxbrew/bin`, `/usr/local/bin`, `/usr/bin`, `/bin`

For a tool somewhere else, use its full path or set `PATH` in `run`. For Node.js from nvm, load nvm first:
`run: . ~/.nvm/nvm.sh && just prune-worktrees`

For the user's rootless Docker, set the socket: `run: DOCKER_HOST=unix:///run/user/$(id -u)/docker.sock docker …`

At the time limit, systemd asks every process of the task to stop. After 30 seconds it kills them.
Processes that the command leaves in the background stop when the command ends.

Only one task runs at a time on a machine. A task that is due while another one runs is skipped until the next schedule.
The log is `logs/cleanup.log` in the machine unit, with the output of the commands. `airstack/cron` rotates it.

Ctrl-C on a manual `run` does not stop the task. Use `sudo systemctl stop airstack-cleanup`. That counts as a failed run.
When the log's disk has less than 100 MB free, the output goes to the journal: `journalctl -u airstack-cleanup`.

The task must be safe to run at any time. airstack does not check what the command deletes.

## Commands

On the machine (root, sudo or the `airstack-admin` group):

```sh
airstack machine plugin airstack/cleanup list                # tasks, due or not, last result
airstack machine plugin airstack/cleanup run --dry-run       # which tasks would run now; starts nothing
airstack machine plugin airstack/cleanup run                 # run the tasks that are due
airstack machine plugin airstack/cleanup run app-worktrees --force   # run one now, even when not due
```

`--dry-run` does not start the command, so it cannot show what the command would delete. Use the dry
run of the command itself for that.

## Alerts and the daily report

`host_alerter` and the daily report read the last result of each task:

| Result | Line |
|---|---|
| The last run failed, was stopped, reached its time limit, or its result is unknown | **fail**, until a good run or until the task is not due |
| The last run was good, but `/` is still below the limit | **warn** |
| `dir` does not exist | **warn** |
| The task has a condition that this airstack does not know | **fail** |
| The last run was good | **ok** (daily report only) |

The lines change only after a run (scheduled or by hand), so a disk near the limit does not send a message every 15 minutes.
Results are in `/var/lib/airstack/cleanup/` (root only, mode 700). Deploy warns when the machine has no `host_alerter` cron.
