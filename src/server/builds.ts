import { Cron } from 'croner';
import type { Project, Run } from '../shared/types.js';
import type { GitHub } from './github.js';
import type { Runner } from './runner.js';
import type { Store } from './store.js';
import { generateConfig, parseWorkflow, shouldTrigger, skipsCi, type TriggerEvent } from './workflow.js';

export class UserError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

type Payload = Record<string, any>;

const slug = (p: Project) => `${p.owner}/${p.repo}`;

/** Connects projects to GitHub: reads their config files, and turns events into queued runs. */
export class Builds {
  private crons: Cron[] = [];

  constructor(
    private readonly store: Store,
    private readonly github: GitHub,
    private readonly runner: Runner,
  ) {}

  async addProject(fullName: string): Promise<Project> {
    const match = fullName.trim().match(/^(?:https?:\/\/[^/]+\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
    if (!match) throw new UserError('Enter the repository as owner/name.');
    const repo = await this.github.getRepo(match[1], match[2]);
    if (this.store.findProject(repo.owner, repo.repo)) throw new UserError('This repository is already a project.', 409);
    const id = this.store.createProject(repo.owner, repo.repo, repo.defaultBranch);
    await this.sync(id).catch(() => {}); // The error is stored on the project and shown there.
    return this.store.getProject(id)!;
  }

  /** Regenerates the project configuration from the files on the default branch. */
  async sync(projectId: number): Promise<void> {
    const project = this.store.getProject(projectId)!;
    try {
      const { defaultBranch } = await this.github.getRepo(project.owner, project.repo);
      const head = await this.github.resolveRef(slug(project), `refs/heads/${defaultBranch}`);
      if (!head) throw new Error(`The branch ${defaultBranch} has no commits`);
      const files = await this.github.getWorkflowFiles(slug(project), head.sha);
      this.store.saveConfig(projectId, defaultBranch, generateConfig(files), head.sha);
    } catch (err) {
      this.store.saveSyncError(projectId, (err as Error).message);
      throw err;
    } finally {
      this.reschedule();
    }
  }

  /** Starts one workflow by hand, like "Run workflow" on GitHub. */
  async dispatch(project: Project, workflowPath: string, ref: string, inputs: Record<string, string>): Promise<Run> {
    const head = await this.github.resolveRef(slug(project), ref || project.defaultBranch);
    if (!head) throw new UserError(`There is no branch or tag named ${ref}.`);
    const file = (await this.github.getWorkflowFiles(slug(project), head.sha)).find((f) => f.path === workflowPath);
    if (!file) throw new UserError(`${workflowPath} does not exist on ${ref}.`);
    const { summary } = parseWorkflow(file);
    if (summary.error) throw new UserError(`${workflowPath}: ${summary.error}`);

    const values: Record<string, string | boolean> = {};
    for (const input of summary.inputs) {
      const value = inputs[input.name] ?? input.default ?? (input.type === 'boolean' ? 'false' : '');
      if (input.required && value === '') throw new UserError(`The input ${input.name} is required.`);
      if (input.options && value !== '' && !input.options.includes(value)) throw new UserError(`${value} is not an option for ${input.name}.`);
      values[input.name] = input.type === 'boolean' ? value === 'true' : value;
    }
    return this.enqueue(project, summary, 'workflow_dispatch', head, { ...this.basePayload(project, head.ref), inputs: values });
  }

  rerun(run: Run): Run {
    const copy = this.store.createRun({ ...run, payload: this.store.getPayload(run.id) });
    this.runner.pump();
    return copy;
  }

  /** Handles a verified webhook delivery. */
  async handleEvent(event: string, payload: Payload): Promise<Run[]> {
    const [owner, repo] = String(payload.repository?.full_name ?? '').split('/');
    const project = owner && repo ? this.store.findProject(owner, repo) : null;
    if (!project || !project.autoBuild) return [];

    if (event === 'push') {
      if (payload.deleted || !payload.head_commit) return [];
      const ref = String(payload.ref);
      if (ref === `refs/heads/${payload.repository.default_branch}`) await this.sync(project.id).catch(() => {});
      const message = String(payload.head_commit.message ?? '');
      if (skipsCi(message)) return [];
      // A new branch or a forced push may list too few commits, so its paths are treated as unknown.
      const commits: Payload[] = payload.commits ?? [];
      const known = !payload.created && !payload.forced && commits.length > 0 && commits.length < 2048;
      const paths = known ? [...new Set(commits.flatMap((c) => [...(c.added ?? []), ...(c.modified ?? []), ...(c.removed ?? [])]))] : null;
      return this.trigger(project, { name: 'push', ref, paths }, payload, {
        ref,
        sha: String(payload.head_commit.id),
        title: message.split('\n')[0],
        actor: String(payload.sender?.login ?? payload.pusher?.name ?? ''),
      });
    }

    if (event === 'pull_request') {
      const pr = payload.pull_request;
      // A fork can change the workflow file, and would then receive the secrets of this project.
      if (!pr || pr.head?.repo?.full_name !== payload.repository.full_name) return [];
      const paths = await this.github.pullRequestPaths(slug(project), pr.number).catch(() => null);
      const trigger: TriggerEvent = { name: 'pull_request', ref: `refs/heads/${pr.head.ref}`, base: pr.base.ref, action: payload.action, paths };
      return this.trigger(project, trigger, payload, {
        ref: `refs/pull/${pr.number}/merge`,
        sha: pr.head.sha,
        title: `#${pr.number} ${pr.title}`,
        actor: String(payload.sender?.login ?? ''),
      });
    }

    if (event === 'release') {
      const ref = `refs/tags/${payload.release.tag_name}`;
      const head = await this.github.resolveRef(slug(project), ref);
      if (!head) return [];
      return this.trigger(project, { name: 'release', ref, action: payload.action, paths: null }, payload, {
        ...head,
        title: `Release ${payload.release.name || payload.release.tag_name}`,
        actor: String(payload.sender?.login ?? ''),
      });
    }
    return [];
  }

  reschedule(): void {
    for (const cron of this.crons) cron.stop();
    this.crons = [];
    for (const project of this.store.listProjects()) {
      if (!project.autoBuild) continue;
      for (const workflow of project.config.workflows) {
        for (const pattern of workflow.crons) {
          try {
            this.crons.push(new Cron(pattern, { timezone: 'UTC' }, () => this.runScheduled(project.id, workflow.path, pattern)));
          } catch (err) {
            console.error(`Ignoring the schedule "${pattern}" in ${slug(project)}: ${(err as Error).message}`);
          }
        }
      }
    }
  }

  stop(): void {
    for (const cron of this.crons) cron.stop();
  }

  private async runScheduled(projectId: number, path: string, schedule: string): Promise<void> {
    try {
      const project = this.store.getProject(projectId);
      if (!project) return;
      const head = await this.github.resolveRef(slug(project), `refs/heads/${project.defaultBranch}`);
      const workflow = project.config.workflows.find((w) => w.path === path);
      if (head && workflow) this.enqueue(project, workflow, 'schedule', head, { ...this.basePayload(project, head.ref), schedule });
    } catch (err) {
      console.error(`The scheduled build of project ${projectId} could not start:`, (err as Error).message);
    }
  }

  private async trigger(
    project: Project, event: TriggerEvent, payload: Payload,
    head: { ref: string; sha: string; title: string; actor: string },
  ): Promise<Run[]> {
    const files = await this.github.getWorkflowFiles(slug(project), head.sha);
    const runs: Run[] = [];
    for (const file of files) {
      const { on, summary } = parseWorkflow(file);
      if (!summary.error && shouldTrigger(on, event)) runs.push(this.enqueue(project, summary, event.name, head, payload));
    }
    return runs;
  }

  private enqueue(
    project: Project, workflow: { path: string; name: string }, event: string,
    head: { ref: string; sha: string; title: string; actor: string }, payload: Payload,
  ): Run {
    const run = this.store.createRun({
      projectId: project.id,
      workflowPath: workflow.path,
      workflowName: workflow.name,
      event,
      ref: head.ref,
      sha: head.sha,
      title: head.title,
      actor: head.actor,
      payload,
    });
    this.runner.pump();
    return this.store.getRun(run.id)!;
  }

  private basePayload(project: Project, ref: string): Payload {
    return {
      ref,
      repository: {
        name: project.repo,
        full_name: slug(project),
        default_branch: project.defaultBranch,
        owner: { login: project.owner, name: project.owner },
      },
      sender: { login: project.owner },
    };
  }
}
