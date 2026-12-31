import { DataTableSkeleton } from '@carbon/react';
import type { Run } from '../../shared/types';
import { useApi } from '../api';
import { EmptyState, ErrorNotice, RunsTable } from '../components/ui';

export function RunsPage() {
  const { data, error } = useApi<Run[]>('/runs', 3000);
  return (
    <>
      <div className="page-header"><h1>Builds</h1></div>
      <ErrorNotice title="Could not load the builds" message={error} />
      {!data && !error && <DataTableSkeleton showHeader={false} showToolbar={false} columnCount={7} />}
      {data?.length === 0 && <EmptyState title="No builds yet">Builds appear here when you push to a project, or when you run a workflow from its project page.</EmptyState>}
      {data && data.length > 0 && <RunsTable runs={data} showProject />}
    </>
  );
}
