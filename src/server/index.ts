import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Cron } from 'croner';
import { createApp } from './app.js';
import { Builds } from './builds.js';
import { ImageTracker, runCleanup } from './cleanup.js';
import { loadConfig } from './config.js';
import { createVault, webhookSecret } from './crypto.js';
import { openDb } from './db.js';
import { GitHub } from './github.js';
import { Runner } from './runner.js';
import { StatusReporter } from './status.js';
import { Store } from './store.js';

const config = loadConfig();
const db = openDb(config.dataDir);
const store = new Store(db, createVault(config.appSecret));
const getToken = () => store.getSetting('github_token') ?? config.githubToken;
const github = new GitHub(config.githubApiUrl, getToken);
const statuses = new StatusReporter(github, config.publicUrl);
store.onRunStatus = (run) => statuses.report(run);
const runner = new Runner(config, store, getToken);
const builds = new Builds(store, github, runner);

// dist/server and src/server are both two levels below the root.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const app = createApp({
  config, store, github, builds, runner,
  webhookSecret: webhookSecret(config.appSecret),
  webDir: path.join(root, 'dist/web'),
});

await runner.start();
builds.reschedule();
const tracker = new ImageTracker(store);
if (config.dockerDedicated) tracker.start();
const cleanup = new Cron('0 3 * * *', { timezone: 'UTC', protect: true }, async () => {
  if (!store.getCleanupSettings().enabled) return;
  await runCleanup({ store, logFile: (id) => runner.logFile(id), dockerDedicated: config.dockerDedicated });
});
const server = app.listen(config.port, () => console.log(`Listening on port ${config.port}`));

let closing = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    console.log('Stopping');
    builds.stop();
    cleanup.stop();
    tracker.stop();
    server.close();
    server.closeAllConnections();
    await runner.stop();
    await statuses.flush(10_000);
    db.close();
    process.exit(0);
  });
}
