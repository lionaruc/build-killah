// Types shared by the API server and the admin UI.

export type RunStatus = 'queued' | 'running' | 'success' | 'failure' | 'cancelled';
export type StepStatus = 'pending' | 'running' | 'success' | 'failure' | 'skipped' | 'cancelled';

export interface WorkflowInput {
  name: string;
  description?: string;
  required: boolean;
  type: string;
  default?: string;
  options?: string[];
}

export interface WorkflowSummary {
  path: string;
  name: string;
  /** Event names, e.g. ["push", "workflow_dispatch"]. */
  events: string[];
  /** Human readable trigger list, e.g. "push: branches main". */
  triggers: string[];
  crons: string[];
  inputs: WorkflowInput[];
  jobs: { id: string; name: string; uses: string[] }[];
  error?: string;
}

/** A secret or variable that the workflows reference and the project should define. */
export interface Requirement {
  key: string;
  secret: boolean;
  usedIn: string[];
}

export interface ProjectConfig {
  workflows: WorkflowSummary[];
  requirements: Requirement[];
}

export interface Project {
  id: number;
  owner: string;
  repo: string;
  defaultBranch: string;
  autoBuild: boolean;
  exposeToken: boolean;
  config: ProjectConfig;
  configSha: string | null;
  syncedAt: string | null;
  syncError: string | null;
  /** Keys that the workflows reference but the project has not defined. */
  missing: Requirement[];
  lastRun: Run | null;
}

export interface Variable {
  key: string;
  secret: boolean;
  /** Never sent for secrets. */
  value: string | null;
  updatedAt: string;
}

export interface Step {
  name: string;
  status: StepStatus;
  startedAt?: string;
  finishedAt?: string;
}

export interface Job {
  id: string;
  name: string;
  status: StepStatus;
  steps: Step[];
}

export interface Run {
  id: number;
  projectId: number;
  project: string;
  number: number;
  workflowPath: string;
  workflowName: string;
  event: string;
  ref: string;
  sha: string;
  title: string;
  actor: string;
  status: RunStatus;
  error: string | null;
  jobs: Job[];
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface LogLine {
  /** Index into Run.jobs, then Job.steps. */
  j: number;
  s: number;
  t: string;
  m: string;
  k?: 'group' | 'endgroup' | 'error' | 'warning' | 'info';
}

export interface LogChunk {
  lines: LogLine[];
  next: number;
  more: boolean;
  /** True when there is no log file, for example because the cleanup deleted it. */
  missing: boolean;
}

export interface Settings {
  tokenSource: 'settings' | 'env' | null;
  tokenLogin: string | null;
  tokenError: string | null;
  webhookUrl: string | null;
  runnerImage: string;
  maxConcurrentBuilds: number;
  timeoutMinutes: number;
  cleanup: CleanupSettings;
  lastCleanup: CleanupResult | null;
  /** False when builds share a Docker daemon with other software; cleanup then only deletes logs. */
  dockerDedicated: boolean;
}

/** In each limit, 0 means that nothing is deleted. */
export interface CleanupSettings {
  enabled: boolean;
  imageDays: number;
  cacheGb: number;
  logDays: number;
}

export interface CleanupResult {
  at: string;
  images: number;
  cacheBytes: number;
  logs: number;
  error: string | null;
}

export interface Storage {
  disk: { total: number; free: number };
  docker: { type: string; count: string; size: string; reclaimable: string }[];
  dockerError: string | null;
}

export interface GitHubRepo {
  fullName: string;
  private: boolean;
  defaultBranch: string;
}

/** The webhook of a repository, as GitHub reports it. */
export interface WebhookState {
  installed: boolean;
  /** Why an installed webhook does not work, or null. Installing it again repairs it. */
  problem: string | null;
}
