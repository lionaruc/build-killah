import { createHmac } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createSessions, createVault, verifyWebhook } from '../src/server/crypto.js';
import { createMasker, readLog, RunLog } from '../src/server/runlog.js';

const SECRET = 'x'.repeat(32);

it('encrypts values and ties them to their context', () => {
  const vault = createVault(SECRET);
  const sealed = vault.encrypt('hunter2', 'variable:1:A');
  expect(sealed).not.toContain('hunter2');
  expect(vault.decrypt(sealed, 'variable:1:A')).toBe('hunter2');
  expect(() => vault.decrypt(sealed, 'variable:2:A')).toThrow(/decrypt/);
});

it('rejects forged, expired and outdated sessions', () => {
  const sessions = createSessions(SECRET, 'admin', 'password');
  const token = sessions.issue(1000);
  expect(sessions.verify(token)).toBe(true);
  expect(sessions.verify(token.replace(/^\d/, '9'))).toBe(false);
  expect(sessions.verify(sessions.issue(-1))).toBe(false);
  expect(sessions.verify('')).toBe(false);
  expect(createSessions(SECRET, 'admin', 'changed').verify(token)).toBe(false);
});

it('checks webhook signatures', () => {
  const body = Buffer.from('{}');
  const good = 'sha256=' + createHmac('sha256', 's').update(body).digest('hex');
  expect(verifyWebhook('s', body, good)).toBe(true);
  expect(verifyWebhook('s', body, undefined)).toBe(false);
  expect(verifyWebhook('other', body, good)).toBe(false);
});

it('masks secrets, including single lines of multi-line ones', () => {
  const mask = createMasker(['abc', 'abcdef', 'line-one\nline-two', 'x']);
  expect(mask('abcdef abc x')).toBe('*** *** x');
  expect(mask('got line-two')).toBe('got ***');
});

function harness() {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'runlog-')), 'log');
  const log = new RunLog(file, createMasker(['s3cret']), () => {});
  const act = (entry: object) => log.accept(JSON.stringify({ time: '2026-01-01T00:00:00Z', level: 'info', ...entry }));
  return { file, log, act };
}

it('turns act output into jobs, steps and lines', () => {
  const { file, log, act } = harness();
  log.expect([{ id: 'test', name: 'Tests' }, { id: 'later', name: 'Later' }]);
  const step = { job: 'CI/Tests-1', jobID: 'test', matrix: { node: 22 }, step: 'Unit', stage: 'Main', stepID: ['0'] };
  act({ ...step, msg: '⭐ Run Main Unit' });
  act({ ...step, msg: 'hello s3cret\n', raw_output: true });
  act({ ...step, msg: '10%\r100%\n', raw_output: true });
  act({ ...step, msg: 'done', stepResult: 'success' });
  act({ job: 'CI/Tests-1', jobID: 'test', matrix: { node: 22 }, msg: 'ok', jobResult: 'success' });
  act({ ...step, job: 'CI/Tests-2', matrix: { node: 24 }, msg: 'x', stepResult: 'failure' });
  log.close('failure');
  expect(log.jobs.map((j) => [j.name, j.status])).toEqual([['Tests (22)', 'success'], ['Later', 'skipped'], ['Tests (24)', 'failure']]);
  expect(readLog(file, 0).lines.map((l) => l.m)).toEqual(['hello ***', '100%']);
});

it('fails a job whose runner is not available', () => {
  const { log, act } = harness();
  act({ job: 'CI/Win', jobID: 'win', msg: '🚧  Skipping unsupported platform -- Try running with `-P windows-latest=...`' });
  log.close('failure');
  expect(log.jobs[0].status).toBe('failure');
});

it('reads a log in parts without splitting lines', () => {
  const { file, log } = harness();
  const j = log.addJob('a', 'a');
  const s = log.step(j, 's');
  log.write(j, s, 'one');
  log.flush();
  const first = readLog(file, 0);
  log.write(j, s, 'two\nthree');
  log.close('success');
  expect(first.lines.map((l) => l.m)).toEqual(['one']);
  expect(readLog(file, first.next).lines.map((l) => l.m)).toEqual(['two', 'three']);
});
