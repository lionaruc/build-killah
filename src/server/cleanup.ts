import { spawn, type ChildProcess } from 'node:child_process';
import { access, rm } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import type { CleanupSettings } from '../shared/types.js';
import { docker, pruneBuildCache } from './docker.js';
import type { Store } from './store.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const IMAGE_ACTIONS = new Set(['pull', 'tag', 'load', 'import', 'push', 'create']);

export const DEFAULT_CLEANUP: CleanupSettings = { enabled: true, imageDays: 14, cacheGb: 50, logDays: 90 };

/** One spelling per image: "docker.io/library/node" and "node" both become "node:latest". */
export function imageKey(ref: string): string {
  if (/^sha256:/.test(ref)) return ref;
  const digest = ref.indexOf('@sha256:');
  if (digest !== -1) return ref.slice(digest + 1);
  const name = ref.replace(/^(docker\.io|index\.docker\.io)\//, '').replace(/^library\//, '');
  return /:[^/]+$/.test(name) ? name : `${name}:latest`;
}

/** The images that a Docker event shows to be in use. */
export function usedImages(event: Record<string, any>): string[] {
  const { Type: type, Action: action, Actor: actor } = event;
  const refs =
    type === 'container' && action === 'create' ? [actor?.Attributes?.image]
    : type === 'image' && IMAGE_ACTIONS.has(action) ? [actor?.ID, actor?.Attributes?.name]
    : [];
  return [...new Set(refs.filter((r): r is string => typeof r === 'string' && r !== '').map(imageKey))];
}

/** Docker does not record when an image was last used, so this follows its events and keeps the times. */
export class ImageTracker {
  private child: ChildProcess | null = null;
  private stopped = false;
  private since: string | null = null;

  constructor(private readonly store: Store) {}

  start(): void {
    const args = ['events', '--format', '{{json .}}', '--filter', 'type=container', '--filter', 'type=image'];
    if (this.since) args.push('--since', this.since);
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    this.child = child;
    createInterface({ input: child.stdout }).on('line', (line) => {
      try {
        const event = JSON.parse(line);
        this.since = String(event.time);
        for (const key of usedImages(event)) this.store.touchImage(key);
      } catch (err) {
        console.error('Could not read a Docker event:', (err as Error).message);
      }
    });
    child.on('error', (err) => console.error('Could not follow Docker events:', err.message));
    // The daemon may restart; the events of the gap are requested with --since.
    child.on('close', () => {
      if (!this.stopped) setTimeout(() => !this.stopped && this.start(), 5000).unref();
    });
  }

  stop(): void {
    this.stopped = true;
    this.child?.kill();
  }
}

/** Removes images that nothing has used for `days`. An image seen for the first time counts as used now. */
export async function removeUnusedImages(store: Store, days: number, now = Date.now()): Promise<number> {
  const out = await docker(['image', 'ls', '--all', '--no-trunc', '--format', '{{json .}}']);
  const images = out.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { ID: string; Repository: string; Tag: string });
  let removed = 0;
  const known = new Set<string>();
  for (const image of images) {
    const tagged = image.Repository !== '<none>' && image.Tag !== '<none>';
    const ref = tagged ? `${image.Repository}:${image.Tag}` : image.ID;
    const keys = [imageKey(ref), image.ID];
    keys.forEach((k) => known.add(k));
    const lastUsed = store.imageLastUsed(keys);
    if (lastUsed === null) {
      store.touchImage(keys[0]);
    } else if (lastUsed < now - days * DAY_MS) {
      // Without --force, Docker refuses to remove an image that a container uses.
      await docker(['image', 'rm', ref], 10 * 60_000).then(() => removed++, () => {});
    }
  }
  store.forgetImages(known);
  return removed;
}

export interface CleanupDeps {
  store: Store;
  logFile: (runId: number) => string;
  /** False when other software shares the Docker daemon. Its images are not ours to delete. */
  dockerDedicated: boolean;
}

export async function runCleanup({ store, logFile, dockerDedicated }: CleanupDeps): Promise<void> {
  const settings = store.getCleanupSettings();
  const result = { at: new Date().toISOString(), images: 0, cacheBytes: 0, logs: 0, error: null as string | null };
  const errors: string[] = [];
  const attempt = (work: Promise<unknown>) => work.catch((err: Error) => void errors.push(err.message));

  if (settings.logDays > 0) {
    for (const id of store.runsFinishedBefore(new Date(Date.now() - settings.logDays * DAY_MS).toISOString())) {
      const file = logFile(id);
      if (await access(file).then(() => true, () => false)) {
        await attempt(rm(file, { force: true }).then(() => result.logs++));
      }
    }
  }
  if (dockerDedicated) {
    if (settings.imageDays > 0) {
      await attempt(docker(['container', 'prune', '--force', '--filter', `until=${settings.imageDays * 24}h`]));
      await attempt(removeUnusedImages(store, settings.imageDays).then((n) => (result.images = n)));
    }
    if (settings.cacheGb > 0) await attempt(pruneBuildCache(settings.cacheGb * 1e9).then((n) => (result.cacheBytes = n)));
  }
  result.error = errors[0] ?? null;
  store.saveCleanupResult(result);
}
