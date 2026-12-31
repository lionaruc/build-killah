import type { Run } from '../shared/types.js';
import { type CommitStatus, type GitHub, GitHubError } from './github.js';

function duration(run: Run): string {
  if (!run.startedAt || !run.finishedAt) return '';
  const seconds = Math.max(0, Math.round((Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000));
  return seconds < 60 ? ` after ${seconds}s` : ` after ${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** The mark that GitHub shows next to the commit of a run. */
export function commitStatus(run: Run, publicUrl: string | null): CommitStatus {
  const [state, text] = {
    queued: ['pending', 'is waiting in the queue'],
    running: ['pending', 'is running'],
    success: ['success', `succeeded${duration(run)}`],
    failure: ['failure', `failed${duration(run)}`],
    cancelled: ['error', 'was cancelled'],
  }[run.status] as [CommitStatus['state'], string];
  // One entry per workflow file and branch, so that a new build replaces the result of the one before.
  const workflow = run.workflowPath.split('/').at(-1)!.replace(/^\./, '').replace(/\.ya?ml$/, '');
  const source = run.ref.startsWith('refs/pull/') ? 'pull request' : run.ref.replace(/^refs\/(heads|tags)\//, '');
  return {
    state,
    context: `Builder / ${workflow} (${source})`.slice(0, 255),
    description: `Build #${run.number} ${text}`,
    ...(publicUrl ? { target_url: `${publicUrl}/builds/${run.id}` } : {}),
  };
}

/** Reports builds to GitHub in the background. A problem there never affects the build itself. */
export class StatusReporter {
  private readonly latest = new Map<string, { slug: string; sha: string; status: CommitStatus }>();
  private readonly active = new Map<string, Promise<void>>();

  constructor(
    private readonly github: Pick<GitHub, 'setCommitStatus'>,
    private readonly publicUrl: string | null,
    private readonly retryMs = 5_000,
  ) {}

  report(run: Run): void {
    const status = commitStatus(run, this.publicUrl);
    const key = `${run.project} ${run.sha} ${status.context}`;
    this.latest.set(key, { slug: run.project, sha: run.sha, status });
    // One request at a time per entry, because GitHub shows whichever arrived last.
    if (!this.active.has(key)) this.active.set(key, this.send(key));
  }

  /** Waits for the open reports, for a clean shutdown. */
  async flush(timeoutMs: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all(this.active.values()), new Promise((r) => (timer = setTimeout(r, timeoutMs)))]);
    clearTimeout(timer);
  }

  private async send(key: string): Promise<void> {
    await Promise.resolve(); // A build that starts at once skips the "waiting" report.
    for (let next = this.latest.get(key); next; next = this.latest.get(key)) {
      this.latest.delete(key);
      for (let attempt = 1; ; attempt++) {
        try {
          await this.github.setCommitStatus(next.slug, next.sha, next.status);
          break;
        } catch (err) {
          const permanent = err instanceof GitHubError && err.status < 500 && err.status !== 429;
          if (permanent || attempt === 4) {
            console.error(`Could not report the build status to ${next.slug}:`, (err as Error).message);
            break;
          }
          await new Promise((r) => setTimeout(r, this.retryMs * attempt));
          if (this.latest.has(key)) break; // A newer status replaces this one.
        }
      }
    }
    this.active.delete(key);
  }
}
