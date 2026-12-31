import { spawn } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Run } from '../shared/types.js';
import { removeUnusedImages } from './cleanup.js';
import { checkout } from './checkout.js';
import type { Config } from './config.js';
import { diskSpace, prune, pruneOldBuildCache, removeBuildxBuilders, removeJobContainers, RUN_LABEL } from './docker.js';
import { createMasker, RunLog } from './runlog.js';
import type { Store } from './store.js';
import { parseWorkflow, renameWorkflow } from './workflow.js';

const STOP_GRACE_MS = 20_000;

class Cancelled extends Error {}

interface Active {
  run: Run;
  slot: number;
  /** Replaces the workflow name when another active build has the same one. */
  uniqueName: string | null;
  abort: AbortController;
  reason: string | null;
}

/** JSON is valid YAML, and act reads .yaml files without the quoting rules of .env files. */
const yamlFile = (values: Record<string, string>) => JSON.stringify(values);

/** Takes queued runs in order and executes them with act. */
export class Runner {
  private readonly active = new Map<number, Active>();
  private ready = false;
  private maintenance = false;
  private stopping = false;

  constructor(
    private readonly config: Config,
    private readonly store: Store,
    private readonly getToken: () => string | null,
  ) {}

  /** How many builds run at once. The rest wait in the queue. */
  maxConcurrent(): number {
    return Number(this.store.getSetting('max_concurrent_builds')) || this.config.maxConcurrentBuilds;
  }

  setMaxConcurrent(value: number): void {
    this.store.setSetting('max_concurrent_builds', String(value));
    this.pump();
  }

  logFile(runId: number): string {
    return path.join(this.config.dataDir, 'logs', `${runId}.ndjson`);
  }

  async start(): Promise<void> {
    await mkdir(path.join(this.config.dataDir, 'logs'), { recursive: true, mode: 0o700 });
    await rm(path.join(this.config.dataDir, 'work'), { recursive: true, force: true });
    for (const run of this.store.runsByStatus('running')) {
      for (const job of run.jobs) {
        if (job.status === 'running' || job.status === 'pending') job.status = 'failure';
        for (const step of job.steps) if (step.status === 'running') step.status = 'failure';
      }
      this.store.saveJobs(run.id, run.jobs);
      this.store.finishRun(run.id, 'failure', 'The build service restarted during this build.');
    }
    void this.startWhenDockerIsReady();
  }

