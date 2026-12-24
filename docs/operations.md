# Operations

## Capacity

Measured on 2026-11-03 on a 4 CPU / 4 GB server. Each task installed dependencies, ran a small test suite and
summarized the code, on Claude Opus 5.5 with medium effort.

| Parallel threads | Completed | Wall time | Peak CPU | Peak memory |
| --- | --- | --- | --- | --- |
| idle | | | 0.03 core | 0.63 GB |
| 2 | 2 of 2 | 42 s | ~0.15 core | 0.67 GB |
| 4 | 4 of 4 | 68 s | ~0.75 core | 1.5 GB |
| 8 | 8 of 8 | 58 s | ~0.75 core | 3.0 GB |

- Memory is the limit: about 300 MB per active thread on small repositories. It is released over several minutes
  after the threads finish (part of it is file cache).
- A repository's own checks can need far more than the agent: one Jest run of a large application took several
  gigabytes within two minutes. Size the server for the heaviest check agents run, or have them run it with fewer
  workers (for Jest, `--maxWorkers=2 --workerIdleMemoryLimit=1GB`) or leave it to CI. See [Memory](#memory).
- Plan for 8 parallel threads on small repositories and 6 on repositories with heavy installs or builds per 4 GB.
- For more parallel work, add another T3 server instead of a bigger one.
- The image has Node.js LTS (with `npm` and `npx`) and Bun, so agents can run the checks of JavaScript and
  TypeScript repositories. Their versions are pinned in `image/Dockerfile` (`NODE_VERSION`, `BUN_VERSION`) and are
  changed by hand; the upstream bump workflow follows only T3 Code and Claude Code.
- `npm install -g` and `bun install -g` write to `$HOME` on the volume, so tools such as `pnpm` survive deploys.
  Agents install any other toolchain they need (Meteor, Go, Python packages) into `$HOME` too. The first thread
  pays the install; later threads reuse it.

## Monitoring

Alert on:

- process memory (RSS) above 85% for 5 minutes (too many parallel threads). Use an RSS metric, not "memory used":
  see [Memory](#memory) for why the usual metric reads high on this server;
- CPU above 90% for 10 minutes;
- disk above 80% (repositories and worktrees). Turn on disk autoresize too, with the account's largest allowed disk
  as the maximum (README step 3), so the disk grows before it fills; the alert then catches a failed grow or a disk
  at the limit;
- the bridge's T3 grant: `GET /v1/t3/status` `expiresAt` within 3 days.

The health check `GET /` covers restarts.

## Memory

The server and every agent command share one container and one memory limit. Kubernetes kills the whole container
when it passes the limit (`memory.oom.group=1`): the T3 server restarts (exit code 137, `OOMKilled`) and every
running thread is interrupted, whichever command used the memory. T3's own protection for this, agent scopes, needs
a systemd user session, which a container does not have (the server logs `Agent scopes are off`).

The image runs `t3-memwatch` beside the server for that reason. It prints one line a minute to the container log:

```text
t3-memwatch: mem=3378/5371MB hard=310MB(5%) anon=276 file=213 shmem=0 kernel_cache=2879 psi=0.00/0.00 oom_kill=0 server=352 agents=0MB/0procs top=t3:352,t3:74
```

| Field | Meaning |
| --- | --- |
| `mem` | What the platform reports as used memory, and the limit. |
| `hard` | The part the kernel cannot free: `mem` without page cache and without `kernel_cache`. Only this part can end in an out-of-memory kill, and the guard acts on it. |
| `kernel_cache` | Directory and inode entries the kernel keeps for files that were read. Scanning a large volume (a search, `du`, `t3-fix-ownership`) adds gigabytes here. The kernel frees it when memory is needed. |
| `psi` | Share of the last 10 seconds that processes waited for memory (some/full). Above zero means agents are slowed down. |
| `oom_kill` | Kernel out-of-memory kills in this container since it started. |
| `server`, `agents` | Memory of the T3 server process, and of everything else (agents and what they run). |

When `hard` is within 20 points of the guard threshold it prints every 10 seconds, with the eight largest processes,
their command lines (credentials hidden) and working directories. Search the logs for `t3-memwatch` to see what
used the memory before a restart.

**The guard.** When `hard` reaches 85% of the limit, `t3-memwatch` stops the command that holds the most memory: the
largest process, its parents up to the agent that ran it, and everything they started. The agent sees its command
end with `Killed` and keeps its session; the server and the other threads keep running. The command's own error
output gets a line that says why (`t3-memwatch: stopped this command: …`), so the agent can run it with fewer
workers instead of repeating it. The container log gets `t3-memwatch: guard: stopping …` with the command. It never
stops T3's own processes; if the server itself holds the memory, it logs that and leaves the rest alone.

Without the guard a restart often repeats: T3 resumes the interrupted turn, the agent finds its test run gone and
starts it again. On 2026-12-09 one Jest run restarted the server three times in five minutes that way.

| Variable | Default | Effect |
| --- | --- | --- |
| `T3_MEMWATCH` | `on` | `off` starts neither the log nor the guard. |
| `T3_MEMGUARD` | `on` | `off` keeps the log and never stops a command. |
| `T3_MEMGUARD_PERCENT` | `85` | Share of the limit at which the guard acts. |
| `T3_MEMWATCH_INTERVAL` | `60` | Seconds between log lines while memory is calm. |

A command that takes memory faster than the guard reads it (about 15% of the limit within two seconds) still ends in
a container restart. Give the server more memory, or run fewer heavy jobs in parallel.

## Disk

Worktrees take almost all of the volume. Each thread T3 starts in a worktree gets its own checkout, with its own
`node_modules` and build output, and T3 leaves storage cleanup **off** by default: it never deletes a worktree, a
browser capture or a rotated log unless someone turns cleanup on. A server that runs scheduled tasks or bridge threads
creates worktrees every day, so its disk only grows. One team server created about 27 worktrees a day (about 75 MB
each); its worktrees reached 50 GB and the disk autoresize took it from 30 GB to 100 GB in two weeks.

The image therefore ships a T3 [managed policy](https://github.com/pingdotgg/t3code/blob/main/docs/user/managed-policy.md)
at `/etc/t3code/policy.json` (source: `image/policy.json`) that turns cleanup on. It only sets defaults and locks
nothing, so anyone can change a value in **Settings → Worktrees → Cleanup** in the T3 app, or per project. A value
saved in Settings wins over the policy.

| Rule | Default from the image |
| --- | --- |
| Remove a worktree this many days after its thread settles | 2 |
| Remove a worktree inactive for | 14 days |
| Remove a worktree when its pull request is merged | on |
| Remove a worktree when its last thread is deleted | on |
| Remove a settled or archived thread's worktree that has no commits beyond the default branch | on |
| Keep a worktree with | uncommitted changes (T3's default) |
| Delete browser captures after | 14 days |
| Delete rotated logs after | 30 days |

What cleanup never removes: a worktree with a running session, a shared worktree, or one with uncommitted changes or
untracked files. Removing a worktree keeps its branch and its thread; T3 checks the worktree out again when the thread
continues. Cleanup runs when the server starts, when the settings change, and every hour. **Settings → Worktrees →
Cleanup → Delete now** runs it at once and lists what it removed and kept.

Check what the server loaded with `as-t3 t3 policy show` in the console. A disk never shrinks: after cleanup frees
space, the volume stays at the size autoresize reached, and autoresize stops growing it.

## Backups and restore

- Back up the T3 volume with your platform's volume snapshots (hourly is a good default). A crash-consistent
  snapshot restores T3's SQLite cleanly; this was verified with a restore drill.
- To recover, restore a snapshot into a **new** environment, check the projects in the T3 app, then switch over.
- The bridge volume holds the OAuth grant, the Slack thread links, the answers it is waiting for and the alert
  ledger. Losing it means signing the bridge in again; old Slack threads stop mapping to their T3 threads, answers
  of runs in progress are not posted, and alerts already handled can start a thread again.

## Upgrades

Upgrades are automatic. See [releases.md](releases.md) for the whole chain: new T3 and Claude Code stable releases
are tested and published as `:stable`, and servers with image auto-deploy on `:stable` redeploy within minutes. A
redeploy interrupts threads that are running at that moment, and rolling back means restoring a snapshot, not
deploying an older tag over the same volume.

## Rotating secrets

| Secret | How |
| --- | --- |
| `CLAUDE_CODE_OAUTH_TOKEN` | `claude setup-token`, update the variable, redeploy. Valid for one year. |
| `GH_TOKEN` | Create a new token, update the variable, redeploy. |
| MCP keys in `MCP_SERVERS_JSON` | Regenerate the key, update its variable, redeploy. |
| `BRIDGE_TOKEN` | Generate a new value, update the bridge and every client. |
| `BRIDGE_AGENT_TOKEN` | Generate a new value, update the bridge and the T3 server's environment. |
| Bridge T3 grant | `POST /v1/t3/login` and approve again (every 30 days). |
| Slack signing secret or bot token | Regenerate in the Slack app settings, update the bridge, redeploy. |

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Container restarts with `mkdir: cannot create directory '/data/home': Permission denied` | An old image that ran as `t3` from the start. Current images fix `/data` ownership as root and then drop to `t3`. |
| Files in `/data` owned by root after using the console (agents get `Permission denied`) | Commands ran as root. Use `as-t3 <command>`. To repair, run `t3-fix-ownership` in the console. A start repairs only `/data`, the home and T3 directories and their direct entries. |
| Container restarts with exit code 137 (`OOMKilled`) | A command passed the memory limit faster than the guard could stop it, or the guard is off. Search the logs for `t3-memwatch` just before the restart: the lines list the largest processes. See [Memory](#memory). |
| An agent's command ends with `Killed` | `t3-memwatch` stopped it to keep the server alive (`t3-memwatch: guard: stopping` in the logs). The job needs more memory than the server has free: run it with fewer workers, or give the server more memory. |
| Memory reads high while nothing runs | Kernel caches from a scan of the volume (`kernel_cache` in the `t3-memwatch` line). The kernel frees them when memory is needed; `hard` is the number to watch. |
| The volume fills up with worktrees | T3 does not delete worktrees by default; the image turns cleanup on with a policy (see [Disk](#disk)). Check `as-t3 t3 policy show`, and that **Settings → Worktrees → Cleanup** was not turned off. **Delete now** frees space at once. |
| Thread fails with `Not logged in · Please run /login` | `CLAUDE_CODE_OAUTH_TOKEN` is missing or expired. |
| `t3_thread_launch` fails with `Pass modelSelection` | The project has no default model. The bridge always passes one; set it in the T3 app for app-created threads. |
| Bridge returns 503 "not signed in" | The 30-day grant expired, or T3's state was replaced. Sign in again. |
| `/oauth/callback` says the sign-in link expired or was already used (400) | The approval tab was reloaded, opened twice, or a newer `POST /v1/t3/login` replaced it. Start a new sign-in and open only the newest URL. |
| Bridge answers 500 right after T3 restarted | Old MCP session; the bridge reconnects once automatically. Retry. |
| Slack mention gets no answer | Check the bot is in the channel, the user is in `SLACK_ALLOWED_USERS`, and the access log shows `POST /slack/events` returning 200. |
| A plain Slack reply gets no 👀 | The thread is in `mentions` mode. Mention the bot, or mention it with `watch`. `status` shows the mode. |
| The bot posts `Sent to the same T3 thread. Working on it…` instead of reacting | The Slack app lacks `reactions:write`. Update the app from the manifest and reinstall it. |
| A file is listed as "not attached" | The app lacks `files:read`, or the file is over 10 MB. |
| An alert gets 🔁 and no thread | The alert ledger saw the same alert within `SLACK_ALERT_DEDUPE_HOURS`. `GET /v1/slack/alerts` shows the thread handling it. |
| `POST /v1/slack/posts` returns 403 or 404 | The channel is not in `SLACK_POST_CHANNELS`, or the list is empty. |
| `GET /v1/slack/history` returns 403 or 404 | The channel is not in `SLACK_READ_CHANNELS`, or the list is empty. |
| `GET /v1/slack/history` returns 502 | Slack refused the read; the error names why. `not_in_channel`: invite the bot to the channel. `missing_scope`: the app lacks `channels:history` or `groups:history`. |
| Slack verification of the request URL fails | The bridge lacks `SLACK_SIGNING_SECRET`. Set the Slack variables first, then add event subscriptions. |
| Pod stays `Pending` with no node | The volume could not be provisioned in that region. Try another region and report it to your platform. |
| A restored environment does not start | A source-built environment waits for a code upload, and its first deploy can fail while the volume restores. Redeploy once. |
