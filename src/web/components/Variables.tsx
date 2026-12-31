import {
  Button, Modal, RadioButton, RadioButtonGroup, SkeletonText, Stack, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Tag,
  TextArea, TextInput,
} from '@carbon/react';
import { Add } from '@carbon/icons-react';
import { useState } from 'react';
import type { Project, Requirement, Variable } from '../../shared/types';
import { api, formatTime, useAction, useApi } from '../api';
import { ErrorNotice } from './ui';

interface Draft {
  key: string;
  secret: boolean;
  value: string;
  /** Set when the name comes from an existing row or from a workflow. */
  fixed: boolean;
}

export function Variables({ project, onChange }: { project: Project; onChange: () => Promise<void> }) {
  const path = `/projects/${project.id}/variables`;
  const { data, error, setData } = useApi<Variable[]>(path);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const action = useAction();

  const save = async () => {
    if (!draft) return;
    const ok = await action.run(async () => {
      const body = { value: draft.value, secret: draft.secret };
      setData(await api<Variable[]>(`${path}/${encodeURIComponent(draft.key)}`, { method: 'PUT', body }));
      await onChange();
    });
    if (ok) setDraft(null);
  };
  const remove = async () => {
    const ok = await action.run(async () => {
      setData(await api<Variable[]>(`${path}/${encodeURIComponent(deleting!)}`, { method: 'DELETE' }));
      await onChange();
    });
    if (ok) setDeleting(null);
  };
  const open = (next: Draft) => {
    action.clear();
    setDraft(next);
  };

  if (error) return <ErrorNotice title="Could not load the variables" message={error} />;
  if (!data) return <SkeletonText paragraph />;

  const defined = new Map(data.map((v) => [v.key, v]));
  const requirements = new Map(project.config.requirements.map((r) => [r.key, r]));
  const missing = project.missing.filter((m) => !defined.has(m.key));
  const mismatch = (r: Requirement | undefined, v: Variable) =>
    r && r.secret !== v.secret ? `The workflows read this as a ${r.secret ? 'secret' : 'variable'}` : null;

  return (
    <>
      <section className="section">
        <p className="muted">
          Workflows read secrets as {'${{ secrets.NAME }}'} and variables as {'${{ vars.NAME }}'}. Variables are also set as environment
          variables in every step. Secrets are encrypted, and hidden in logs.
        </p>
        <Button size="md" renderIcon={Add} onClick={() => open({ key: '', secret: true, value: '', fixed: false })}>Add value</Button>
      </section>
      {(data.length > 0 || missing.length > 0) && (
        <div className="table-scroll">
          <Table aria-label="Variables and secrets">
            <TableHead>
              <TableRow>{['Name', 'Type', 'Value', 'Updated', 'Actions'].map((h) => <TableHeader key={h}>{h}</TableHeader>)}</TableRow>
            </TableHead>
            <TableBody>
              {missing.map((m) => (
                <TableRow key={m.key}>
                  <TableCell className="mono">{m.key}</TableCell>
                  <TableCell>{m.secret ? 'Secret' : 'Variable'}</TableCell>
                  <TableCell><Tag type="magenta" size="sm">Not set</Tag> Used in {m.usedIn.join(', ')}</TableCell>
                  <TableCell />
                  <TableCell>
                    <Button kind="ghost" size="sm" onClick={() => open({ key: m.key, secret: m.secret, value: '', fixed: true })}>Set value</Button>
                  </TableCell>
                </TableRow>
              ))}
              {data.map((v) => {
                const wrongType = mismatch(requirements.get(v.key), v);
                return (
                  <TableRow key={v.key}>
                    <TableCell className="mono">{v.key}</TableCell>
                    <TableCell>{v.secret ? 'Secret' : 'Variable'}</TableCell>
                    <TableCell>
                      {v.secret ? 'Hidden' : <span className="mono">{v.value}</span>}
                      {wrongType && <> <Tag type="magenta" size="sm">{wrongType}</Tag></>}
                    </TableCell>
                    <TableCell>{formatTime(v.updatedAt)}</TableCell>
                    <TableCell>
                      <Button kind="ghost" size="sm" onClick={() => open({ key: v.key, secret: requirements.get(v.key)?.secret ?? v.secret, value: v.value ?? '', fixed: true })}>Edit</Button>
                      <Button kind="danger--ghost" size="sm" onClick={() => { action.clear(); setDeleting(v.key); }}>Delete</Button>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
      {draft && (
        <Modal
          open
          modalHeading={draft.fixed ? `Set ${draft.key}` : 'Add a value'}
          primaryButtonText="Save" secondaryButtonText="Cancel"
          primaryButtonDisabled={action.busy || !draft.key || !draft.value}
          onRequestClose={() => setDraft(null)}
          onRequestSubmit={() => void save()}
        >
          <Stack gap={6}>
            <ErrorNotice title="Could not save" message={action.error} />
            {!draft.fixed && (
              <TextInput
                id="variable-key" labelText="Name" placeholder="DOCKER_USERNAME" autoComplete="off"
                value={draft.key} onChange={(e) => setDraft({ ...draft, key: e.target.value.toUpperCase().trim() })}
              />
            )}
            <RadioButtonGroup
              name="variable-type" legendText="Type" valueSelected={draft.secret ? 'secret' : 'variable'}
              onChange={(v) => setDraft({ ...draft, secret: v === 'secret' })}
            >
              <RadioButton id="type-secret" value="secret" labelText="Secret" />
              <RadioButton id="type-variable" value="variable" labelText="Variable" />
            </RadioButtonGroup>
            <TextArea
              id="variable-value" labelText="Value" rows={3} spellCheck={false}
              helperText={draft.secret ? 'You cannot view a secret after you save it.' : undefined}
              value={draft.value} onChange={(e) => setDraft({ ...draft, value: e.target.value })}
            />
          </Stack>
        </Modal>
      )}
      {deleting && (
        <Modal
          open danger modalHeading={`Delete ${deleting}?`} primaryButtonText="Delete" secondaryButtonText="Cancel"
          primaryButtonDisabled={action.busy} onRequestClose={() => setDeleting(null)} onRequestSubmit={() => void remove()}
        >
          <ErrorNotice title="Could not delete" message={action.error} />
          <p>Workflows that use it will get an empty value.</p>
        </Modal>
      )}
    </>
  );
}
