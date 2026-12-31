import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { imageKey, usedImages } from '../src/server/cleanup.js';
import { createVault } from '../src/server/crypto.js';
import { openDb } from '../src/server/db.js';
import { Store } from '../src/server/store.js';

it('gives every spelling of an image one key', () => {
  expect(['node', 'library/node', 'docker.io/library/node:latest'].map(imageKey)).toEqual(Array(3).fill('node:latest'));
  expect(imageKey('localhost:5000/a/b')).toBe('localhost:5000/a/b:latest');
  expect(imageKey('a/b:1@sha256:abc')).toBe('sha256:abc');
});

it('reads used images from Docker events', () => {
  expect(usedImages({ Type: 'container', Action: 'create', Actor: { ID: 'c1', Attributes: { image: 'busybox' } } })).toEqual(['busybox:latest']);
  expect(usedImages({ Type: 'image', Action: 'tag', Actor: { ID: 'sha256:1', Attributes: { name: 'a/b:1' } } })).toEqual(['sha256:1', 'a/b:1']);
  expect(usedImages({ Type: 'image', Action: 'delete', Actor: { ID: 'sha256:1' } })).toEqual([]);
  expect(usedImages({ Type: 'container', Action: 'destroy', Actor: { Attributes: { image: 'busybox' } } })).toEqual([]);
});

it('remembers the latest use and forgets images that are gone', () => {
  const store = new Store(openDb(mkdtempSync(path.join(tmpdir(), 'store-'))), createVault('x'.repeat(32)));
  store.touchImage('a:1', 1000);
  store.touchImage('sha256:1', 2000);
  store.touchImage('new:1');
  expect(store.imageLastUsed(['a:1', 'sha256:1'])).toBe(2000);
  expect(store.imageLastUsed(['b:1'])).toBeNull();
  store.forgetImages(new Set(['a:1']));
  expect(store.imageLastUsed(['a:1'])).toBe(1000);
  expect(store.imageLastUsed(['sha256:1'])).toBeNull();
  expect(store.imageLastUsed(['new:1'])).not.toBeNull();
  expect(store.getCleanupSettings()).toEqual({ enabled: true, imageDays: 14, cacheGb: 50, logDays: 90 });
});
