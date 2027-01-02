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
| `schedule` | When to look at the tasks: a cron expression, or a daily time such as `"4:00 AM"`. Required. |
| `tasks.<name>` | One task. The name has `a-z`, `0-9` and `-`. |
| `user` | The account that runs the command. Required. `root` is refused: a task runs code from a user's folder. |
| `dir` | The working directory. Required. When it does not exist, the task is skipped. |
| `run` | The shell command (bash). Required. Exit 0 means success. |
| `when` | Conditions. Optional. Without it, the task runs on every schedule. |
| `timeout` | Time limit: `30s`, `45m`, `2h`. Default `1h`, at most `24h`. |

A `%` or a quote in `run` needs no escape for cron. The secrets file is not loaded for a task.

### when

| Condition | True when |
|---|---|
| `disk.freeBelow: 90GB` | `/` has less than this free. Units: `MB`, `GB`, `TB` (1 GB = 1024 MB, the same as `DISK_FREE_MIN_GB`). |

- All conditions in one `when` must be true.
- An unknown condition is an error. airstack never ignores one.
- Set `freeBelow` higher than `DISK_FREE_MIN_GB` of `host_alerter`. Then the cleanup starts before the alert.

Later versions can add conditions without a change to old files. These are ideas, **not** supported now:
`disk.freeBelow: 20%`, `disk.path`, `inodes.freeBelow`, `every: 24h`, and a list of `when` blocks
(any one of them is enough).

## How a run works

1. Cron starts `airstack machine plugin airstack/cleanup run`.
2. airstack reads the tasks from the machine manifest (`/etc/airstack/stacks/`, owned by root). Only a deploy changes them.
3. It takes the tasks one by one. It looks at the free space again before each task.
4. The command runs as `user`, through that user's login shell, so Homebrew tools are on `PATH`. It has low CPU and disk priority.
5. A task that fails does not stop the next one.

Only one task runs at a time on a machine. When a run is still busy at the next schedule, that run skips its tasks.
The log is `logs/cleanup.log` in the machine unit, with the output of the commands.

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
| The last run failed or reached its time limit | **fail**, until a good run |
| The last run was good, but `/` was and is below the limit | **warn** |
| The last run was good | **ok** (daily report only) |

Results are in `/var/lib/airstack/cleanup/` (root only, mode 700). Deploy warns when the machine has no `host_alerter` cron.
