import { describe, expect, it } from 'vitest';
import { checkoutNeeds, generateConfig, globToRegExp, parseWorkflow, renameWorkflow, shouldTrigger, skipsCi } from '../src/server/workflow.js';

const on = (yaml: string) => parseWorkflow({ path: 'w.yml', content: `on:\n${yaml.replace(/^/gm, '  ')}\njobs: { a: { steps: [] } }` }).on;
const push = (ref: string, paths: string[] | null = null) => ({ name: 'push', ref, paths });

describe('generateConfig', () => {
  const config = generateConfig([
    {
      path: '.builder/workflows/a.yml',
      content: `
name: Docker
on:
  push: { branches: [main] }
  schedule: [{ cron: '0 3 * * *' }]
  workflow_dispatch:
    inputs:
      tag: { description: Tag, required: true, type: choice, options: [a, b] }
jobs:
  image:
    if: vars.ENABLED == 'yes'
    steps:
      # \${{ secrets.COMMENTED }}
      - uses: docker/login-action@v3
        with:
          username: \${{ secrets.docker_username }}
          password: \${{ secrets['DOCKER_PASSWORD'] }}
          token: \${{ secrets.GITHUB_TOKEN }}
      - run: echo "secrets.PLAIN_TEXT" \${{ vars.REGISTRY }}`,
    },
    { path: '.builder/workflows/b.yml', content: 'on: push\njobs: { a: { steps: [{ run: "${{ secrets.DOCKER_PASSWORD }}" }] } }' },
    { path: '.builder/workflows/c.yml', content: 'on: [push\njobs:' },
    { path: '.builder/workflows/d.yml', content: 'name: No jobs\non: push' },
  ]);

  it('lists the secrets and variables that the workflows use', () => {
    expect(config.requirements).toEqual([
      { key: 'DOCKER_PASSWORD', secret: true, usedIn: ['.builder/workflows/a.yml', '.builder/workflows/b.yml'] },
      { key: 'DOCKER_USERNAME', secret: true, usedIn: ['.builder/workflows/a.yml'] },
      { key: 'ENABLED', secret: false, usedIn: ['.builder/workflows/a.yml'] },
      { key: 'REGISTRY', secret: false, usedIn: ['.builder/workflows/a.yml'] },
    ]);
  });
  it('summarises triggers, inputs and jobs', () => {
    expect(config.workflows[0]).toMatchObject({
      name: 'Docker',
      events: ['push', 'schedule', 'workflow_dispatch'],
      triggers: ['push: branches main', 'schedule: 0 3 * * * (UTC)', 'manual'],
      crons: ['0 3 * * *'],
      inputs: [{ name: 'tag', required: true, type: 'choice', options: ['a', 'b'] }],
      jobs: [{ id: 'image', uses: ['docker/login-action@v3'] }],
    });
  });
  it('reports files it cannot use', () => {
    expect(config.workflows[2].error).toBeTruthy();
    expect(config.workflows[3].error).toBe('No jobs are defined');
  });
});

describe('shouldTrigger', () => {
  it('accepts every spelling of on', () => {
    for (const content of ['on: push', 'on: [push, release]', 'on: { push: }']) {
      const parsed = parseWorkflow({ path: 'w', content: `${content}\njobs: { a: {} }` });
      expect(shouldTrigger(parsed.on, push('refs/heads/x'))).toBe(true);
    }
  });
  it('applies branch and tag filters', () => {
    const branches = on('push: { branches: [main, "release/**", "!release/old"] }');
    expect(shouldTrigger(branches, push('refs/heads/main'))).toBe(true);
    expect(shouldTrigger(branches, push('refs/heads/release/a/b'))).toBe(true);
    expect(shouldTrigger(branches, push('refs/heads/release/old'))).toBe(false);
    expect(shouldTrigger(branches, push('refs/heads/dev'))).toBe(false);
    expect(shouldTrigger(branches, push('refs/tags/v1'))).toBe(false);
    const tags = on('push: { tags: ["v*"] }');
    expect(shouldTrigger(tags, push('refs/tags/v1.2'))).toBe(true);
    expect(shouldTrigger(tags, push('refs/heads/main'))).toBe(false);
  });
  it('applies path filters, and builds when the paths are unknown', () => {
    const paths = on('push: { paths: ["src/**"] }');
    expect(shouldTrigger(paths, push('refs/heads/main', ['src/a/b.ts']))).toBe(true);
    expect(shouldTrigger(paths, push('refs/heads/main', ['README.md']))).toBe(false);
    expect(shouldTrigger(paths, push('refs/heads/main', null))).toBe(true);
    const ignore = on('push: { paths-ignore: ["**.md"] }');
    expect(shouldTrigger(ignore, push('refs/heads/main', ['docs/a.md']))).toBe(false);
    expect(shouldTrigger(ignore, push('refs/heads/main', ['docs/a.md', 'x.ts']))).toBe(true);
  });
  it('applies pull request types and base branches', () => {
    const pr = { name: 'pull_request', ref: 'refs/heads/f', base: 'main', paths: null };
    expect(shouldTrigger(on('pull_request:'), { ...pr, action: 'opened' })).toBe(true);
    expect(shouldTrigger(on('pull_request:'), { ...pr, action: 'closed' })).toBe(false);
    expect(shouldTrigger(on('pull_request: { types: [closed] }'), { ...pr, action: 'closed' })).toBe(true);
    expect(shouldTrigger(on('pull_request: { branches: [dev] }'), { ...pr, action: 'opened' })).toBe(false);
  });
});

it('matches GitHub glob patterns', () => {
  const match = (p: string, s: string) => globToRegExp(p).test(s);
  expect(match('*', 'a/b')).toBe(false);
  expect(match('**', 'a/b')).toBe(true);
  expect(match('**/docs/**', 'docs/x')).toBe(true);
  expect(match('v[12].[0-9]+.[0-9]+', 'v1.10.3')).toBe(true);
  expect(match('v1.0', 'v1x0')).toBe(false);
  expect(match('*.jsx?', 'page.js')).toBe(true);
});

it('reads clone needs from actions/checkout', () => {
  const steps = (w: string) => `on: push\njobs: { a: { steps: [{ uses: actions/checkout@v4, with: { ${w} } }] } }`;
  expect(checkoutNeeds(steps('fetch-depth: 0'))).toEqual({ history: true, submodules: false, lfs: false });
  expect(checkoutNeeds(steps('submodules: recursive, lfs: true'))).toEqual({ history: false, submodules: 'recursive', lfs: true });
  expect(checkoutNeeds(steps('fetch-depth: 0, repository: a/b'))).toEqual({ history: false, submodules: false, lfs: false });
});

it('renames a workflow without changing its steps', () => {
  const content = '# note\nname: A\non: push\njobs:\n  a:\n    steps:\n      - run: |\n          echo "one"\n          echo two\n';
  expect(renameWorkflow(content, 'A 12')).toBe(content.replace('name: A', 'name: A 12'));
});

it('honours skip markers', () => {
  expect(skipsCi('fix [skip ci]')).toBe(true);
  expect(skipsCi('fix')).toBe(false);
});
