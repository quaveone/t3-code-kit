#!/usr/bin/env bash
# Prepares the persistent HOME, optional integrations, then runs `t3 serve` in the foreground.
set -euo pipefail
: "${TMPDIR:=/data/tmp}"
export TMPDIR

# Platforms often mount the volume owned by root. Fix ownership as root once, then drop to `t3`.
if [ "$(id -u)" = "0" ]; then
  mkdir -p /data
  # Temporary files live on the volume (TMPDIR, see the Dockerfile): the container layer has a small ephemeral-storage
  # limit, and agents install dependencies and build in their temp dirs (pods were evicted for passing 1 GB).
  # Start each container with an empty one, as /tmp would be; the old one is deleted in the background.
  if [ -e "$TMPDIR" ]; then mv "$TMPDIR" "/data/.tmp-old-$(date +%s)-$$"; fi
  install -d -m 0700 -o 1000 -g 1000 "$TMPDIR"
  # Fix only the top of the volume (/data, HOME, T3CODE_HOME and their direct entries); that is all the server needs
  # to start, and everything `t3` creates later is its own. Do not walk the whole volume here: reading every file's
  # metadata (2.4 million files on a busy server) took minutes on a cold cache (the liveness probe killed the
  # container, exit 143), and the kernel charged 3 GB of directory and inode caches to the container, which the
  # platform reports as used memory. Files a root console session created are repaired with `t3-fix-ownership`.
  find /data -xdev -maxdepth 2 ! -user 1000 -exec chown -h 1000:1000 {} + 2>/dev/null || true
  # The old temporary directory is deleted in the background at low priority. The double fork leaves it to tini,
  # which reaps it, not to the server.
  ( nice -n 19 rm -rf /data/.tmp-old-* >/dev/null 2>&1 & )
  # T3 names the environment after PRETTY_HOSTNAME in /etc/machine-info, else the hostname (the pod name,
  # which changes on every deploy). T3_ENVIRONMENT_LABEL sets a stable name; /etc resets with each container.
  if [ -n "${T3_ENVIRONMENT_LABEL:-}" ]; then
    printf 'PRETTY_HOSTNAME="%s"\n' "$(printf '%s' "$T3_ENVIRONMENT_LABEL" | tr -d '"\\\n\r')" >/etc/machine-info
  fi
  exec setpriv --reuid=1000 --regid=1000 --init-groups "$0" "$@"
fi

mkdir -p "$HOME" "$T3CODE_HOME" "$HOME/repos" "$TMPDIR"
if [ -n "${T3_ENVIRONMENT_LABEL:-}" ] && ! grep -qs '^PRETTY_HOSTNAME=' /etc/machine-info; then
  echo "t3-entrypoint: T3_ENVIRONMENT_LABEL needs the container to start as root; ignoring it" >&2
fi

# Subscription only: Claude Code prefers an API key over the subscription token when both exist,
# and API usage is billed per token. Drop any API key so agents always use the subscription.
for var in ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN; do
  if [ -n "${!var:-}" ]; then
    echo "t3-entrypoint: ignoring $var; this image runs Claude Code on a subscription token only" >&2
    unset "$var"
  fi
done
if [ -z "${CLAUDE_CODE_OAUTH_TOKEN:-}" ]; then
  echo "t3-entrypoint: CLAUDE_CODE_OAUTH_TOKEN is not set; Claude threads will not start until it is" >&2
fi

# Git identity and GitHub auth for agent pushes (GH_TOKEN is read by gh; git uses gh as helper).
if [ -n "${GIT_AUTHOR_NAME:-}" ]; then git config --global user.name "$GIT_AUTHOR_NAME"; fi
if [ -n "${GIT_AUTHOR_EMAIL:-}" ]; then git config --global user.email "$GIT_AUTHOR_EMAIL"; fi
if [ -n "${GH_TOKEN:-}" ]; then
  gh auth setup-git >/dev/null 2>&1 || true
fi

# Optional remote MCP servers for Claude Code, from MCP_SERVERS_JSON:
#   {"quave-one":{"url":"https://mcp.quave.cloud/","bearerEnv":"QUAVE_ONE_MCP_KEY"}}
# The bearer value is read from the named env var at start and written only to Claude's user config.
if [ -n "${MCP_SERVERS_JSON:-}" ]; then
  echo "$MCP_SERVERS_JSON" | jq -r 'to_entries[] | [.key, .value.url, (.value.bearerEnv // "")] | @tsv' |
    while IFS=$'\t' read -r name url bearer_env; do
      claude mcp remove --scope user "$name" >/dev/null 2>&1 || true
      if [ -n "$bearer_env" ] && [ -n "${!bearer_env:-}" ]; then
        claude mcp add --scope user --transport http "$name" "$url" \
          --header "Authorization: Bearer ${!bearer_env}" >/dev/null
      else
        claude mcp add --scope user --transport http "$name" "$url" >/dev/null
      fi
      echo "t3-entrypoint: MCP server '$name' configured"
    done
fi

# Memory log and guard (see t3-memwatch). `exec` keeps this shell's PID for the T3 server, so $$ is the server's PID.
# Double-forked so tini adopts it.
if [ "${T3_MEMWATCH:-on}" != "off" ]; then ( t3-memwatch "$$" & ) fi

exec t3 serve --host 0.0.0.0 --port "${T3_PORT}" --base-dir "$T3CODE_HOME" "$@"
