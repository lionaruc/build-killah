import { parse, parseDocument } from 'yaml';
import type { ProjectConfig, Requirement, WorkflowInput, WorkflowSummary } from '../shared/types.js';

export const WORKFLOW_DIR = '.builder/workflows';
export const SINGLE_FILES = ['.builder.yml', '.builder.yaml'];

export interface WorkflowFile {
  path: string;
  content: string;
}

type Dict = Record<string, unknown>;
const isDict = (v: unknown): v is Dict => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): string[] => (v == null ? [] : (Array.isArray(v) ? v : [v]).map(String));

/** Normalises the three spellings of `on:` (string, list, map) to a map. */
export function normaliseOn(on: unknown): Record<string, Dict> {
  if (typeof on === 'string') return { [on]: {} };
  if (Array.isArray(on)) return Object.fromEntries(on.map((e) => [String(e), {}]));
  if (!isDict(on)) return {};
  return Object.fromEntries(
    Object.entries(on).map(([event, filter]) => [event, isDict(filter) ? filter : Array.isArray(filter) ? { items: filter } : {}]),
  );
}

function describeTriggers(on: Record<string, Dict>): string[] {
  return Object.entries(on).map(([event, filter]) => {
    if (event === 'schedule') return `schedule: ${cronsOf(on).join(', ')} (UTC)`;
    if (event === 'workflow_dispatch') return 'manual';
    const parts = ['branches', 'branches-ignore', 'tags', 'tags-ignore', 'paths', 'paths-ignore', 'types']
      .filter((k) => filter[k] != null)
      .map((k) => `${k} ${list(filter[k]).join(', ')}`);
    return parts.length ? `${event}: ${parts.join('; ')}` : event;
  });
}

function cronsOf(on: Record<string, Dict>): string[] {
  const items = on.schedule?.items;
  return Array.isArray(items) ? items.filter(isDict).map((i) => String(i.cron)) : [];
}

function inputsOf(on: Record<string, Dict>): WorkflowInput[] {
  const inputs = on.workflow_dispatch?.inputs;
  if (!isDict(inputs)) return [];
  return Object.entries(inputs).map(([name, raw]) => {
    const def = isDict(raw) ? raw : {};
    return {
      name,
      description: def.description == null ? undefined : String(def.description),
      required: def.required === true,
      type: String(def.type ?? 'string'),
      default: def.default == null ? undefined : String(def.default),
      options: Array.isArray(def.options) ? def.options.map(String) : undefined,
    };
  });
}

