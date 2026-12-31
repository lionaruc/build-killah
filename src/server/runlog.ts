import { appendFileSync, closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import type { Job, LogChunk, LogLine, StepStatus } from '../shared/types.js';

/** Replaces secret values, and each line of multi-line secrets, with ***. */
export function createMasker(values: string[]): (text: string) => string {
  const parts = new Set<string>();
  for (const value of values) {
    for (const part of [value, ...value.split(/\r?\n/)]) if (part.trim().length >= 3) parts.add(part.trim());
  }
  const sorted = [...parts].sort((a, b) => b.length - a.length);
  return (text) => sorted.reduce((t, part) => t.replaceAll(part, '***'), text);
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
const MAX_LINE = 8_000;

/** Turns the output of `act --json` into jobs, steps and log lines. */
export class RunLog {
  readonly jobs: Job[] = [];
  /** Errors that act reported outside any job, such as an invalid workflow file. */
  readonly errors: string[] = [];
  private readonly jobKeys = new Map<string, number>();
  private readonly stepKeys = new Map<string, number>();
  private buffer: string[] = [];
  private bytes = 0;
  private truncated = false;
  private dirty = false;
  private cancelled = false;
  private readonly timer: NodeJS.Timeout;

  constructor(
    private readonly file: string,
    private readonly mask: (text: string) => string,
    private readonly onChange: (jobs: Job[]) => void,
    private readonly maxBytes = 100 * 1024 * 1024,
  ) {
    this.timer = setInterval(() => this.flush(), 400);
  }

  /** Lists the jobs of the workflow up front, so that waiting jobs are visible. */
  expect(jobs: { id: string; name: string }[]): void {
    for (const job of jobs) this.jobs.push({ id: job.id, name: job.name, status: 'pending', steps: [] });
    this.dirty = true;
  }

  step(j: number, name: string): number {
    const job = this.jobs[j];
    if (job.status === 'pending') job.status = 'running';
    this.dirty = true;
    return job.steps.push({ name: this.mask(name).trim().split('\n')[0].slice(0, 120), status: 'running', startedAt: new Date().toISOString() }) - 1;
  }

  finishStep(j: number, s: number, status: StepStatus, time = new Date().toISOString()): void {
    Object.assign(this.jobs[j].steps[s], { status, finishedAt: time });
    this.dirty = true;
  }

  addJob(id: string, name: string): number {
    this.dirty = true;
    return this.jobs.push({ id, name: this.mask(name), status: 'pending', steps: [] }) - 1;
  }

  write(j: number, s: number, message: string, k?: LogLine['k'], time = new Date().toISOString()): void {
    if (this.truncated) return;
    for (const raw of this.mask(message.replace(ANSI, '')).replace(/\r?\n$/, '').split('\n')) {
      // Progress bars redraw with \r; only the final state is worth keeping.
      const text = raw.replace(/\r$/, '').split('\r').at(-1)!.slice(0, MAX_LINE);
      const line = JSON.stringify({ j, s, t: time, m: text, k } satisfies LogLine);
      this.bytes += line.length;
      this.buffer.push(line);
    }
    if (this.bytes > this.maxBytes) {
      this.truncated = true;
      this.buffer.push(JSON.stringify({ j, s, t: time, m: 'The log reached its size limit. Later output is not kept.', k: 'warning' }));
    }
  }

  private jobIndex(entry: Record<string, any>): number {
    const key = String(entry.job);
    const known = this.jobKeys.get(key);
    if (known !== undefined) return known;
    // act names jobs "<workflow>/<job>", with "-1", "-2" and so on for a matrix.
    const matrix = Object.values(entry.matrix ?? {});
    const suffix = matrix.length ? ` (${matrix.map((v) => (typeof v === 'object' ? JSON.stringify(v) : String(v))).join(', ')})` : '';
    const placeholder = this.jobs.findIndex((job, i) => job.id === entry.jobID && ![...this.jobKeys.values()].includes(i));
    let index = placeholder;
    if (index === -1) {
      const sibling = this.jobs.find((job) => job.id === entry.jobID);
      const name = sibling ? sibling.name.replace(/ \([^()]*\)$/, '') : key.slice(key.lastIndexOf('/') + 1);
      index = this.addJob(String(entry.jobID), name + suffix);
    } else {
      this.jobs[index].name = this.mask(this.jobs[index].name + suffix);
    }
    this.jobKeys.set(key, index);
    return index;
  }

  /** After this, act reports interrupted steps as failed, which would be misleading. */
  cancel(): void {
    this.cancelled = true;
  }

  /** Handles one line of act output. */
  accept(line: string): void {
    if (this.cancelled) return;
    let entry: Record<string, any>;
    try {
      entry = JSON.parse(line);
    } catch {
      if (line.trim()) this.errors.push(this.mask(line.replace(/^Error:\s*/, '').trim()));
      return;
    }
    if (!entry.job) {
      if (entry.level === 'error' || entry.level === 'fatal') this.errors.push(this.mask(String(entry.msg)));
      return;
    }
    const j = this.jobIndex(entry);
    const job = this.jobs[j];
    const message = String(entry.msg ?? '');
    const time = String(entry.time ?? new Date().toISOString());

    if (entry.jobResult) {
      job.status = entry.jobResult === 'success' ? 'success' : entry.jobResult === 'skipped' ? 'skipped' : 'failure';
      this.dirty = true;
      return;
    }
    // act only warns when no image is mapped for `runs-on`, and would report success.
    if (/Skipping unsupported platform/.test(message)) {
      const s = this.step(j, 'Set up job');
      this.write(j, s, message, 'error', time);
      this.finishStep(j, s, 'failure');
      job.status = 'failure';
      return;
    }
    if (!entry.step) return;

    const stage = entry.stage ? String(entry.stage) : '';
    const stepId = (entry.stepID ?? entry.stepid ?? [entry.step])[0];
    const stepKey = `${j}:${stage}:${stepId}`;
    let s = this.stepKeys.get(stepKey);
    if (s === undefined) {
      if (/^::debug/.test(entry.raw ?? '')) return;
      // act reports no result for a "Pre" step that had nothing to do.
      job.steps.forEach((other, i) => {
        if (other.status === 'running' && other.name.startsWith('Pre ')) this.finishStep(j, i, 'success', time);
      });
      s = this.step(j, stage === 'Main' || !stage ? String(entry.step) : `${stage} ${entry.step}`);
      this.jobs[j].steps[s].startedAt = time;
      this.stepKeys.set(stepKey, s);
    }

    if (entry.stepResult) {
      const status = entry.stepResult === 'success' || entry.stepResult === 'skipped' ? entry.stepResult : 'failure';
      this.finishStep(j, s, status, time);
      return;
    }
    if (entry.raw_output) return this.write(j, s, message, undefined, time);
    if (entry.command === 'group') return this.write(j, s, String(entry.arg ?? ''), 'group', time);
    if (entry.command === 'endgroup') return this.write(j, s, '', 'endgroup', time);
    if (entry.command === 'error') return this.write(j, s, String(entry.arg ?? message), 'error', time);
    if (entry.command === 'warning' || entry.command === 'notice') return this.write(j, s, String(entry.arg ?? message), 'warning', time);
    if (entry.command) return;
    if (entry.level === 'error') return this.write(j, s, message, 'error', time);
    if (entry.level === 'warning') return this.write(j, s, message, 'warning', time);
    if (/^\s*(⭐|⚙|✅|🐳\s+docker (exec|cp))/u.test(message)) return;
    this.write(j, s, message.trim(), 'info', time);
  }

  flush(): void {
    if (this.buffer.length) {
      appendFileSync(this.file, this.buffer.join('\n') + '\n', { mode: 0o600 });
      this.buffer = [];
    }
    if (this.dirty) {
      this.dirty = false;
      this.onChange(this.jobs);
    }
  }

  /** Settles whatever is still open and writes the final state. */
  close(outcome: 'success' | 'failure' | 'cancelled'): void {
    clearInterval(this.timer);
    const time = new Date().toISOString();
    for (const job of this.jobs) {
      for (const step of job.steps) {
        if (step.status !== 'running') continue;
        step.status = outcome === 'success' ? 'success' : outcome;
        step.finishedAt = time;
      }
      if (job.status === 'pending') job.status = outcome === 'cancelled' ? 'cancelled' : 'skipped';
      else if (job.status === 'running') job.status = outcome;
    }
    this.dirty = true;
    this.flush();
  }
}

/** Reads whole lines from byte `offset`, up to about 1 MB at a time. */
export function readLog(file: string, offset: number): LogChunk {
  if (!existsSync(file)) return { lines: [], next: 0, more: false, missing: true };
  const size = statSync(file).size;
  const buffer = Buffer.alloc(Math.max(0, Math.min(1024 * 1024, size - offset)));
  const fd = openSync(file, 'r');
  let read = 0;
  try {
    read = buffer.length ? readSync(fd, buffer, 0, buffer.length, offset) : 0;
  } finally {
    closeSync(fd);
  }
  const end = buffer.subarray(0, read).lastIndexOf(10) + 1;
  const lines = buffer.subarray(0, end).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as LogLine);
  return { lines, next: offset + end, more: end > 0 && offset + end < size, missing: false };
}
