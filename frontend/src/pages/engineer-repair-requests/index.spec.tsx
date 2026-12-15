// src/pages/engineer-repair-requests/index.spec.tsx

import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

import { EngineerRepairRequestsPage } from './index';

const auth = vi.hoisted(() => vi.fn());
vi.mock('@/features/auth-session', () => ({ useAuthSession: () => ({ session: auth() }) }));
vi.mock('@/widgets/engineer-maintenance-list', () => ({
  EngineerMaintenanceList: ({
    initialSource,
    initialStatus,
  }: {
    initialSource: string;
    initialStatus: string;
  }) => (
    <div data-testid="maintenance-list">
      {initialSource}:{initialStatus}
    </div>
  ),
}));

function open(path: string, role = 'ENGINEER') {
  auth.mockReturnValue({ role, accountId: 23 });
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/engineer/repair-requests" element={<EngineerRepairRequestsPage />} />
        <Route path="/reference-documents" element={<div>历史维修记录库路由</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('EngineerRepairRequestsPage', () => {
  it.each([
    ['', 'ALL:ALL'],
    ['?scope=MINE', 'REQUEST:MINE'],
    ['?scope=AVAILABLE', 'REQUEST:AVAILABLE'],
    ['?scope=TAKEN_BY_OTHER', 'REQUEST:TAKEN_BY_OTHER'],
    ['?scope=bogus', 'ALL:ALL'],
    ['#historical-supplements', 'SUPPLEMENT:ALL'],
    ['?scope=MINE#historical-supplements', 'SUPPLEMENT:ALL'],
  ])('renders one list and supports the previous URL %s', (suffix, value) => {
    open('/engineer/repair-requests' + suffix);
    expect(screen.getAllByTestId('maintenance-list')).toHaveLength(1);
    expect(screen.getByTestId('maintenance-list')).toHaveTextContent(value);
    expect(screen.queryByText('历史维修记录库')).not.toBeInTheDocument();
  });

  it('redirects the legacy library bookmark to the existing reference library', async () => {
    open('/engineer/repair-requests#history-library');
    expect(await screen.findByText('历史维修记录库路由')).toBeInTheDocument();
    expect(screen.queryByTestId('maintenance-list')).not.toBeInTheDocument();
  });

  it('does not mount the engineer listing for other roles', () => {
    open('/engineer/repair-requests', 'SUPER_ADMIN');
    expect(screen.queryByTestId('maintenance-list')).not.toBeInTheDocument();
  });
});
