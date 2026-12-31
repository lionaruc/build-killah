import {
  Button, ComboBox, DataTableSkeleton, Modal, Stack, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Tag, TextInput,
} from '@carbon/react';
import { Add } from '@carbon/icons-react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import type { GitHubRepo, Project } from '../../shared/types';
import { api, formatTime, useAction, useApi } from '../api';
import { EmptyState, ErrorNotice, Status, TextLink } from '../components/ui';

function AddProject({ existing, onClose }: { existing: Project[]; onClose: () => void }) {
  const navigate = useNavigate();
  const repos = useApi<GitHubRepo[]>('/github/repos');
  const [selected, setSelected] = useState<string | null>(null);
  const [typed, setTyped] = useState('');
  const { busy, error, run } = useAction();
  const taken = new Set(existing.map((p) => `${p.owner}/${p.repo}`.toLowerCase()));
  const items = (repos.data ?? []).filter((r) => !taken.has(r.fullName.toLowerCase()));
  const fullName = typed.trim() || selected || '';

  const add = () =>
    run(async () => {
      const project = await api<Project>('/projects', { method: 'POST', body: { fullName } });
      navigate(`/projects/${project.id}`);
    });

  return (
    <Modal
      open
      modalHeading="Add a project"
      primaryButtonText={busy ? 'Adding' : 'Add project'}
      secondaryButtonText="Cancel"
      primaryButtonDisabled={!fullName || busy}
      onRequestClose={onClose}
      onRequestSubmit={() => void add()}
    >
      <Stack gap={6}>
        <p>Builder reads the workflow files in the repository and sets up the project from them.</p>
        <ErrorNotice title="Could not add the project" message={error} />
        <ErrorNotice title="Could not list your repositories" message={repos.error} />
        <ComboBox
          id="repo"
          titleText="Repository"
          placeholder={repos.data ? 'Search your repositories' : repos.error ? 'Not available' : 'Loading your repositories'}
          disabled={!repos.data}
          items={items}
          itemToString={(r) => r?.fullName ?? ''}
          shouldFilterItem={({ item, inputValue }) => !inputValue || item.fullName.toLowerCase().includes(inputValue.toLowerCase())}
          onChange={({ selectedItem }) => setSelected(selectedItem?.fullName ?? null)}
        />
        <TextInput
          id="repo-name"
          labelText="Or enter a repository"
          placeholder="owner/name"
          helperText="Use this for a repository that is not in the list."
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
        />
      </Stack>
    </Modal>
  );
}

export function ProjectsPage() {
  const { data, error } = useApi<Project[]>('/projects', 5000);
  const [adding, setAdding] = useState(false);
  const addButton = <Button renderIcon={Add} onClick={() => setAdding(true)}>Add project</Button>;
  return (
    <>
      <div className="page-header">
        <h1>Projects</h1>
        {data && data.length > 0 && addButton}
      </div>
      <ErrorNotice title="Could not load the projects" message={error} />
      {!data && !error && <DataTableSkeleton showHeader={false} showToolbar={false} columnCount={4} />}
      {data?.length === 0 && (
        <EmptyState title="Add your first project" action={addButton}>
          A project is a GitHub repository with a workflow file in .builder/workflows. The file uses the GitHub Actions format.
        </EmptyState>
      )}
      {data && data.length > 0 && (
        <div className="table-scroll">
          <Table aria-label="Projects">
            <TableHead>
              <TableRow>
                {['Repository', 'Workflows', 'Setup', 'Last build'].map((h) => <TableHeader key={h}>{h}</TableHeader>)}
              </TableRow>
            </TableHead>
            <TableBody>
              {data.map((p) => (
                <TableRow key={p.id}>
                  <TableCell><TextLink to={`/projects/${p.id}`}>{p.owner}/{p.repo}</TextLink></TableCell>
                  <TableCell>{p.config.workflows.length}</TableCell>
                  <TableCell>
                    {p.syncError ? <Tag type="red" size="sm">Sync failed</Tag>
                      : p.config.workflows.length === 0 ? <Tag type="gray" size="sm">No workflow file</Tag>
                      : p.missing.length > 0 ? <Tag type="magenta" size="sm">{p.missing.length} missing {p.missing.length === 1 ? 'value' : 'values'}</Tag>
                      : <Tag type="green" size="sm">Ready</Tag>}
                  </TableCell>
                  <TableCell>
                    {p.lastRun ? (
                      <Status value={p.lastRun.status}>
                        <TextLink to={`/builds/${p.lastRun.id}`}>#{p.lastRun.number}</TextLink> {formatTime(p.lastRun.createdAt)}
                      </Status>
                    ) : 'None'}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {adding && data && <AddProject existing={data} onClose={() => setAdding(false)} />}
    </>
  );
}
