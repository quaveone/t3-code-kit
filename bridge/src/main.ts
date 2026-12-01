import { loadConfig } from "./config.ts";
import { createRouter } from "./routes.ts";
import { SlackBridge } from "./slack.ts";
import { Store } from "./store.ts";
import { T3AuthProvider } from "./t3-auth.ts";
import { T3Client } from "./t3-client.ts";
import { Tasks } from "./tasks.ts";

const config = loadConfig();
const store = new Store(config.statePath);
const auth = new T3AuthProvider(store, `${config.publicUrl}/oauth/callback`);
const t3 = new T3Client(config.t3McpUrl, auth);
const tasks = new Tasks(t3, config);
const slack = config.slack ? new SlackBridge(config.slack, store, tasks, { waitTimeoutMs: config.waitTimeoutMs }) : undefined;

Bun.serve({
	port: config.port,
	hostname: "0.0.0.0",
	idleTimeout: 0,
	fetch: createRouter({ config, store, t3, tasks, slack }),
});
console.log(`t3-bridge listening on :${config.port}${slack ? " (Slack on)" : ""}`);
// Answers that were still being waited for when the previous process stopped are posted when they arrive.
if (slack) {
	const resumed = slack.resumeWaits();
	if (resumed > 0) console.log(`resumed ${resumed} Slack answer wait(s)`);
}
