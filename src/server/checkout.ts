import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { checkoutNeeds } from './workflow.js';

export interface CheckoutOptions {
  dir: string;
  serverUrl: string;
  slug: string;
  ref: string;
  sha: string;
  workflowPath: string;
  token: string | null;
  signal: AbortSignal;
  onOutput: (text: string) => void;
}

/** Clones one commit. The token is passed through the environment, so it is never in argv or in .git/config. */
export async function checkout(o: CheckoutOptions): Promise<string> {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: path.dirname(o.dir),
    GIT_TERMINAL_PROMPT: '0',
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(https?_proxy|no_proxy|SSL_CERT_FILE|GIT_SSL_CAINFO)$/i.test(k))),
  };
  const config: [string, string][] = [['advice.detachedHead', 'false'], ['init.defaultBranch', 'main']];
  if (o.token) {
    const basic = Buffer.from(`x-access-token:${o.token}`).toString('base64');
    config.push([`http.${o.serverUrl}/.extraheader`, `AUTHORIZATION: basic ${basic}`]);
  }
  env.GIT_CONFIG_COUNT = String(config.length);
  config.forEach(([k, v], i) => Object.assign(env, { [`GIT_CONFIG_KEY_${i}`]: k, [`GIT_CONFIG_VALUE_${i}`]: v }));

  const git = (...args: string[]) =>
    new Promise<void>((resolve, reject) => {
      o.onOutput(`$ git ${args.join(' ')}`);
      const child = spawn('git', ['-C', o.dir, ...args], { env, signal: o.signal, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.on('data', (d) => o.onOutput(String(d)));
      child.stderr.on('data', (d) => o.onOutput(String(d)));
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`git ${args[0]} failed with exit code ${code}`))));
    });

  await git('init', '--quiet');
  await git('remote', 'add', 'origin', `${o.serverUrl}/${o.slug}`);
  await git('fetch', '--quiet', '--no-tags', '--depth=1', 'origin', o.sha);
  const name = o.ref.replace(/^refs\/(heads|tags)\//, '');
  if (o.ref.startsWith('refs/heads/')) await git('checkout', '--quiet', '-B', name, o.sha);
  else await git('checkout', '--quiet', '--detach', o.sha);
  if (o.ref.startsWith('refs/tags/')) await git('tag', '--force', name, o.sha);

  const file = path.join(o.dir, o.workflowPath);
  const content = await readFile(file, 'utf8').catch(() => {
    throw new Error(`${o.workflowPath} does not exist at ${o.sha.slice(0, 7)}`);
  });
  const needs = checkoutNeeds(content);
  if (needs.history) await git('fetch', '--quiet', '--unshallow', '--tags', '--force', 'origin', '+refs/heads/*:refs/remotes/origin/*');
  if (needs.submodules) await git('submodule', 'update', '--init', '--depth=1', ...(needs.submodules === 'recursive' ? ['--recursive'] : []));
  if (needs.lfs) await git('lfs', 'pull');
  return content;
}
