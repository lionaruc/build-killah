import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Config } from '../src/server/config.js';
import { createVault } from '../src/server/crypto.js';
import { openDb } from '../src/server/db.js';
import { type CommitStatus, GitHubError } from '../src/server/github.js';
import { Runner } from '../src/server/runner.js';
import { commitStatus, StatusReporter } from '../src/server/status.js';
import { Store } from '../src/server/store.js';
import type { Run } from '../src/shared/types.js';

const run = (over: Partial<Run> = {}): Run => ({
  id: 7, projectId: 1, project: 'acme/app', number: 3, workflowPath: '.builder/workflows/deploy.yml', workflowName: 'Deploy', event: 'push',
  ref: 'refs/heads/main', sha: 'abc', title: 't', actor: 'a', status: 'queued', error: null, jobs: [], createdAt: '', startedAt: null, finishedAt: null, ...over,
});
const settle = () => new Promise((r) => setTimeout(r, 30));

it('describes a build as a commit status', () => {
  const done = run({ status: 'success', startedAt: '2026-01-01T00:00:00Z', finishedAt: '2026-01-01T00:03:12Z' });
  expect(commitStatus(done, 'https://b.test')).toEqual({
    state: 'success', context: 'Builder / deploy (main)', description: 'Build #3 succeeded after 3m 12s', target_url: 'https://b.test/builds/7',
  });
  expect(commitStatus(run({ status: 'cancelled' }), null)).toMatchObject({ state: 'error' });
  expect(commitStatus(run(), null)).not.toHaveProperty('target_url');
  expect(commitStatus(run({ ref: 'refs/pull/2/merge', workflowPath: '.builder.yml' }), null).context).toBe('Builder / builder (pull request)');
});

it('sends statuses in order and skips outdated ones', async () => {
  const sent: string[] = [];
  let release = () => {};
  const setCommitStatus = vi.fn(async (_slug: string, _sha: string, s: CommitStatus) => {
    sent.push(s.description);
    if (sent.length === 1) await new Promise<void>((r) => (release = r));
  });
  const reporter = new StatusReporter({ setCommitStatus }, null, 1);
  reporter.report(run());
  reporter.report(run({ status: 'running' }));
  await settle();
  reporter.report(run({ status: 'failure' }));
  await settle();
  expect(sent).toEqual(['Build #3 is running']);
  release();
  await reporter.flush(1000);
  expect(sent).toEqual(['Build #3 is running', 'Build #3 failed']);
});

it('retries when GitHub is unavailable, but not when it refuses', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const flaky = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
  const first = new StatusReporter({ setCommitStatus: flaky }, null, 1);
  first.report(run());
  await first.flush(1000);
  expect(flaky).toHaveBeenCalledTimes(2);
  expect(log).not.toHaveBeenCalled();

  const refused = vi.fn().mockRejectedValue(new GitHubError(403, 'no access'));
  const second = new StatusReporter({ setCommitStatus: refused }, null, 1);
  second.report(run());
  await second.flush(1000);
  expect(refused).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledTimes(1);

  const limited = vi.fn().mockRejectedValueOnce(new GitHubError(429, 'slow down')).mockRejectedValueOnce(new GitHubError(502, 'bad')).mockResolvedValue(undefined);
  const third = new StatusReporter({ setCommitStatus: limited }, null, 1);
  third.report(run());
  await third.flush(1000);
  expect(limited).toHaveBeenCalledTimes(3);
  expect(log).toHaveBeenCalledTimes(1);
  log.mockRestore();
});

it('reports each change of a build, but not an old build that a newer one replaced', () => {
  const store = new Store(openDb(mkdtempSync(path.join(tmpdir(), 'builder-'))), createVault('x'.repeat(32)));
  const projectId = store.createProject('acme', 'app', 'main');
  const create = (over = {}) =>
    store.createRun({
      projectId, workflowPath: '.builder/workflows/deploy.yml', workflowName: 'Deploy', event: 'push', ref: 'refs/heads/main', sha: 'abc',
      title: 't', actor: 'a', payload: {}, ...over,
    });
  const seen: string[] = [];
  store.onRunStatus = (r) => seen.push(`${r.number} ${r.status}`);

  const old = create();
  store.startRun(old.id);
  const rerun = create({ event: 'workflow_dispatch' });
  expect(commitStatus(rerun, null).context).toBe(commitStatus(old, null).context);
  store.startRun(rerun.id);
  store.finishRun(rerun.id, 'success', null);
  store.finishRun(old.id, 'cancelled', 'secret detail');
  expect(seen).toEqual(['1 queued', '1 running', '2 queued', '2 running', '2 success']);

  // Another branch or commit has its own result.
  seen.length = 0;
  const first = create({ sha: 'def' });
  create({ sha: 'def', ref: 'refs/heads/dev' });
  create({ sha: 'fed' });
  new Runner({ dataDir: '' } as Config, store, () => null).cancel(first.id, 'secret detail');
  expect(seen).toEqual(['3 queued', '4 queued', '5 queued', '3 cancelled']);
  expect(JSON.stringify(commitStatus(store.getRun(first.id)!, null))).not.toContain('secret detail');
});
