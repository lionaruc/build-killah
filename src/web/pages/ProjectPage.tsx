import {
  Breadcrumb, BreadcrumbItem, Button, Checkbox, CodeSnippet, InlineNotification, Modal, Select, SelectItem, SkeletonText, Stack,
  Tab, TabList, TabPanel, TabPanels, Tabs, TextInput, Toggle,
} from '@carbon/react';
import { Play, Renew } from '@carbon/icons-react';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import type { Project, Run, WebhookState, WorkflowSummary } from '../../shared/types';
import { api, formatTime, useAction, useApi } from '../api';
import { EmptyState, ErrorNotice, RunsTable, Status } from '../components/ui';
import { Variables } from '../components/Variables';

const starter = (repo: string) => `name: Build and push
on:
  push:
    branches: [main]
  workflow_dispatch:

jobs:
  image:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: docker/login-action@v3
        with:
          username: \${{ secrets.DOCKER_USERNAME }}
          password: \${{ secrets.DOCKER_PASSWORD }}
      - uses: docker/build-push-action@v6
        with:
          context: .
          push: true
          tags: \${{ secrets.DOCKER_USERNAME }}/${repo.toLowerCase()}:latest
`;

function RunWorkflow({ project, workflow, onClose }: { project: Project; workflow: WorkflowSummary; onClose: () => void }) {
  const navigate = useNavigate();
  const { busy, error, run } = useAction();
  const [ref, setRef] = useState(project.defaultBranch);
  const [inputs, setInputs] = useState<Record<string, string>>(() =>
    Object.fromEntries(workflow.inputs.map((i) => [i.name, i.default ?? (i.type === 'boolean' ? 'false' : (i.options?.[0] ?? ''))])),
  );
  const set = (name: string, value: string) => setInputs((prev) => ({ ...prev, [name]: value }));

  const start = () =>
    run(async () => {
      const created = await api<Run>(`/projects/${project.id}/runs`, { method: 'POST', body: { workflow: workflow.path, ref, inputs } });
      navigate(`/builds/${created.id}`);
    });

  return (
    <Modal
      open
      modalHeading={`Run ${workflow.name}`}
      primaryButtonText={busy ? 'Starting' : 'Run workflow'}
      secondaryButtonText="Cancel"
      primaryButtonDisabled={busy || !ref.trim()}
      onRequestClose={onClose}
      onRequestSubmit={() => void start()}
    >
      <Stack gap={6}>
        <ErrorNotice title="Could not start the build" message={error} />
        <TextInput id="ref" labelText="Branch or tag" value={ref} onChange={(e) => setRef(e.target.value)} />
        {workflow.inputs.map((input) => {
          const label = `${input.description || input.name}${input.required ? '' : ' (optional)'}`;
          const id = `input-${input.name}`;
          if (input.type === 'boolean') {
            return <Checkbox key={id} id={id} labelText={input.description || input.name} checked={inputs[input.name] === 'true'} onChange={(_, { checked }) => set(input.name, String(checked))} />;
          }
          if (input.options) {
            return (
              <Select key={id} id={id} labelText={label} value={inputs[input.name]} onChange={(e) => set(input.name, e.target.value)}>
                {input.options.map((o) => <SelectItem key={o} value={o} text={o} />)}
              </Select>
            );
          }
          return <TextInput key={id} id={id} labelText={label} value={inputs[input.name]} onChange={(e) => set(input.name, e.target.value)} />;
        })}
      </Stack>
    </Modal>
  );
}

function Workflows({ project, onRun }: { project: Project; onRun: (w: WorkflowSummary) => void }) {
  if (project.config.workflows.length === 0) {
    return (
      <EmptyState
        title="No workflow file found"
        action={<CodeSnippet type="multi" feedback="Copied" maxCollapsedNumberOfRows={30}>{starter(project.repo)}</CodeSnippet>}
      >
        Add .builder/workflows/build.yml to the {project.defaultBranch} branch, then sync. You can copy a file from .github/workflows
        unchanged, or start with this one.
      </EmptyState>
    );
  }
  return project.config.workflows.map((w) => (
    <article className="workflow" key={w.path}>
      <div className="workflow__head">
        <div>
          <h3>{w.name}</h3>
          <span className="muted mono">{w.path}</span>
        </div>
        <Button size="sm" kind="tertiary" renderIcon={Play} disabled={!!w.error} onClick={() => onRun(w)}>Run</Button>
      </div>
      {w.error ? <ErrorNotice title="This file cannot be used" message={w.error} /> : (
        <dl>
          <dt>Runs on</dt><dd>{w.triggers.join(' · ')}</dd>
          <dt>Jobs</dt><dd>{w.jobs.map((j) => j.name).join(', ')}</dd>
          {w.jobs.some((j) => j.uses.length > 0) && (
            <><dt>Actions</dt><dd className="mono">{[...new Set(w.jobs.flatMap((j) => j.uses))].join(', ')}</dd></>
          )}
        </dl>
      )}
    </article>
  ));
}

/** Asks GitHub each time, because the webhook can also be changed or deleted there. */
function Webhook({ projectId }: { projectId: number }) {
  const path = `/projects/${projectId}/webhook`;
  const { data, error: loadError, setData } = useApi<WebhookState>(path);
  const { busy, error, run, clear } = useAction();
  const install = () =>
    run(async () => {
      await api(path, { method: 'POST' });
      setData({ installed: true, problem: null });
    });

  if (!data && !loadError) return <SkeletonText width="12rem" />;
  return (
    <div>
      <ErrorNotice title="The webhook was not installed" message={error} onClose={clear} />
      {!data && <ErrorNotice title="Could not check the webhook" message={loadError} />}
      {data?.installed && !data.problem && <Status value="success">Webhook installed</Status>}
      {data?.problem && (
        <InlineNotification
          className="notice" kind="warning" lowContrast hideCloseButton
          title="The webhook needs a repair" subtitle={data.problem}
        />
      )}
      {(!data?.installed || data.problem) && (
        <Button kind="tertiary" size="md" disabled={busy} onClick={() => void install()}>
          {data?.problem ? 'Repair webhook' : 'Install webhook'}
        </Button>
      )}
    </div>
  );
}

