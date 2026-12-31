import {
  CheckmarkFilled, CircleDash, ErrorFilled, InProgress, MisuseOutline, Pending, SkipForwardFilled,
} from '@carbon/icons-react';
import { InlineNotification, Link as CarbonLink, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@carbon/react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { Run, RunStatus, StepStatus } from '../../shared/types';
import { formatDuration, formatRef, formatTime } from '../api';

const STATUS = {
  queued: { label: 'Queued', icon: Pending },
  pending: { label: 'Waiting', icon: CircleDash },
  running: { label: 'Running', icon: InProgress },
  success: { label: 'Succeeded', icon: CheckmarkFilled },
  failure: { label: 'Failed', icon: ErrorFilled },
  cancelled: { label: 'Cancelled', icon: MisuseOutline },
  skipped: { label: 'Skipped', icon: SkipForwardFilled },
};

/** Shows the status with its name, or `children` with the status as the icon's label. */
export function Status({ value, children }: { value: RunStatus | StepStatus; children?: ReactNode }) {
  const { label, icon: Icon } = STATUS[value];
  return (
    <span className={`status status--${value}`}>
      <Icon size={16} className={value === 'running' ? 'spin' : undefined} aria-label={children ? label : undefined} />
      <span>{children ?? label}</span>
    </span>
  );
}

export function ErrorNotice({ title, message, onClose }: { title: string; message: string | null; onClose?: () => void }) {
  if (!message) return null;
  return (
    <InlineNotification
      className="notice" kind="error" lowContrast title={title} subtitle={message}
      hideCloseButton={!onClose} onCloseButtonClick={onClose}
    />
  );
}

export function TextLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <CarbonLink as={Link} to={to}>
      {children}
    </CarbonLink>
  );
}

export function EmptyState({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <h2>{title}</h2>
      <p>{children}</p>
      {action}
    </div>
  );
}

export function RunsTable({ runs, showProject }: { runs: Run[]; showProject?: boolean }) {
  return (
    <div className="table-scroll">
      <Table aria-label="Builds">
        <TableHead>
          <TableRow>
            {['Status', 'Build', ...(showProject ? ['Project'] : []), 'Workflow', 'Branch or tag', 'Started', 'Duration'].map((h) => (
              <TableHeader key={h}>{h}</TableHeader>
            ))}
          </TableRow>
        </TableHead>
        <TableBody>
          {runs.map((run) => (
            <TableRow key={run.id}>
              <TableCell><Status value={run.status} /></TableCell>
              <TableCell><TextLink to={`/builds/${run.id}`}>#{run.number} {run.title}</TextLink></TableCell>
              {showProject && <TableCell><TextLink to={`/projects/${run.projectId}`}>{run.project}</TextLink></TableCell>}
              <TableCell>{run.workflowName}</TableCell>
              <TableCell>{formatRef(run.ref)}</TableCell>
              <TableCell>{formatTime(run.startedAt ?? run.createdAt)}</TableCell>
              <TableCell>{formatDuration(run.startedAt, run.finishedAt)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
