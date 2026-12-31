import type { GitHubRepo, WebhookState } from '../shared/types.js';
import { SINGLE_FILES, WORKFLOW_DIR, type WorkflowFile } from './workflow.js';

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface ContentEntry {
  type: string;
  name: string;
  path: string;
  content?: string;
}

export interface CommitStatus {
  state: 'pending' | 'success' | 'failure' | 'error';
  context: string;
  description: string;
  target_url?: string;
}

const WEBHOOK_EVENTS = ['push', 'pull_request', 'release'];

interface Hook {
  id: number;
  active: boolean;
  events: string[];
  config: { url?: string };
  last_response?: { code: number | null };
}

export class GitHub {
  constructor(
    private readonly apiUrl: string,
    private readonly getToken: () => string | null,
  ) {}

  private async request<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const token = this.getToken();
    const res = await fetch(this.apiUrl + path, {
      method: init.method ?? 'GET',
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'build-killah',
        'x-github-api-version': '2022-11-28',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(init.body ? { 'content-type': 'application/json' } : {}),
      },
      body: init.body ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      throw new GitHubError(res.status, `GitHub answered ${res.status}: ${body.message ?? res.statusText}`);
    }
    return (res.status === 204 ? undefined : await res.json()) as T;
  }

  private async orNull<T>(promise: Promise<T>): Promise<T | null> {
    try {
      return await promise;
    } catch (err) {
      if (err instanceof GitHubError && (err.status === 404 || err.status === 422)) return null;
      throw err;
    }
  }

  async login(): Promise<string> {
    return (await this.request<{ login: string }>('/user')).login;
  }

  async listRepos(): Promise<GitHubRepo[]> {
    const repos: GitHubRepo[] = [];
    for (let page = 1; page <= 10; page++) {
      const batch = await this.request<{ full_name: string; private: boolean; default_branch: string }[]>(
        `/user/repos?per_page=100&sort=pushed&page=${page}`,
      );
      repos.push(...batch.map((r) => ({ fullName: r.full_name, private: r.private, defaultBranch: r.default_branch })));
      if (batch.length < 100) break;
    }
    return repos;
  }

  async getRepo(owner: string, repo: string): Promise<{ owner: string; repo: string; defaultBranch: string }> {
    const r = await this.request<{ name: string; owner: { login: string }; default_branch: string }>(`/repos/${owner}/${repo}`);
    return { owner: r.owner.login, repo: r.name, defaultBranch: r.default_branch };
  }

  /** Resolves a branch or tag name, or a full ref, to a commit. Branches win, as they do on GitHub. */
  async resolveRef(slug: string, name: string): Promise<{ ref: string; sha: string; title: string; actor: string } | null> {
    const candidates = name.startsWith('refs/') ? [name] : [`refs/heads/${name}`, `refs/tags/${name}`];
    for (const ref of candidates) {
      const short = ref.replace(/^refs\//, '').split('/').map(encodeURIComponent).join('/');
      const c = await this.orNull(
        this.request<{ sha: string; commit: { message: string; author?: { name?: string } }; author?: { login?: string } }>(
          `/repos/${slug}/commits/${short}`,
        ),
      );
      if (c) return { ref, sha: c.sha, title: c.commit.message.split('\n')[0], actor: c.author?.login ?? c.commit.author?.name ?? '' };
    }
    return null;
  }

  async getWorkflowFiles(slug: string, sha: string): Promise<WorkflowFile[]> {
    const contents = (p: string) =>
      this.orNull(this.request<ContentEntry | ContentEntry[]>(`/repos/${slug}/contents/${p}?ref=${encodeURIComponent(sha)}`));
    const listing = await contents(WORKFLOW_DIR);
    const paths = [
      ...SINGLE_FILES,
      ...(Array.isArray(listing) ? listing.filter((e) => e.type === 'file' && /\.ya?ml$/.test(e.name)).map((e) => e.path) : []),
    ];
    const files = await Promise.all(
      paths.map(async (path) => {
        const file = await contents(path.split('/').map(encodeURIComponent).join('/'));
        if (!file || Array.isArray(file) || file.content == null) return null;
        return { path, content: Buffer.from(file.content, 'base64').toString('utf8') };
      }),
    );
    return files.filter((f) => f !== null);
  }

  async pullRequestPaths(slug: string, number: number): Promise<string[] | null> {
    const paths: string[] = [];
    for (let page = 1; page <= 30; page++) {
      const batch = await this.request<{ filename: string }[]>(`/repos/${slug}/pulls/${number}/files?per_page=100&page=${page}`);
      paths.push(...batch.map((f) => f.filename));
      if (batch.length < 100) return paths;
    }
    return null;
  }

  async setCommitStatus(slug: string, sha: string, status: CommitStatus): Promise<void> {
    await this.request(`/repos/${slug}/statuses/${sha}`, { method: 'POST', body: status });
  }

  private async findWebhook(slug: string, url: string): Promise<Hook | undefined> {
    return (await this.request<Hook[]>(`/repos/${slug}/hooks?per_page=100`)).find((h) => h.config.url === url);
  }

  async webhookState(slug: string, url: string): Promise<WebhookState> {
    const hook = await this.findWebhook(slug, url);
    if (!hook) return { installed: false, problem: null };
    const code = hook.last_response?.code;
    let problem: string | null = null;
    if (!hook.active) problem = 'It is turned off on GitHub.';
    else if (!hook.events.includes('*') && WEBHOOK_EVENTS.some((e) => !hook.events.includes(e))) {
      problem = 'It does not send all the events that Builder needs.';
    } else if (code === 401) problem = 'Its secret is out of date.';
    // GitHub uses 0 when it could not connect.
    else if (code != null && (code < 200 || code > 299)) problem = 'The last event from GitHub did not reach Builder.';
    return { installed: true, problem };
  }

  /** Creates the webhook, or updates the one that already points at `url`. */
  async installWebhook(slug: string, url: string, secret: string): Promise<void> {
    const existing = await this.findWebhook(slug, url);
    const body = {
      active: true,
      events: WEBHOOK_EVENTS,
      config: { url, secret, content_type: 'json', insecure_ssl: '0' },
    };
    if (existing) {
      await this.request(`/repos/${slug}/hooks/${existing.id}`, { method: 'PATCH', body });
      // GitHub pings a new webhook only, and the old failure would stay as its last response.
      await this.request(`/repos/${slug}/hooks/${existing.id}/pings`, { method: 'POST' }).catch(() => {});
    } else await this.request(`/repos/${slug}/hooks`, { method: 'POST', body: { name: 'web', ...body } });
  }
}
