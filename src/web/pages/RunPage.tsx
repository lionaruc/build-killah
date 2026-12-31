import { Breadcrumb, BreadcrumbItem, Button, InlineNotification, SkeletonText } from '@carbon/react';
import { Renew, StopFilledAlt } from '@carbon/icons-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import type { LogChunk, LogLine, Run, Step } from '../../shared/types';
import { api, formatDuration, formatRef, formatTime, useAction, useApi } from '../api';
import { ErrorNotice, Status } from '../components/ui';

const MAX_LINES_SHOWN = 5000;
const isOpen = (run: Run | null) => run?.status === 'queued' || run?.status === 'running';

/** Follows the log of a build. It keeps reading once more after the build ends, to get the last lines. */
function useLog(id: string, live: boolean): { lines: LogLine[]; missing: boolean } {
  const [lines, setLines] = useState<LogLine[]>([]);
  const [missing, setMissing] = useState(false);
  const offset = useRef(0);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      let more = false;
      try {
        const chunk = await api<LogChunk>(`/runs/${id}/logs?offset=${offset.current}`);
        if (stopped) return;
        offset.current = chunk.next;
        more = chunk.more;
        setMissing(chunk.missing);
        if (chunk.lines.length) setLines((prev) => prev.concat(chunk.lines));
      } catch {
        // The page shows connection problems from its own request; try again below.
      }
      if (!stopped && (live || more)) timer = setTimeout(read, more ? 0 : 1000);
    };
    void read();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [id, live]);
  return { lines, missing };
}

