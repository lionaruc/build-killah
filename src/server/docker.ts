import { execFile } from 'node:child_process';
import { statfs } from 'node:fs/promises';
import http from 'node:http';
import { promisify } from 'node:util';
import type { Storage } from '../shared/types.js';

const exec = promisify(execFile);

export async function docker(args: string[], timeoutMs = 60_000): Promise<string> {
  try {
    const { stdout } = await exec('docker', args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr?.trim();
    throw new Error(stderr || (err as Error).message);
  }
}

export async function diskSpace(dir: string): Promise<{ total: number; free: number }> {
  const s = await statfs(dir);
  return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
}

export async function storage(dataDir: string): Promise<Storage> {
  const disk = await diskSpace(dataDir);
  try {
    const out = await docker(['system', 'df', '--format', '{{json .}}']);
    const rows = out.trim().split('\n').map((l) => JSON.parse(l) as Record<string, string>);
    return {
      disk,
      docker: rows.map((r) => ({ type: r.Type, count: r.TotalCount, size: r.Size, reclaimable: r.Reclaimable })),
      dockerError: null,
    };
  } catch (err) {
    return { disk, docker: [], dockerError: (err as Error).message };
  }
}

const PRUNE_LIMIT_MS = 30 * 60_000;

/** Removes stopped containers, unused images and the build cache. */
export async function prune(): Promise<void> {
  await docker(['container', 'prune', '--force'], PRUNE_LIMIT_MS);
  await docker(['image', 'prune', '--all', '--force'], PRUNE_LIMIT_MS);
  await docker(['builder', 'prune', '--all', '--force'], PRUNE_LIMIT_MS);
}

export async function pruneOldBuildCache(hours: number): Promise<void> {
  await docker(['builder', 'prune', '--all', '--force', '--filter', `until=${hours}h`], PRUNE_LIMIT_MS);
}

/**
 * Deletes the least recently used build cache until at most `maxBytes` are left, and returns the freed bytes.
 * This calls the API, because the CLI has a different option for this with and without the buildx plugin.
 */
export async function pruneBuildCache(maxBytes: number): Promise<number> {
  const host = process.env.DOCKER_HOST || 'unix:///var/run/docker.sock';
  if (!host.startsWith('unix://')) throw new Error('The build cache limit needs a Docker daemon on a Unix socket.');
  const version = (await docker(['version', '--format', '{{.Server.APIVersion}}'])).trim();
  // Before API 1.48 this option had another name.
  const option = Number(version.split('.')[1]) >= 48 ? 'max-used-space' : 'keep-storage';
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath: host.slice('unix://'.length), method: 'POST', path: `/v${version}/build/prune?all=true&${option}=${Math.round(maxBytes)}` },
      (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('error', reject);
        res.on('end', () => {
          const data = JSON.parse(body || '{}');
          if (res.statusCode === 200) resolve(data.SpaceReclaimed ?? 0);
          else reject(new Error(data.message ?? `Docker answered ${res.statusCode}`));
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function removeAll(kind: 'container' | 'volume', filter: string): Promise<void> {
  const ids = (await docker([kind, 'ls', ...(kind === 'container' ? ['--all'] : []), '--quiet', '--filter', filter])).split('\n').filter(Boolean);
  if (ids.length) await docker([kind, 'rm', '--force', ...ids]);
}

export const RUN_LABEL = 'build-killah.run';

/** Removes job containers that a cancelled or crashed build left behind. */
export async function removeJobContainers(runId?: number): Promise<void> {
  await removeAll('container', `label=${RUN_LABEL}${runId === undefined ? '' : `=${runId}`}`);
}

/** docker/setup-buildx-action leaves its builder running when a job is killed before its post step. */
export async function removeBuildxBuilders(): Promise<void> {
  await removeAll('container', 'name=buildx_buildkit_');
  await removeAll('volume', 'name=buildx_buildkit_');
}
