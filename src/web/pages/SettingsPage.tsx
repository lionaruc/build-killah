import {
  Button, CodeSnippet, InlineNotification, Modal, NumberInput, PasswordInput, ProgressBar, SkeletonText, Stack, Table, TableBody, TableCell,
  TableHead, TableHeader, TableRow, Toggle,
} from '@carbon/react';
import { View, ViewOff } from '@carbon/icons-react';
import { useState } from 'react';
import type { CleanupSettings, Settings, Storage } from '../../shared/types';
import { api, formatBytes, formatTime, useAction, useApi } from '../api';
import { ErrorNotice } from '../components/ui';

function GitHubToken({ settings, onChange }: { settings: Settings; onChange: (s: Settings) => void }) {
  const [token, setToken] = useState('');
  const { busy, error, run } = useAction();
  const save = (value: string) =>
    run(async () => {
      onChange(await api<Settings>('/settings/token', { method: 'PUT', body: { token: value } }));
      setToken('');
    });
  const origin = settings.tokenSource === 'env' ? 'the GITHUB_TOKEN environment variable' : 'this page';
  return (
    <section className="section">
      <h2>GitHub access</h2>
      <p className="muted">
        A personal access token lets Builder read your repositories. It needs read access to contents and pull requests, and write
        access to webhooks if Builder should install them.
      </p>
      <ErrorNotice title="Could not save the token" message={error} />
      {settings.tokenError && <ErrorNotice title={`The token from ${origin} does not work`} message={settings.tokenError} />}
      {settings.tokenLogin && (
        <InlineNotification className="notice" kind="success" lowContrast hideCloseButton title={`Connected as ${settings.tokenLogin}`} subtitle={`with the token from ${origin}`} />
      )}
      <Stack gap={5} className="disk">
        <PasswordInput id="token" labelText={settings.tokenSource ? 'Replace the token' : 'Personal access token'} autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />
        <div className="actions">
          <Button size="md" disabled={busy || !token.trim()} onClick={() => void save(token)}>Save token</Button>
          {settings.tokenSource === 'settings' && <Button size="md" kind="danger--ghost" disabled={busy} onClick={() => void save('')}>Remove saved token</Button>}
        </div>
      </Stack>
    </section>
  );
}

function WebhookSecret() {
  const [secret, setSecret] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  const reveal = () => run(async () => setSecret((await api<{ secret: string }>('/settings/webhook-secret')).secret));
  return (
    <div>
      <p className="muted">Secret</p>
      <ErrorNotice title="Could not load the secret" message={error} />
      {secret === null
        ? <CodeSnippet type="single" hideCopyButton aria-label="Hidden webhook secret">{'•'.repeat(24)}</CodeSnippet>
        : <CodeSnippet type="single" feedback="Copied">{secret}</CodeSnippet>}
      <Button size="sm" kind="ghost" renderIcon={secret === null ? View : ViewOff} disabled={busy}
        onClick={() => (secret === null ? void reveal() : setSecret(null))}>
        {secret === null ? 'Reveal secret' : 'Hide secret'}
      </Button>
    </div>
  );
}

function Concurrency({ settings, onChange }: { settings: Settings; onChange: (s: Settings) => void }) {
  const [value, setValue] = useState(settings.maxConcurrentBuilds);
  const { busy, error, run } = useAction();
  const valid = Number.isInteger(value) && value >= 1 && value <= 50;
  return (
    <Stack gap={5} className="disk">
      <ErrorNotice title="Could not save" message={error} />
      <NumberInput
        id="concurrency" label="Builds at the same time" min={1} max={50} step={1} allowEmpty value={Number.isNaN(value) ? '' : value}
        helperText="More builds wait in the queue and start in order." invalidText="Enter a whole number from 1 to 50."
        onChange={(_, state) => setValue(state.value === '' ? NaN : Number(state.value))}
      />
      <Button
        size="md" disabled={busy || !valid || value === settings.maxConcurrentBuilds}
        onClick={() => void run(async () => onChange(await api<Settings>('/settings/concurrency', { method: 'PUT', body: { maxConcurrentBuilds: value } })))}
      >
        Save limit
      </Button>
    </Stack>
  );
}

const LIMITS = [
  { key: 'imageDays', label: 'Delete images that no build has used for (days)', docker: true },
  { key: 'cacheGb', label: 'Largest size of the build cache (GB)', docker: true },
  { key: 'logDays', label: 'Delete build logs older than (days)', docker: false },
] as const;