function StepLog({ step, lines }: { step: Step; lines: LogLine[] }) {
  const [toggled, setToggled] = useState<boolean | null>(null);
  const open = toggled ?? (step.status === 'running' || step.status === 'failure');
  const box = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useEffect(() => {
    if (open && follow.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [open, lines.length]);

  let nested = false;
  const shown = lines.slice(-MAX_LINES_SHOWN);
  return (
    <details className="step" open={open}>
      <summary onClick={(e) => { e.preventDefault(); setToggled(!open); }}>
        <Status value={step.status}>{step.name}</Status>
        <span className="muted">{formatDuration(step.startedAt, step.finishedAt)}</span>
      </summary>
      {open && (
        <div
          className="log" ref={box} tabIndex={0} role="log" aria-label={`Log of ${step.name}`}
          onScroll={(e) => { const el = e.currentTarget; follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}
        >
          {lines.length > shown.length && <div className="log-info">{lines.length - shown.length} earlier lines are not shown.</div>}
          {shown.length === 0 && <div className="log-info">No output</div>}
          {shown.map((line, i) => {
            if (line.k === 'endgroup') { nested = false; return null; }
            const className = [line.k && `log-${line.k}`, nested && line.k !== 'group' && 'log-nested'].filter(Boolean).join(' ');
            if (line.k === 'group') nested = true;
            return <div key={i} className={className || undefined}>{line.m || '\u00a0'}</div>;
          })}
        </div>
      )}
    </details>
  );
}

function RunView({ id }: { id: string }) {
  const navigate = useNavigate();
  const [live, setLive] = useState(true);
  const { data: run, error, reload } = useApi<Run>(`/runs/${id}`, live ? 1000 : undefined);
  const { lines, missing } = useLog(id, live);
  const [picked, setPicked] = useState<number | null>(null);
  const action = useAction();
  useEffect(() => { if (run) setLive(isOpen(run)); }, [run]);

  const bySteps = useMemo(() => {
    const map = new Map<string, LogLine[]>();
    for (const line of lines) {
      const key = `${line.j}:${line.s}`;
      const list = map.get(key);
      if (list) list.push(line);
      else map.set(key, [line]);
    }
    return map;
  }, [lines]);

  if (error && !run) return <ErrorNotice title="Could not load the build" message={error} />;
  if (!run) return <SkeletonText heading paragraph />;

  // Until a job is picked, show what matters: a failed job, then the running one, then the last.
  const auto = [
    run.jobs.findIndex((j) => j.status === 'failure'),
    run.jobs.findIndex((j) => j.status === 'running'),
    run.jobs.findLastIndex((j) => j.steps.length > 0),
  ].find((i) => i !== -1) ?? 0;
  const current = picked ?? auto;
  const job = run.jobs[current];
  // Matrix jobs are found as they start; list them next to each other.
  const order = run.jobs.map((_, i) => i).sort((a, b) => {
    const first = (i: number) => run.jobs.findIndex((j) => j.id === run.jobs[i].id);
    return first(a) - first(b) || run.jobs[a].name.localeCompare(run.jobs[b].name);
  });

  return (
    <>
      <Breadcrumb noTrailingSlash>
        <BreadcrumbItem><Link to="/">Projects</Link></BreadcrumbItem>
        <BreadcrumbItem><Link to={`/projects/${run.projectId}`}>{run.project}</Link></BreadcrumbItem>
      </Breadcrumb>
      <div className="page-header">
        <h1>#{run.number} {run.title}</h1>
        <div className="actions">
          {isOpen(run) ? (
            <Button kind="danger--tertiary" renderIcon={StopFilledAlt} disabled={action.busy}
              onClick={() => void action.run(async () => { await api(`/runs/${id}/cancel`, { method: 'POST' }); await reload(); })}>
              Cancel build
            </Button>
          ) : (
            <Button kind="tertiary" renderIcon={Renew} disabled={action.busy}
              onClick={() => void action.run(async () => navigate(`/builds/${(await api<Run>(`/runs/${id}/rerun`, { method: 'POST' })).id}`))}>
              Run again
            </Button>
          )}
        </div>
      </div>
      <ErrorNotice title="That did not work" message={action.error} onClose={action.clear} />
      <ErrorNotice title="Connection lost" message={error} />
      <dl className="run-facts">
        <div><dt>Status</dt><dd><Status value={run.status} /></dd></div>
        <div><dt>Workflow</dt><dd>{run.workflowName}</dd></div>
        <div><dt>Started by</dt><dd>{run.event.replace('workflow_dispatch', 'manual')}{run.event === 'push' && run.actor ? ` from ${run.actor}` : ''}</dd></div>
        <div><dt>Branch or tag</dt><dd>{formatRef(run.ref)}</dd></div>
        <div><dt>Commit</dt><dd className="mono">{run.sha.slice(0, 7)}</dd></div>
        <div><dt>Created</dt><dd>{formatTime(run.createdAt)}</dd></div>
        <div><dt>Duration</dt><dd>{formatDuration(run.startedAt, run.finishedAt) || 'Not started'}</dd></div>
      </dl>
      <ErrorNotice title={run.status === 'cancelled' ? 'The build was cancelled' : 'The build failed'} message={run.error} />
      {missing && !isOpen(run) && run.startedAt && (
        <InlineNotification className="notice" kind="info" lowContrast hideCloseButton title="The log of this build was deleted" subtitle="Settings has the number of days that logs are kept." />
      )}
      {run.status === 'queued' && <p className="muted">This build is in the queue. It starts when an earlier one finishes.</p>}
      {job && (
        <div className="run-layout">
          <nav className="job-list" aria-label="Jobs">
            {order.map((i) => (
              <button key={i} type="button" aria-current={i === current} onClick={() => setPicked(i)}>
                <Status value={run.jobs[i].status}>{run.jobs[i].name}</Status>
              </button>
            ))}
          </nav>
          <div>
            {job.steps.length === 0 && <p className="muted">This job has not run.</p>}
            {job.steps.map((step, s) => <StepLog key={`${current}:${s}`} step={step} lines={bySteps.get(`${current}:${s}`) ?? []} />)}
          </div>
        </div>
      )}
    </>
  );
}

export function RunPage() {
  const { id } = useParams();
  return <RunView key={id} id={id!} />;
}
