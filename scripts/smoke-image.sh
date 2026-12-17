#!/usr/bin/env bash
# Starts the T3 image and checks the contract we rely on: web app on /, 401 without a session,
# OAuth metadata for /mcp, and the pinned tool versions.
set -euo pipefail
image="${1:?usage: smoke-image.sh <image>}"
name="t3-smoke-$$"
docker run -d --name "$name" -p 13773:3773 -e T3_ENVIRONMENT_LABEL=t3-smoke "$image" >/dev/null
trap 'docker logs "$name" | tail -40 || true; docker rm -f "$name" >/dev/null' EXIT

for _ in $(seq 1 60); do
  curl -fsS -o /dev/null http://127.0.0.1:13773/ && break
  sleep 2
done
curl -fsS -o /dev/null http://127.0.0.1:13773/ && echo "ok: GET / returns 200"
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:13773/api/projects/mutate)
[ "$code" = "401" ] && echo "ok: API without a session returns 401" || { echo "expected 401, got $code"; exit 1; }
curl -fsS http://127.0.0.1:13773/.well-known/oauth-authorization-server | grep -q registration_endpoint \
  && echo "ok: MCP OAuth metadata is published"
docker exec "$name" grep -qx 'PRETTY_HOSTNAME="t3-smoke"' /etc/machine-info \
  && echo "ok: T3_ENVIRONMENT_LABEL sets the environment name" \
  || { echo "expected /etc/machine-info from T3_ENVIRONMENT_LABEL"; exit 1; }
docker exec "$name" sh -c 't3 --version && claude --version && gh --version | head -1'
# The agents' toolchain, as the `t3` user: Node.js with npm, and Bun; global installs go to the volume.
docker exec "$name" as-t3 sh -c 'node --version && npm --version && bun --version' \
  && echo "ok: node, npm and bun run as the t3 user" \
  || { echo "expected node, npm and bun in the image"; exit 1; }
docker exec "$name" as-t3 sh -c 'node -e "process.exit(1 + 1 === 2 ? 0 : 1)" && bun -e "process.exit(1 + 1 === 2 ? 0 : 1)"' \
  && echo "ok: node and bun execute code" \
  || { echo "node or bun could not run a script"; exit 1; }
[ "$(docker exec "$name" as-t3 npm config get prefix)" = "/data/home/.npm-global" ] \
  && echo "ok: npm global installs go to the volume" \
  || { echo "expected npm prefix /data/home/.npm-global"; exit 1; }

# Memory watcher: it reports the container's memory, and with a limit it stops an agent command that grows
# toward it, so the kernel does not kill the whole container (server and every thread).
logs_have() { docker logs "$1" 2>&1 | grep -c -- "$2" >/dev/null; } # not `grep -q`: it would end `docker logs` early
logs_have "$name" 't3-memwatch: started' \
  && echo "ok: the memory watcher runs" \
  || { echo "expected t3-memwatch to start"; exit 1; }
# Storage cleanup defaults come from the image's managed policy, which the running server must have loaded.
docker exec "$name" as-t3 t3 policy show 2>&1 | grep -q 'running server .* loaded this policy' \
  && echo "ok: the server loaded the storage cleanup policy" \
  || { echo "expected the running server to load /etc/t3code/policy.json"; exit 1; }
docker exec "$name" sh -c 'mkdir -p /data/home/a/b && touch /data/home/a/b/root-file'
docker exec "$name" t3-fix-ownership >/dev/null
[ "$(docker exec "$name" stat -c %U /data/home/a/b/root-file)" = "t3" ] \
  && echo "ok: t3-fix-ownership gives root-created files back to t3" \
  || { echo "expected t3-fix-ownership to chown /data/home/a/b/root-file"; exit 1; }

guard="t3-smoke-guard-$$"
docker run -d --name "$guard" --memory 1200m --memory-swap 1200m -p 13774:3773 "$image" >/dev/null
trap 'docker logs "$name" | tail -40 || true; docker logs "$guard" 2>&1 | grep t3-memwatch | tail -20 || true
      docker rm -f "$name" "$guard" >/dev/null' EXIT
for _ in $(seq 1 60); do
  curl -fsS -o /dev/null http://127.0.0.1:13774/ && break
  sleep 2
done
# An "agent command": a shell that starts a process which takes 10 MB more every quarter second, without end, and
# writes its output to a log, as an agent's background test run does.
hog='const held = []; setInterval(() => held.push(Buffer.alloc(10 * 1024 * 1024, 1)), 250);'
hog_status=0
docker exec "$guard" as-t3 bash -c "node -e '$hog' >/data/tmp/hog.log 2>&1 & wait \$!" >/dev/null 2>&1 || hog_status=$?
[ "$hog_status" -ne 0 ] || { echo "expected the memory hog to be stopped"; exit 1; }
docker exec "$guard" grep -c 't3-memwatch: stopped this command' /data/tmp/hog.log >/dev/null \
  && echo "ok: the stopped command's output says why it was stopped" \
  || { echo "expected the reason in the stopped command's output"; exit 1; }
logs_have "$guard" 't3-memwatch: guard: stopping' \
  && echo "ok: the guard stopped the command that was filling memory" \
  || { echo "expected t3-memwatch to stop the memory hog"; exit 1; }
[ "$(docker inspect -f '{{.State.Running}} {{.State.OOMKilled}} {{.RestartCount}}' "$guard")" = "true false 0" ] \
  && curl -fsS -o /dev/null http://127.0.0.1:13774/ \
  && echo "ok: the server kept running, with no kernel out-of-memory kill" \
  || { echo "expected the server to survive the memory hog"; exit 1; }
