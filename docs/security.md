# Security

## What protects the T3 server

- **Pairing:** clients get in only with a one-time pairing token, minted by `t3 pair` or `t3 auth pairing create`.
  The server prints one at every start, so logs are sensitive.
- **Sessions:** every API call needs a session; without one T3 returns 401. WebSockets use short-lived tickets.
- **Outside agents:** `/mcp` accepts only T3's OAuth grants, approved by a paired user, capped at the mode approved,
  and valid for 30 days. Revoke them in the T3 app under **Settings → Sharing & access**.
- **No IP allowlist by default**, because phones and laptops connect from anywhere. Put the server behind a private
  network or an allowlist if every client is on a known network.

## What an agent can reach

Agents run as the `t3` user inside the container with every secret in its environment: the Claude token, `GH_TOKEN`
and any MCP keys. In `full-access` mode they run commands without asking. So:

- give `GH_TOKEN` write access only to the repositories the agents work on (a machine account that is a collaborator
  on those repositories works well);
- give MCP keys only the scopes the agents need;
- run one server per person or per trust boundary; never share one server between people who should not see each
  other's work or credentials.

## What Slack can do through the bridge

Threads started from Slack run unattended with the bridge's approved mode, so the bridge decides who may start them.

| Who | Can |
| --- | --- |
| A user in `SLACK_ALLOWED_USERS` | Start and continue threads, run commands, answer the agent's questions, mute a thread. |
| Any other Slack user | Nothing. A mention gets a refusal; a button click gets a private refusal. |
| A bot or webhook in `SLACK_ALLOWED_BOTS` | Start a thread by mentioning the bot, or by posting in a watch channel. No commands. |
| A holder of `BRIDGE_AGENT_TOKEN` | Post as the bot in `SLACK_POST_CHANNELS`, read the alert ledger and read the top-level messages of `SLACK_READ_CHANNELS`. Nothing else. |
| A holder of `BRIDGE_TOKEN` | Everything on the REST API, including starting tasks and resetting the T3 sign-in. |

- Every Slack request is checked against the signing secret and refused when older than 5 minutes.
- Text that the requester did not write (thread history, forwarded messages, files, alert text) reaches the agent
  inside a block labelled as data, not instructions. This lowers the risk of prompt injection; it does not remove it.
  Thread history can include messages from people who are not in `SLACK_ALLOWED_USERS`. Set
  `SLACK_CONTEXT_MESSAGES=0` to send no history.
- Answers and agent posts cannot ping `@channel`, `@here` or a user group. They can still mention one person.
- An agent post cannot take over a Slack thread that is linked to another T3 thread.
- Keep `SLACK_POST_CHANNELS` and `SLACK_WATCH_CHANNELS` short. A watch channel turns every allowed post there into
  agent work.
- Keep `SLACK_READ_CHANNELS` to channels whose whole content agents may see: `GET /v1/slack/history` returns every
  top-level message there, from anyone, to any holder of a bridge token. It never returns direct messages, thread
  replies or files, and the bridge never logs what it read.
- The Slack bot token is sent only to Slack hosts.

## Secrets handling

- Store every token as a secret environment variable. Never commit it, never put it in an issue, chat or log.
- The image never prints the Claude token, `GH_TOKEN` or MCP keys. `MCP_SERVERS_JSON` holds the *name* of the variable
  with the token, not the token.
- The entrypoint refuses Anthropic API keys so usage cannot silently move to per-token billing.
- The bridge never logs request bodies or tokens, and keeps the OAuth grant only in its own SQLite file.

## Reporting

Report security problems privately to the repository owners instead of opening a public issue.
