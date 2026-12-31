import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { CleanupSettings, Settings } from '../shared/types.js';
import { UserError, type Builds } from './builds.js';
import { runCleanup } from './cleanup.js';
import type { Config } from './config.js';
import { createSessions, safeEqual, verifyWebhook } from './crypto.js';
import { storage } from './docker.js';
import { GitHubError, type GitHub } from './github.js';
import type { Runner } from './runner.js';
import { readLog } from './runlog.js';
import type { Store } from './store.js';

const COOKIE = 'builder_session';
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;

export interface AppDeps {
  config: Config;
  store: Store;
  github: GitHub;
  builds: Builds;
  runner: Runner;
  webhookSecret: string;
  webDir: string;
}

function readCookie(req: Request): string | undefined {
  const pair = req.headers.cookie?.split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`));
  return pair?.slice(COOKIE.length + 1);
}

function text(value: unknown, name: string): string {
  if (typeof value !== 'string') throw new UserError(`${name} must be text.`);
  return value;
}

export function createApp({ config, store, github, builds, runner, webhookSecret, webDir }: AppDeps) {
  const app = express();
  const sessions = createSessions(config.appSecret, config.adminUsername, config.adminPassword);
  const secureCookie = config.publicUrl?.startsWith('https://') ?? false;
  const webhookUrl = config.publicUrl ? `${config.publicUrl}/api/webhooks/github` : null;
  app.disable('x-powered-by');
  // One reverse proxy on a private network, such as the bundled Caddy.
  app.set('trust proxy', 'loopback, linklocal, uniquelocal');

  app.use((_req, res, next) => {
    res.set({
      'Content-Security-Policy':
        "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
    });
    next();
  });

  app.get('/healthz', (_req, res) => void res.json({ ok: true }));

  app.post('/api/webhooks/github', express.raw({ type: '*/*', limit: '25mb' }), (req, res) => {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!verifyWebhook(webhookSecret, body, req.get('x-hub-signature-256'))) {
      res.status(401).json({ error: 'The signature is not valid.' });
      return;
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(body.toString('utf8'));
    } catch {
      res.status(400).json({ error: 'Set the content type of the webhook to application/json.' });
      return;
    }
    // GitHub waits at most 10 seconds, so answer before reading the repository.
    res.status(202).json({ ok: true });
    builds.handleEvent(req.get('x-github-event') ?? '', payload).catch((err) => console.error('Webhook failed:', err.message));
  });

  app.use('/api', express.json({ limit: '1mb' }));

  const failures = new Map<string, { count: number; until: number }>();
  app.post('/api/login', (req, res) => {
    const ip = req.ip ?? '';
    const now = Date.now();
    for (const [key, f] of failures) if (f.until < now) failures.delete(key);
    const record = failures.get(ip);
    if (record && record.count >= MAX_FAILURES) throw new UserError('Too many failed attempts. Try again in 15 minutes.', 429);
    const nameOk = safeEqual(String(req.body?.username ?? ''), config.adminUsername);
    const passwordOk = safeEqual(String(req.body?.password ?? ''), config.adminPassword);
    if (!nameOk || !passwordOk) {
      failures.set(ip, { count: (record?.count ?? 0) + 1, until: now + FAILURE_WINDOW_MS });
      throw new UserError('The username or password is not correct.', 401);
    }
    failures.delete(ip);
    res.cookie(COOKIE, sessions.issue(SESSION_MS), { httpOnly: true, sameSite: 'strict', secure: secureCookie, maxAge: SESSION_MS });
    res.json({ username: config.adminUsername });
  });
  app.post('/api/logout', (_req, res) => {
    res.clearCookie(COOKIE, { httpOnly: true, sameSite: 'strict', secure: secureCookie });
    res.json({ ok: true });
  });

  // Everything below needs a session.
  app.use('/api', (req, res, next) => {
    if (sessions.verify(readCookie(req))) return next();
    res.status(401).json({ error: 'Log in first.' });
  });

  app.get('/api/me', (_req, res) => void res.json({ username: config.adminUsername }));

  const project = (req: Request) => {
    const found = store.getProject(Number(req.params.id));
    if (!found) throw new UserError('This project does not exist.', 404);
    return found;
  };
  const run = (req: Request) => {
    const found = store.getRun(Number(req.params.id));
    if (!found) throw new UserError('This build does not exist.', 404);
    return found;
  };

  app.get('/api/github/repos', async (_req, res) => void res.json(await github.listRepos()));

  app.get('/api/projects', (_req, res) => void res.json(store.listProjects()));
  app.post('/api/projects', async (req, res) => {
    res.status(201).json(await builds.addProject(text(req.body?.fullName, 'The repository')));
  });
  app.get('/api/projects/:id', (req, res) => void res.json(project(req)));
  app.patch('/api/projects/:id', (req, res) => {
    const { id } = project(req);
    const { autoBuild, exposeToken } = req.body ?? {};
    if (typeof autoBuild === 'boolean') store.updateProject(id, { autoBuild });
    if (typeof exposeToken === 'boolean') store.updateProject(id, { exposeToken });
    builds.reschedule();
    res.json(store.getProject(id));
  });
  app.delete('/api/projects/:id', async (req, res) => {
    const { id } = project(req);
    if (runner.isProjectBusy(id)) throw new UserError('Cancel the running builds of this project first.', 409);
    const runs = store.listRuns({ projectId: id, limit: 1_000_000 });
    for (const r of runs) if (r.status === 'queued') runner.cancel(r.id, 'The project was deleted.');
    const logs = runs.map((r) => runner.logFile(r.id));
    store.deleteProject(id);
    builds.reschedule();
    await Promise.all(logs.map((f) => rm(f, { force: true })));
    res.json({ ok: true });
  });
  app.post('/api/projects/:id/sync', async (req, res) => {
    const { id } = project(req);
    await builds.sync(id);
    res.json(store.getProject(id));
  });
  app.get('/api/projects/:id/webhook', async (req, res) => {
    const p = project(req);
    res.json(webhookUrl ? await github.webhookState(`${p.owner}/${p.repo}`, webhookUrl) : { installed: false, problem: null });
  });

  app.post('/api/projects/:id/webhook', async (req, res) => {
    const p = project(req);
    if (!webhookUrl) throw new UserError('Set PUBLIC_URL first, so that GitHub knows where to send events.');
    await github.installWebhook(`${p.owner}/${p.repo}`, webhookUrl, webhookSecret);
    res.json({ ok: true });
  });

  app.get('/api/projects/:id/variables', (req, res) => void res.json(store.listVariables(project(req).id)));
  app.put('/api/projects/:id/variables/:key', (req, res) => {
    const { id } = project(req);
    const key = String(req.params.key).toUpperCase();
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) throw new UserError('Use only letters, digits and underscores, and do not start with a digit.');
    if (/^(GITHUB_|RUNNER_|ACTIONS_|ACT_)/.test(key) || ['PATH', 'HOME', 'CI'].includes(key)) {
      throw new UserError(`${key} is reserved for the build system.`);
    }
    if (typeof req.body?.secret !== 'boolean') throw new UserError('secret must be true or false.');
    const value = text(req.body?.value, 'The value');
    if (value === '') throw new UserError('Enter a value.');
    store.setVariable(id, key, value, req.body.secret);
    res.json(store.listVariables(id));
  });
  app.delete('/api/projects/:id/variables/:key', (req, res) => {
    const { id } = project(req);
    store.deleteVariable(id, String(req.params.key));
    res.json(store.listVariables(id));
  });

  app.get('/api/projects/:id/runs', (req, res) => void res.json(store.listRuns({ projectId: project(req).id, limit: 100 })));
  app.post('/api/projects/:id/runs', async (req, res) => {
    const inputs: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.body?.inputs ?? {})) inputs[k] = text(v, k);
    const created = await builds.dispatch(project(req), text(req.body?.workflow, 'The workflow'), text(req.body?.ref ?? '', 'The branch'), inputs);
    res.status(201).json(created);
  });

  app.get('/api/runs', (_req, res) => void res.json(store.listRuns({ limit: 50 })));
  app.get('/api/runs/:id', (req, res) => void res.json(run(req)));
  app.get('/api/runs/:id/logs', (req, res) => {
    const offset = Number(req.query.offset ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new UserError('The offset is not valid.');
    res.json(readLog(runner.logFile(run(req).id), offset));
  });
  app.post('/api/runs/:id/cancel', (req, res) => {
    runner.cancel(run(req).id);
    res.json({ ok: true });
  });
  app.post('/api/runs/:id/rerun', (req, res) => void res.status(201).json(builds.rerun(run(req))));

  const settings = async (): Promise<Settings> => {
    const stored = store.getSetting('github_token');
    const source = stored ? 'settings' : config.githubToken ? 'env' : null;
    let login: string | null = null;
    let error: string | null = null;
    if (source) await github.login().then((l) => (login = l), (err) => (error = err.message));
    return {
      tokenSource: source,
      tokenLogin: login,
      tokenError: error,
      webhookUrl,
      runnerImage: config.runnerImage,
      maxConcurrentBuilds: runner.maxConcurrent(),
      timeoutMinutes: config.timeoutMinutes,
      cleanup: store.getCleanupSettings(),
      lastCleanup: store.getCleanupResult(),
      dockerDedicated: config.dockerDedicated,
    };
  };
  app.get('/api/settings', async (_req, res) => void res.json(await settings()));
  // Separate from the settings, so that the secret only reaches the browser when someone asks to see it.
  app.get('/api/settings/webhook-secret', (_req, res) => void res.set('Cache-Control', 'no-store').json({ secret: webhookSecret }));
  app.put('/api/settings/token', async (req, res) => {
    store.setSetting('github_token', text(req.body?.token, 'The token').trim() || null);
    res.json(await settings());
  });

  app.put('/api/settings/concurrency', async (req, res) => {
    const value = req.body?.maxConcurrentBuilds;
    if (!Number.isInteger(value) || value < 1 || value > 50) throw new UserError('Enter a whole number from 1 to 50.');
    runner.setMaxConcurrent(value);
    res.json(await settings());
  });

  app.put('/api/settings/cleanup', async (req, res) => {
    const { enabled, imageDays, cacheGb, logDays } = (req.body ?? {}) as CleanupSettings;
    if (typeof enabled !== 'boolean') throw new UserError('enabled must be true or false.');
    if (![imageDays, cacheGb, logDays].every((n) => Number.isInteger(n) && n >= 0 && n <= 100_000)) {
      throw new UserError('Enter whole numbers from 0 to 100000.');
    }
    store.saveCleanupSettings({ enabled, imageDays, cacheGb, logDays });
    res.json(await settings());
  });
  app.post('/api/settings/cleanup/run', async (_req, res) => {
    await runCleanup({ store, logFile: (id) => runner.logFile(id), dockerDedicated: config.dockerDedicated });
    res.json(await settings());
  });

  app.get('/api/storage', async (_req, res) => void res.json(await storage(config.dataDir)));
  app.post('/api/storage/prune', async (_req, res) => {
    await runner.pruneStorage();
    res.json(await storage(config.dataDir));
  });

  app.use('/api', (_req, res) => void res.status(404).json({ error: 'Not found.' }));

  if (existsSync(webDir)) {
    app.use('/assets', express.static(path.join(webDir, 'assets'), { immutable: true, maxAge: '1y', fallthrough: false }));
    app.use(express.static(webDir, { index: false }));
    app.get('/{*path}', (_req, res) => void res.set('Cache-Control', 'no-cache').sendFile(path.join(webDir, 'index.html')));
  }

  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    if (err instanceof UserError) res.status(err.status).json({ error: err.message });
    // A 401 from GitHub must not look like an expired session of ours.
    else if (err instanceof GitHubError) res.status(502).json({ error: err.message });
    else {
      const status = (err as { status?: number }).status;
      if (status && status < 500) {
        res.status(status).json({ error: (err as Error).message });
        return;
      }
      console.error(err);
      res.status(500).json({ error: err instanceof Error ? err.message : 'Something went wrong.' });
    }
  });
  return app;
}
