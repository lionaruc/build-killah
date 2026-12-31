import { afterEach, expect, it, vi } from 'vitest';
import { GitHub } from '../src/server/github.js';

const URL = 'https://builder.test/api/webhooks/github';
const hook = (over = {}) => ({
  id: 5, active: true, events: ['push', 'pull_request', 'release'], config: { url: URL }, last_response: { code: 202 }, ...over,
});

/** Answers like GitHub for a repository with these webhooks, and records the changes. */
function fakeGitHub(hooks: unknown[]) {
  const changes: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: { method: string }) => {
    if (init.method === 'GET') return Response.json(hooks);
    changes.push(`${init.method} ${url}`);
    return url.endsWith('/pings') ? new Response(null, { status: 204 }) : Response.json({});
  });
  return { github: new GitHub('', () => 'token'), changes };
}
const state = (...hooks: unknown[]) => fakeGitHub(hooks).github.webhookState('acme/app', URL);

afterEach(() => vi.unstubAllGlobals());

it('reports whether the webhook is installed and works', async () => {
  expect(await state()).toEqual({ installed: false, problem: null });
  expect(await state(hook({ config: { url: 'https://other.test' } }))).toEqual({ installed: false, problem: null });
  expect(await state(hook())).toEqual({ installed: true, problem: null });
  expect(await state(hook({ last_response: { code: null } }))).toEqual({ installed: true, problem: null });
  expect(await state(hook({ events: ['*'] }))).toEqual({ installed: true, problem: null });
  expect((await state(hook({ active: false }))).problem).toMatch(/turned off/);
  expect((await state(hook({ events: ['push'] }))).problem).toMatch(/events/);
  expect((await state(hook({ last_response: { code: 401 } }))).problem).toMatch(/secret/);
  expect((await state(hook({ last_response: { code: 0 } }))).problem).toMatch(/did not reach/);
});

it('creates the webhook once, and updates it after that', async () => {
  const first = fakeGitHub([]);
  await first.github.installWebhook('acme/app', URL, 's');
  expect(first.changes).toEqual(['POST /repos/acme/app/hooks']);

  const second = fakeGitHub([hook()]);
  await second.github.installWebhook('acme/app', URL, 's');
  expect(second.changes).toEqual(['PATCH /repos/acme/app/hooks/5', 'POST /repos/acme/app/hooks/5/pings']);
});