  /** After a reboot the Docker daemon can come up later than this service. Queued builds would fail until then. */
  private async startWhenDockerIsReady(): Promise<void> {
    for (let attempt = 0; !this.stopping; attempt++) {
      try {
        await removeJobContainers();
        this.ready = true;
        if (attempt > 0) console.log('Docker is ready');
        return this.pump();
      } catch (err) {
        if (attempt === 0) console.error('Waiting for Docker before starting builds:', (err as Error).message);
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }

  /** Stops active builds, for a clean shutdown. */
  async stop(): Promise<void> {
    this.stopping = true;
    for (const id of this.active.keys()) this.cancel(id, 'The build service was stopped.');
    while (this.active.size) await new Promise((r) => setTimeout(r, 100));
  }

  pump(): void {
    if (!this.ready || this.stopping || this.maintenance) return;
    for (const run of this.store.runsByStatus('queued')) {
      if (this.active.size >= this.maxConcurrent()) return;
      const used = new Set([...this.active.values()].map((a) => a.slot));
      let slot = 0;
      while (used.has(slot)) slot++;
      // act names containers after the workflow and job, so an equal name would remove the other build's container.
      const duplicate = [...this.active.values()].some((a) => a.run.workflowName === run.workflowName);
      const entry: Active = { run, slot, uniqueName: duplicate ? `${run.workflowName} ${run.id}` : null, abort: new AbortController(), reason: null };
      this.active.set(run.id, entry);
      this.store.startRun(run.id);
      void this.execute(entry)
        .catch((err) => console.error(`Run ${run.id} could not be recorded:`, err))
        .finally(() => {
          this.active.delete(run.id);
          this.pump();
        });
    }
  }

  cancel(runId: number, reason = 'Cancelled by the administrator.'): void {
    const entry = this.active.get(runId);
    if (entry) {
      entry.reason ??= reason;
      entry.abort.abort();
    } else if (this.store.getRun(runId)?.status === 'queued') {
      this.store.finishRun(runId, 'cancelled', reason);
    }
  }

  isProjectBusy(projectId: number): boolean {
    return [...this.active.values()].some((a) => a.run.projectId === projectId);
  }

  /** Prunes Docker storage. Builds wait meanwhile, so nothing they need is removed. */
  async pruneStorage(): Promise<void> {
    if (this.active.size || this.maintenance) throw new Error('Wait for the running builds to finish before cleaning up.');
    this.maintenance = true;
    try {
      if (this.config.dockerDedicated) await removeBuildxBuilders();
      await prune();
    } finally {
      this.maintenance = false;
      this.pump();
    }
  }

  private async ensureDiskSpace(): Promise<void> {
    const { dockerDedicated, minFreeDiskGb, dataDir } = this.config;
    if (!dockerDedicated || !minFreeDiskGb || this.active.size > 1) return;
    const low = async () => (await diskSpace(dataDir)).free < minFreeDiskGb * 1024 ** 3;
    if (!(await low())) return;
    this.maintenance = true;
    try {
      await removeUnusedImages(this.store, 3);
      await pruneOldBuildCache(72);
      if (await low()) await prune();
    } finally {
      this.maintenance = false;
      this.pump();
    }
  }

  private async execute(entry: Active): Promise<void> {
    const { run, abort } = entry;
    const work = path.join(this.config.dataDir, 'work', String(run.id));
    const project = this.store.getProject(run.projectId)!;
    const token = this.getToken();
    let log: RunLog | null = null;
    let status: 'success' | 'failure' | 'cancelled' = 'failure';
    let error: string | null = null;
    const timer = setTimeout(
      () => this.cancel(run.id, `The build exceeded the limit of ${this.config.timeoutMinutes} minutes.`),
      this.config.timeoutMinutes * 60_000,
    );

    try {
      const { secrets, vars } = this.store.resolveVariables(run.projectId);
      if (token && project.exposeToken) secrets.GITHUB_TOKEN = token;
      const mask = createMasker([...Object.values(secrets), ...(token ? [token] : [])]);
      log = new RunLog(this.logFile(run.id), mask, (jobs) => this.store.saveJobs(run.id, jobs));

      const setup = log.addJob('_setup', 'Prepare');
      const step = log.step(setup, 'Fetch code');
      const src = path.join(work, project.repo);
      await mkdir(src, { recursive: true, mode: 0o700 });
      await this.ensureDiskSpace().catch((err) => log!.write(setup, step, `Clean-up failed: ${err.message}`, 'warning'));
      const content = await checkout({
        dir: src,
        serverUrl: this.config.githubServerUrl,
        slug: `${project.owner}/${project.repo}`,
        ref: run.ref,
        sha: run.sha,
        workflowPath: run.workflowPath,
        token,
        signal: abort.signal,
        onOutput: (text) => log!.write(setup, step, text),
      });
      const { summary } = parseWorkflow({ path: run.workflowPath, content });
      if (summary.error) throw new Error(`${run.workflowPath}: ${summary.error}`);
      log.finishStep(setup, step, 'success');
      log.jobs[setup].status = 'success';
      log.expect(summary.jobs);

      const code = await this.runAct(entry, work, src, content, secrets, vars, log);
      if (abort.signal.aborted) throw new Cancelled();
      const failedJob = log.jobs.some((j) => j.status === 'failure');
      status = code === 0 && !failedJob ? 'success' : 'failure';
      if (status === 'failure' && !failedJob) error = log.errors.at(-1) ?? `act exited with code ${code}`;
    } catch (err) {
      if (abort.signal.aborted) {
        status = 'cancelled';
        error = entry.reason;
      } else {
        error = err instanceof Error ? err.message : String(err);
      }
    } finally {
      clearTimeout(timer);
      log?.close(status);
      await removeJobContainers(run.id).catch(() => {});
      if (status === 'cancelled' && this.config.dockerDedicated && this.active.size === 1) await removeBuildxBuilders().catch(() => {});
      await rm(work, { recursive: true, force: true }).catch((err) => console.error(`Could not delete ${work}:`, err.message));
      this.store.finishRun(run.id, status, error);
    }
  }

  private async runAct(
    entry: Active, work: string, src: string, content: string,
    secrets: Record<string, string>, vars: Record<string, string>, log: RunLog,
  ): Promise<number | null> {
    const { config } = this;
    const { run, slot, abort } = entry;
    const file = (name: string) => path.join(work, name);
    const home = file('home');
    await mkdir(home, { recursive: true });
    const write = (name: string, data: string) => writeFile(file(name), data, { mode: 0o600 });
    const payload = this.store.getPayload(run.id);
    await Promise.all([
      write('event.json', JSON.stringify(payload)),
      write('secrets.yaml', yamlFile(secrets)),
      write('vars.yaml', yamlFile(vars)),
      write('env.yaml', yamlFile({ ...vars, GITHUB_RUN_ID: String(run.id), GITHUB_RUN_NUMBER: String(run.number) })),
      write('inputs.yaml', yamlFile({})),
    ]);

    let workflowFile = path.join(src, run.workflowPath);
    if (entry.uniqueName) {
      // A copy outside the checkout, so that the build still sees a clean working tree.
      workflowFile = file('workflow.yml');
      await write('workflow.yml', renameWorkflow(content, entry.uniqueName));
    }

    const slotDir = path.join(config.dataDir, 'cache', `slot-${slot}`);
    const labels = new Set(['ubuntu-latest', 'self-hosted', ...(content.match(/\bubuntu-[\w.-]+/g) ?? [])]);
    const args = [
      run.event, '--json', '--rm', '--pull=false',
      '--directory', src,
      '--workflows', workflowFile,
      '--eventpath', file('event.json'),
      '--secret-file', file('secrets.yaml'),
      '--var-file', file('vars.yaml'),
      '--env-file', file('env.yaml'),
      '--input-file', file('inputs.yaml'),
      '--actor', run.actor || 'builder',
      '--container-options', `--label ${RUN_LABEL}=${run.id}`,
      '--action-cache-path', path.join(slotDir, 'actions'),
      '--cache-server-path', path.join(slotDir, 'cache'),
      '--artifact-server-path', file('artifacts'),
      '--artifact-server-port', String(34567 + slot),
      ...[...labels].flatMap((l) => ['--platform', `${l}=${config.runnerImage}`]),
    ];
    if (config.dockerDedicated) {
      // Jobs run next to this container, not inside it, so they need an address they can reach.
      const address = Object.values(networkInterfaces()).flat().find((n) => n && !n.internal && n.family === 'IPv4')?.address;
      if (address) args.push('--artifact-server-addr', address, '--cache-server-addr', address);
    }
    const host = config.githubServerUrl.match(/^https?:\/\/(.+)$/)?.[1];
    if (host && host !== 'github.com') args.push('--github-instance', host);
    args.push(...config.actExtraArgs);

    // Only pass what act needs: the admin credentials must not reach it. It runs outside the
    // checkout, because act applies an .actrc file from its working directory.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => /^(PATH|DOCKER_(HOST|CONFIG|CERT_PATH|TLS_VERIFY)|https?_proxy|no_proxy|SSL_CERT_FILE)$/i.test(k)),
    );
    const child = spawn(config.actBin, args, {
      cwd: home,
      env: { ...env, HOME: home, ACT_DISABLE_VERSION_CHECK: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let kill: NodeJS.Timeout | undefined;
    const interrupt = () => {
      log.cancel();
      child.kill('SIGINT');
      kill = setTimeout(() => child.kill('SIGKILL'), STOP_GRACE_MS);
      void removeJobContainers(run.id).catch(() => {});
    };
    if (abort.signal.aborted) interrupt();
    abort.signal.addEventListener('abort', interrupt, { once: true });
    try {
      const drained = [child.stdout, child.stderr].map(async (stream) => {
        for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) log.accept(line);
      });
      const code = await new Promise<number | null>((resolve, reject) => {
        child.on('error', (err) => reject(new Error(`Could not start act: ${err.message}`)));
        child.on('close', resolve);
      });
      await Promise.all(drained);
      return code;
    } finally {
      clearTimeout(kill);
      abort.signal.removeEventListener('abort', interrupt);
    }
  }
}