function Cleanup({ settings, onChange }: { settings: Settings; onChange: (s: Settings) => void }) {
  const [draft, setDraft] = useState<CleanupSettings>(settings.cleanup);
  const save = useAction();
  const start = useAction();
  const limits = LIMITS.filter((l) => settings.dockerDedicated || !l.docker);
  const valid = limits.every(({ key }) => Number.isInteger(draft[key]) && draft[key] >= 0 && draft[key] <= 100_000);
  const changed = JSON.stringify(draft) !== JSON.stringify(settings.cleanup);
  const last = settings.lastCleanup;
  return (
    <section className="section">
      <h2>Automatic cleanup</h2>
      <p className="muted">
        Runs every day at 03:00 UTC. Images in your registries are not affected, and the list of builds is kept.
        {!settings.dockerDedicated && ' Builds share this Docker daemon with other software, so only logs are cleaned up.'}
      </p>
      <Stack gap={6} className="disk">
        <ErrorNotice title="Could not save" message={save.error} />
        <ErrorNotice title="Could not clean up" message={start.error ?? last?.error ?? null} />
        <Toggle
          id="cleanup" labelText="Clean up every day" labelA="Off" labelB="On"
          toggled={draft.enabled} onToggle={(enabled) => setDraft({ ...draft, enabled })}
        />
        {limits.map(({ key, label }) => (
          <NumberInput
            key={key} id={`cleanup-${key}`} label={label} min={0} max={100000} step={1} allowEmpty value={Number.isNaN(draft[key]) ? '' : draft[key]}
            helperText="0 means no limit." invalidText="Enter a whole number from 0 to 100000."
            onChange={(_, state) => setDraft((d) => ({ ...d, [key]: state.value === '' ? NaN : Number(state.value) }))}
          />
        ))}
        <div className="actions">
          <Button size="md" disabled={save.busy || !valid || !changed}
            onClick={() => void save.run(async () => onChange(await api<Settings>('/settings/cleanup', { method: 'PUT', body: draft })))}>
            Save cleanup settings
          </Button>
          <Button size="md" kind="tertiary" disabled={start.busy || changed}
            onClick={() => void start.run(async () => onChange(await api<Settings>('/settings/cleanup/run', { method: 'POST' })))}>
            {start.busy ? 'Cleaning up' : 'Run now'}
          </Button>
        </div>
        {last && (
          <p className="muted">
            Last run {formatTime(last.at)}: deleted {last.images} {last.images === 1 ? 'image' : 'images'}, {formatBytes(last.cacheBytes)} of
            build cache and {last.logs} {last.logs === 1 ? 'log' : 'logs'}.
          </p>
        )}
      </Stack>
    </section>
  );
}

function StorageSection() {
  const { data, error, setData } = useApi<Storage>('/storage');
  const [confirming, setConfirming] = useState(false);
  const action = useAction();
  const clean = async () => {
    setConfirming(false);
    await action.run(async () => setData(await api<Storage>('/storage/prune', { method: 'POST' })));
  };
  const used = data ? data.disk.total - data.disk.free : 0;
  return (
    <section className="section">
      <h2>Storage</h2>
      <ErrorNotice title="Could not read the storage" message={error} />
      <ErrorNotice title="Could not clean up" message={action.error} onClose={action.clear} />
      {!data && !error && <SkeletonText paragraph />}
      {data && (
        <>
          <div className="disk">
            <ProgressBar label="Disk" value={used} max={data.disk.total} helperText={`${formatBytes(data.disk.free)} free of ${formatBytes(data.disk.total)}`} />
          </div>
          <ErrorNotice title="Docker cannot be reached, so builds will fail" message={data.dockerError} />
          {data.docker.length > 0 && (
            <div className="table-scroll notice">
              <Table aria-label="Docker storage" size="md">
                <TableHead><TableRow>{['Type', 'Count', 'Size', 'Can be freed'].map((h) => <TableHeader key={h}>{h}</TableHeader>)}</TableRow></TableHead>
                <TableBody>
                  {data.docker.map((d) => (
                    <TableRow key={d.type}><TableCell>{d.type}</TableCell><TableCell>{d.count}</TableCell><TableCell>{d.size}</TableCell><TableCell>{d.reclaimable}</TableCell></TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          <Button kind="tertiary" size="md" disabled={action.busy || !!data.dockerError} onClick={() => setConfirming(true)}>
            {action.busy ? 'Deleting' : 'Delete everything not in use'}
          </Button>
        </>
      )}
      {confirming && (
        <Modal open danger modalHeading="Delete everything not in use?" primaryButtonText="Delete" secondaryButtonText="Cancel"
          onRequestClose={() => setConfirming(false)} onRequestSubmit={() => void clean()}>
          <p>
            This removes stopped containers, all images that no container uses, and the build cache from the Docker daemon that Builder
            uses. The next builds download and build everything again. Images in your registries are not affected.
          </p>
        </Modal>
      )}
    </section>
  );
}

export function SettingsPage() {
  const { data, error, setData } = useApi<Settings>('/settings');
  return (
    <>
      <div className="page-header"><h1>Settings</h1></div>
      <ErrorNotice title="Could not load the settings" message={error} />
      {!data && !error && <SkeletonText heading paragraph />}
      {data && (
        <>
          <GitHubToken settings={data} onChange={setData} />
          <section className="section">
            <h2>Webhook</h2>
            <p className="muted">
              {data.webhookUrl
                ? 'Install the webhook from the settings of each project, or add it on GitHub with these values and the content type application/json.'
                : 'Set PUBLIC_URL to the address of this service to receive events from GitHub. Until then, only manual and scheduled builds run.'}
            </p>
            {data.webhookUrl && (
              <Stack gap={5} className="disk">
                <div><p className="muted">Payload URL</p><CodeSnippet type="single" feedback="Copied">{data.webhookUrl}</CodeSnippet></div>
                <WebhookSecret />
              </Stack>
            )}
          </section>
          <section className="section">
            <h2>Builds</h2>
            <p className="muted">
              A build can take up to {data.timeoutMinutes} minutes and runs in the image {data.runnerImage}. Change these with environment
              variables.
            </p>
            <Concurrency settings={data} onChange={setData} />
          </section>
        </>
      )}
      {data && <Cleanup settings={data} onChange={setData} />}
      <StorageSection />
    </>
  );
}
