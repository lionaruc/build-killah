import type { CleanupResult, CleanupSettings, Job, Project, ProjectConfig, Requirement, Run, RunStatus, Variable } from '../shared/types.js';
import { DEFAULT_CLEANUP } from './cleanup.js';
import type { Vault } from './crypto.js';
import type { Db } from './db.js';

type Row = Record<string, any>;

export interface NewRun {
  projectId: number;
  workflowPath: string;
  workflowName: string;
  event: string;
  ref: string;
  sha: string;
  title: string;
  actor: string;
  payload: unknown;
}

const RUN_SELECT = `SELECT r.id, r.project_id, p.owner || '/' || p.repo AS project, r.number, r.workflow_path, r.workflow_name,
  r.event, r.ref, r.sha, r.title, r.actor, r.status, r.error, r.jobs, r.created_at, r.started_at, r.finished_at
  FROM runs r JOIN projects p ON p.id = r.project_id`;

function toRun(row: Row): Run {
  return {
    id: row.id,
    projectId: row.project_id,
    project: row.project,
    number: row.number,
    workflowPath: row.workflow_path,
    workflowName: row.workflow_name,
    event: row.event,
    ref: row.ref,
    sha: row.sha,
    title: row.title,
    actor: row.actor,
    status: row.status,
    error: row.error,
    jobs: JSON.parse(row.jobs) as Job[],
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

const now = () => new Date().toISOString();

export class Store {
  /** Called after a build is queued, starts or ends, unless a newer build has replaced it. */
  onRunStatus: (run: Run) => void = () => {};

  constructor(
    private readonly db: Db,
    private readonly vault: Vault,
  ) {}

  // ---- Projects ----

  private toProject(row: Row): Project {
    const config = JSON.parse(row.config) as ProjectConfig;
    const defined = new Map(this.listVariables(row.id).map((v) => [v.key, v.secret]));
    const last = this.db.prepare(`${RUN_SELECT} WHERE r.project_id = ? ORDER BY r.id DESC LIMIT 1`).get(row.id);
    return {
      id: row.id,
      owner: row.owner,
      repo: row.repo,
      defaultBranch: row.default_branch,
      autoBuild: row.auto_build === 1,
      exposeToken: row.expose_token === 1,
      config,
      configSha: row.config_sha,
      syncedAt: row.synced_at,
      syncError: row.sync_error,
      // A plain variable does not satisfy a `secrets.X` reference, and the other way round.
      missing: config.requirements.filter((r: Requirement) => defined.get(r.key) !== r.secret),
      lastRun: last ? toRun(last) : null,
    };
  }

  listProjects(): Project[] {
    return this.db
      .prepare('SELECT * FROM projects ORDER BY owner, repo')
      .all()
      .map((r) => this.toProject(r));
  }

  getProject(id: number): Project | null {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
    return row ? this.toProject(row) : null;
  }

  findProject(owner: string, repo: string): Project | null {
    const row = this.db.prepare('SELECT * FROM projects WHERE owner = ? AND repo = ?').get(owner, repo);
    return row ? this.toProject(row) : null;
  }

  createProject(owner: string, repo: string, defaultBranch: string): number {
    const result = this.db
      .prepare('INSERT INTO projects (owner, repo, default_branch, created_at) VALUES (?, ?, ?, ?)')
      .run(owner, repo, defaultBranch, now());
    return Number(result.lastInsertRowid);
  }

  updateProject(id: number, patch: { autoBuild?: boolean; exposeToken?: boolean }): void {
    if (patch.autoBuild !== undefined) this.db.prepare('UPDATE projects SET auto_build = ? WHERE id = ?').run(+patch.autoBuild, id);
    if (patch.exposeToken !== undefined) this.db.prepare('UPDATE projects SET expose_token = ? WHERE id = ?').run(+patch.exposeToken, id);
  }

  saveConfig(id: number, defaultBranch: string, config: ProjectConfig, sha: string): void {
    this.db
      .prepare('UPDATE projects SET default_branch = ?, config = ?, config_sha = ?, synced_at = ?, sync_error = NULL WHERE id = ?')
      .run(defaultBranch, JSON.stringify(config), sha, now(), id);
  }

  saveSyncError(id: number, message: string): void {
    this.db.prepare('UPDATE projects SET sync_error = ? WHERE id = ?').run(message, id);
  }

  deleteProject(id: number): void {
    this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  }

  // ---- Variables ----

  listVariables(projectId: number): Variable[] {
    return this.db
      .prepare('SELECT * FROM variables WHERE project_id = ? ORDER BY key')
      .all(projectId)
      .map((row: Row) => ({
        key: row.key,
        secret: row.secret === 1,
        value: row.secret === 1 ? null : this.vault.decrypt(row.value, `variable:${projectId}:${row.key}`),
        updatedAt: row.updated_at,
      }));
  }

  /** Decrypted values, for the runner only. */
  resolveVariables(projectId: number): { secrets: Record<string, string>; vars: Record<string, string> } {
    const out = { secrets: {} as Record<string, string>, vars: {} as Record<string, string> };
    for (const row of this.db.prepare('SELECT * FROM variables WHERE project_id = ?').all(projectId) as Row[]) {
      const target = row.secret === 1 ? out.secrets : out.vars;
      target[row.key] = this.vault.decrypt(row.value, `variable:${projectId}:${row.key}`);
    }
    return out;
  }

  setVariable(projectId: number, key: string, value: string, secret: boolean): void {
    this.db
      .prepare(
        `INSERT INTO variables (project_id, key, value, secret, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (project_id, key) DO UPDATE SET value = excluded.value, secret = excluded.secret, updated_at = excluded.updated_at`,
      )
      .run(projectId, key, this.vault.encrypt(value, `variable:${projectId}:${key}`), +secret, now());
  }

  deleteVariable(projectId: number, key: string): void {
    this.db.prepare('DELETE FROM variables WHERE project_id = ? AND key = ?').run(projectId, key);
  }

  // ---- Runs ----

  createRun(run: NewRun): Run {
    const result = this.db
      .prepare(
        `INSERT INTO runs (project_id, number, workflow_path, workflow_name, event, ref, sha, title, actor, payload, created_at)
         VALUES (?, (SELECT COALESCE(MAX(number), 0) + 1 FROM runs WHERE project_id = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.projectId, run.projectId, run.workflowPath, run.workflowName, run.event, run.ref, run.sha,
        run.title, run.actor, JSON.stringify(run.payload), now(),
      );
    const created = this.getRun(Number(result.lastInsertRowid))!;
    this.onRunStatus(created);
    return created;
  }

  getRun(id: number): Run | null {
    const row = this.db.prepare(`${RUN_SELECT} WHERE r.id = ?`).get(id);
    return row ? toRun(row) : null;
  }

  getPayload(id: number): Record<string, unknown> {
    return JSON.parse((this.db.prepare('SELECT payload FROM runs WHERE id = ?').get(id) as Row).payload);
  }

  listRuns(options: { projectId?: number; limit: number }): Run[] {
    const where = options.projectId ? 'WHERE r.project_id = ?' : '';
    const args = options.projectId ? [options.projectId, options.limit] : [options.limit];
    return this.db.prepare(`${RUN_SELECT} ${where} ORDER BY r.id DESC LIMIT ?`).all(...args).map(toRun);
  }

  runsByStatus(status: RunStatus): Run[] {
    return this.db.prepare(`${RUN_SELECT} WHERE r.status = ? ORDER BY r.id`).all(status).map(toRun);
  }

  startRun(id: number): void {
    this.db.prepare(`UPDATE runs SET status = 'running', started_at = ? WHERE id = ?`).run(now(), id);
    this.notify(id);
  }

  saveJobs(id: number, jobs: Job[]): void {
    this.db.prepare('UPDATE runs SET jobs = ? WHERE id = ?').run(JSON.stringify(jobs), id);
  }

  finishRun(id: number, status: RunStatus, error: string | null): void {
    this.db.prepare('UPDATE runs SET status = ?, error = ?, finished_at = ? WHERE id = ?').run(status, error, now(), id);
    this.notify(id);
  }

  private notify(id: number): void {
    const run = this.getRun(id);
    if (run && !this.isSuperseded(run)) this.onRunStatus(run);
  }

  /** True when a newer build of the same workflow, commit and branch exists. Its result is the one that counts. */
  private isSuperseded(run: Run): boolean {
    return !!this.db
      .prepare(
        `SELECT 1 FROM runs WHERE project_id = ? AND id > ? AND sha = ? AND workflow_path = ?
         AND (ref = ? OR (ref LIKE 'refs/pull/%' AND ? LIKE 'refs/pull/%')) LIMIT 1`,
      )
      .get(run.projectId, run.id, run.sha, run.workflowPath, run.ref, run.ref);
  }

  runsFinishedBefore(iso: string): number[] {
    return this.db.prepare('SELECT id FROM runs WHERE finished_at < ?').all(iso).map((row: Row) => row.id);
  }

  // ---- Cleanup ----

  touchImage(image: string, at = Date.now()): void {
    this.db
      .prepare('INSERT INTO image_use (image, last_used) VALUES (?, ?) ON CONFLICT (image) DO UPDATE SET last_used = excluded.last_used')
      .run(image, at);
  }

  imageLastUsed(images: string[]): number | null {
    const marks = images.map(() => '?').join(', ');
    return (this.db.prepare(`SELECT MAX(last_used) AS at FROM image_use WHERE image IN (${marks})`).get(...images) as Row).at;
  }

  /** Drops the records of images that no longer exist. Recent ones stay, as they may belong to a build in progress. */
  forgetImages(existing: Set<string>): void {
    const old = this.db.prepare('SELECT image FROM image_use WHERE last_used < ?').all(Date.now() - 24 * 60 * 60 * 1000);
    for (const { image } of old as Row[]) if (!existing.has(image)) this.db.prepare('DELETE FROM image_use WHERE image = ?').run(image);
  }

  getCleanupSettings(): CleanupSettings {
    return { ...DEFAULT_CLEANUP, ...JSON.parse(this.getSetting('cleanup') ?? '{}') };
  }

  saveCleanupSettings(settings: CleanupSettings): void {
    this.setSetting('cleanup', JSON.stringify(settings));
  }

  getCleanupResult(): CleanupResult | null {
    return JSON.parse(this.getSetting('last_cleanup') ?? 'null');
  }

  saveCleanupResult(result: CleanupResult): void {
    this.setSetting('last_cleanup', JSON.stringify(result));
  }

  // ---- Settings (encrypted) ----

  getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as Row | undefined;
    return row ? this.vault.decrypt(row.value, `setting:${key}`) : null;
  }

  setSetting(key: string, value: string | null): void {
    if (value === null) this.db.prepare('DELETE FROM settings WHERE key = ?').run(key);
    else {
      this.db
        .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
        .run(key, this.vault.encrypt(value, `setting:${key}`));
    }
  }
}