function ProjectSettings({ project, onChange }: { project: Project; onChange: (p: Project) => void }) {
  const navigate = useNavigate();
  const { busy, error, run, clear } = useAction();
  const [removing, setRemoving] = useState(false);
  const patch = (body: Partial<Project>) =>
    run(async () => onChange(await api<Project>(`/projects/${project.id}`, { method: 'PATCH', body })));

  return (
    <>
      <ErrorNotice title="The change was not saved" message={error} onClose={clear} />
      <section className="section">
        <h2>Automatic builds</h2>
        <p className="muted">GitHub tells Builder about pushes, pull requests and releases through a webhook on the repository.</p>
        <Stack gap={5}>
          <Toggle
            id="auto-build" labelText="Build when GitHub sends an event, and on schedules" labelA="Off" labelB="On"
            toggled={project.autoBuild} onToggle={(autoBuild) => void patch({ autoBuild })}
          />
          <Webhook projectId={project.id} />
        </Stack>
      </section>
      <section className="section">
        <h2>GitHub token</h2>
        <p className="muted">
          Many actions expect GITHUB_TOKEN. When this is on, workflows and the actions they use receive your personal access token,
          with all of its permissions.
        </p>
        <Toggle
          id="expose-token" labelText="Give workflows the GitHub token" labelA="Off" labelB="On"
          toggled={project.exposeToken} onToggle={(exposeToken) => void patch({ exposeToken })}
        />
      </section>
      <section className="section">
        <h2>Remove project</h2>
        <p className="muted">This deletes the variables, secrets and build history here. It does not change the repository.</p>
        <Button kind="danger--tertiary" size="md" onClick={() => setRemoving(true)}>Remove project</Button>
      </section>
      {removing && (
        <Modal
          open danger modalHeading={`Remove ${project.owner}/${project.repo}?`}
          primaryButtonText="Remove project" secondaryButtonText="Cancel" primaryButtonDisabled={busy}
          onRequestClose={() => setRemoving(false)}
          onRequestSubmit={() => void run(async () => { await api(`/projects/${project.id}`, { method: 'DELETE' }); navigate('/'); }).then(() => setRemoving(false))}
        >
          <p>Its variables, secrets and build history are deleted. This cannot be undone.</p>
        </Modal>
      )}
    </>
  );
}

export function ProjectPage() {
  const { id } = useParams();
  const { data: project, error, setData } = useApi<Project>(`/projects/${id}`);
  const runs = useApi<Run[]>(`/projects/${id}/runs`, 3000);
  const [running, setRunning] = useState<WorkflowSummary | null>(null);
  const [tab, setTab] = useState(0);
  const sync = useAction();

  if (error) return <ErrorNotice title="Could not load the project" message={error} />;
  if (!project) return <SkeletonText heading paragraph />;

  return (
    <>
      <Breadcrumb noTrailingSlash>
        <BreadcrumbItem><Link to="/">Projects</Link></BreadcrumbItem>
      </Breadcrumb>
      <div className="page-header">
        <div>
          <h1>{project.owner}/{project.repo}</h1>
          <p className="muted">
            {project.syncedAt ? `Configuration read from ${project.defaultBranch} at ${project.configSha?.slice(0, 7)}, ${formatTime(project.syncedAt)}` : 'Not synced yet'}
          </p>
        </div>
        <Button
          kind="tertiary" renderIcon={Renew} disabled={sync.busy}
          onClick={() => void sync.run(async () => setData(await api<Project>(`/projects/${id}/sync`, { method: 'POST' })))}
        >
          {sync.busy ? 'Syncing' : 'Sync configuration'}
        </Button>
      </div>
      <ErrorNotice title="Could not read the configuration" message={sync.error ?? project.syncError} />
      {project.missing.length > 0 && (
        <InlineNotification
          className="notice" kind="warning" lowContrast hideCloseButton
          title="The workflows need values that are not set"
          subtitle={`${project.missing.map((m) => m.key).join(', ')}. Add them under Variables and secrets.`}
        />
      )}
      <Tabs selectedIndex={tab} onChange={({ selectedIndex }) => setTab(selectedIndex)}>
        <TabList aria-label="Project">
          <Tab>Workflows</Tab>
          <Tab>Variables and secrets</Tab>
          <Tab>Builds</Tab>
          <Tab>Settings</Tab>
        </TabList>
        <TabPanels>
          <TabPanel><Workflows project={project} onRun={setRunning} /></TabPanel>
          <TabPanel><Variables project={project} onChange={async () => setData(await api<Project>(`/projects/${id}`))} /></TabPanel>
          <TabPanel>
            <ErrorNotice title="Could not load the builds" message={runs.error} />
            {runs.data?.length === 0 && <EmptyState title="No builds yet">Push to the repository, or run a workflow from the Workflows tab.</EmptyState>}
            {runs.data && runs.data.length > 0 && <RunsTable runs={runs.data} />}
          </TabPanel>
          <TabPanel><ProjectSettings project={project} onChange={setData} /></TabPanel>
        </TabPanels>
      </Tabs>
      {running && <RunWorkflow project={project} workflow={running} onClose={() => setRunning(null)} />}
    </>
  );
}