/** Finds `secrets.X` and `vars.X` in expressions. `if:` values are expressions even without `${{ }}`. */
function collectReferences(node: unknown, found: Map<string, boolean>, inIf = false): void {
  if (typeof node === 'string') {
    const expressions = inIf ? [node] : [...node.matchAll(/\$\{\{([\s\S]*?)\}\}/g)].map((m) => m[1]);
    for (const expr of expressions) {
      const refs = expr.matchAll(/\b(secrets|vars)(?:\.([A-Za-z_][\w-]*)|\[\s*'([^']+)'\s*\])/gi);
      for (const [, context, dotted, quoted] of refs) {
        const key = (dotted ?? quoted).toUpperCase();
        const secret = context.toLowerCase() === 'secrets';
        if (key !== 'GITHUB_TOKEN') found.set(key, secret || found.get(key) === true);
      }
    }
  } else if (Array.isArray(node)) {
    for (const item of node) collectReferences(item, found);
  } else if (isDict(node)) {
    for (const [key, value] of Object.entries(node)) collectReferences(value, found, key === 'if');
  }
}

export function parseWorkflow(file: WorkflowFile): { doc: Dict; on: Record<string, Dict>; summary: WorkflowSummary } {
  const summary: WorkflowSummary = { path: file.path, name: file.path, events: [], triggers: [], crons: [], inputs: [], jobs: [] };
  try {
    const doc: unknown = parse(file.content);
    if (!isDict(doc)) throw new Error('The file is not a YAML mapping');
    if (!isDict(doc.jobs) || Object.keys(doc.jobs).length === 0) throw new Error('No jobs are defined');
    const on = normaliseOn(doc.on);
    if (typeof doc.name === 'string' && doc.name) summary.name = doc.name;
    summary.events = Object.keys(on);
    summary.triggers = describeTriggers(on);
    summary.crons = cronsOf(on);
    summary.inputs = inputsOf(on);
    summary.jobs = Object.entries(doc.jobs).map(([id, raw]) => {
      const job = isDict(raw) ? raw : {};
      const steps = Array.isArray(job.steps) ? job.steps.filter(isDict) : [];
      return {
        id,
        name: typeof job.name === 'string' ? job.name : id,
        uses: [...new Set([job.uses, ...steps.map((s) => s.uses)].filter((u): u is string => typeof u === 'string'))],
      };
    });
    if (summary.events.length === 0) summary.error = 'No "on" triggers are defined';
    return { doc, on, summary };
  } catch (err) {
    summary.error = err instanceof Error ? err.message.split('\n')[0] : String(err);
    return { doc: {}, on: {}, summary };
  }
}

/** Builds the project configuration from the workflow files in the repository. */
export function generateConfig(files: WorkflowFile[]): ProjectConfig {
  const requirements = new Map<string, Requirement>();
  const workflows = files.map((file) => {
    const { doc, summary } = parseWorkflow(file);
    const found = new Map<string, boolean>();
    collectReferences(doc, found);
    for (const [key, secret] of found) {
      const entry = requirements.get(key) ?? { key, secret: false, usedIn: [] };
      entry.secret ||= secret;
      entry.usedIn.push(file.path);
      requirements.set(key, entry);
    }
    return summary;
  });
  return { workflows, requirements: [...requirements.values()].sort((a, b) => a.key.localeCompare(b.key)) };
}

export function renameWorkflow(content: string, name: string): string {
  const doc = parseDocument(content);
  doc.set('name', name);
  return doc.toString({ lineWidth: 0 });
}

/** What the clone has to provide, because act copies our checkout instead of running actions/checkout. */
export function checkoutNeeds(content: string): { history: boolean; submodules: false | 'true' | 'recursive'; lfs: boolean } {
  const needs = { history: false, submodules: false as false | 'true' | 'recursive', lfs: false };
  const { doc } = parseWorkflow({ path: '', content });
  for (const job of isDict(doc.jobs) ? Object.values(doc.jobs) : []) {
    for (const step of isDict(job) && Array.isArray(job.steps) ? job.steps : []) {
      if (!isDict(step) || !String(step.uses ?? '').startsWith('actions/checkout@')) continue;
      const w = isDict(step.with) ? step.with : {};
      if (w.repository) continue;
      if (String(w['fetch-depth'] ?? '1') !== '1' || String(w['fetch-tags']) === 'true') needs.history = true;
      if (String(w.lfs) === 'true') needs.lfs = true;
      if (String(w.submodules) === 'recursive') needs.submodules = 'recursive';
      else if (String(w.submodules) === 'true') needs.submodules ||= 'true';
    }
  }
  return needs;
}

// ---- Trigger matching ----

/** GitHub filter patterns: `*` stops at `/`, `**` does not, `?` and `+` apply to the previous character. */
export function globToRegExp(pattern: string): RegExp {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') {
      if (pattern[i + 1] !== '*') out += '[^/]*';
      else if (pattern[i + 2] === '/' && (i === 0 || pattern[i - 1] === '/')) {
        out += '(?:.*/)?';
        i += 2;
      } else {
        out += '.*';
        i++;
      }
    } else if (c === '\\' && i + 1 < pattern.length) {
      out += pattern[++i].replace(/[^\w]/g, '\\$&');
    } else if (c === '[' && pattern.indexOf(']', i) > i + 1) {
      const end = pattern.indexOf(']', i);
      out += `[${pattern.slice(i + 1, end).replace(/[\\^]/g, '\\$&')}]`;
      i = end;
    } else if ((c === '?' || c === '+') && i > 0) {
      out += c;
    } else {
      out += c.replace(/[.^$|(){}[\]\\/?+]/g, '\\$&');
    }
  }
  return new RegExp(`^${out}$`);
}

/** The last matching pattern wins, and a leading `!` excludes. */
function matchesAny(patterns: string[], value: string): boolean {
  let matched = false;
  for (const p of patterns) {
    const negated = p.startsWith('!');
    if (globToRegExp(negated ? p.slice(1) : p).test(value)) matched = !negated;
  }
  return matched;
}

export interface TriggerEvent {
  name: string;
  /** Full ref, e.g. refs/heads/main. For pull requests, the base branch name goes in `base`. */
  ref: string;
  base?: string;
  action?: string;
  /** Changed paths, or null when they are not known. Unknown paths never block a build. */
  paths: string[] | null;
}

export function shouldTrigger(on: Record<string, Dict>, event: TriggerEvent): boolean {
  const filter = on[event.name];
  if (!filter) return false;

  const defaultTypes = event.name === 'pull_request' ? ['opened', 'synchronize', 'reopened'] : null;
  const types = filter.types != null ? list(filter.types) : defaultTypes;
  if (types && event.action && !types.includes(event.action)) return false;

  const passes = (kind: string, value: string) => {
    if (filter[kind] != null) return matchesAny(list(filter[kind]), value);
    if (filter[`${kind}-ignore`] != null) return !matchesAny(list(filter[`${kind}-ignore`]), value);
    return true;
  };
  const has = (kind: string) => filter[kind] != null || filter[`${kind}-ignore`] != null;

  if (event.name === 'push') {
    const isTag = event.ref.startsWith('refs/tags/');
    const [mine, other] = isTag ? ['tags', 'branches'] : ['branches', 'tags'];
    // A filter for only one of branches/tags excludes the other kind.
    if (!has(mine) && has(other)) return false;
    if (!passes(mine, event.ref.replace(/^refs\/(heads|tags)\//, ''))) return false;
    if (isTag) return true;
  } else if (event.name === 'pull_request') {
    if (event.base && !passes('branches', event.base)) return false;
  } else {
    return true;
  }

  if (event.paths && has('paths')) {
    if (filter.paths != null) return event.paths.some((p) => matchesAny(list(filter.paths), p));
    return event.paths.some((p) => !matchesAny(list(filter['paths-ignore']), p));
  }
  return true;
}

export function skipsCi(message: string): boolean {
  return /\[(skip ci|ci skip|no ci|skip actions|actions skip)\]/i.test(message);
}
