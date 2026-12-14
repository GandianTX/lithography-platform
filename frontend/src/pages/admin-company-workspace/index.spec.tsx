// src/pages/admin-company-workspace/index.spec.tsx
// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AdminCompanyWorkspacePage } from './index';

const { fetchAdminCompanies, readSession } = vi.hoisted(() => ({
  fetchAdminCompanies: vi.fn(),
  readSession: vi.fn(),
}));

vi.mock('@/features/auth-session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/auth-session')>()),
  sampleCurrentAuthSessionIdentity: () => undefined,
  useAuthSession: () => ({ session: readSession() }),
}));

vi.mock('@/features/admin-company-management', () => ({
  AdminCompanyManagementPanel: () => null,
  fetchAdminCompanies,
}));

function renderAuditTab(adminLevel: number, query = '') {
  readSession.mockReturnValue({
    accountId: 900001,
    adminLevel,
    adminOrganizationId: 10,
    restriction: 'NONE',
    role: 'SUPER_ADMIN',
  });
  fetchAdminCompanies.mockResolvedValue({
    kind: 'full',
    items: [
      { organizationId: 10, name: 'Company A' },
      { organizationId: 20, name: 'Company B' },
    ],
    total: 2,
  });
  const renderAudit = vi.fn((organizationId?: number) => <p>Audit scope: {organizationId}</p>);
  render(
    <MemoryRouter initialEntries={[`/admin/company-workspace/data?section=audit${query}`]}>
      <Routes>
        <Route
          element={<AdminCompanyWorkspacePage renderAudit={renderAudit} workspace="data" />}
          path="/admin/company-workspace/data"
        />
        <Route path="/admin/operation-records" element={<p>Global audit route</p>} />
      </Routes>
    </MemoryRouter>,
  );
  return renderAudit;
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('Company workspace audit navigation', () => {
  it('level one can reach the global audit without selecting a company', async () => {
    const renderAudit = renderAuditTab(1);
    const entry = screen.getByRole('link', { name: '查看全部审计记录（含未归属）' });

    await waitFor(() => expect(fetchAdminCompanies).toHaveBeenCalledTimes(1));
    expect(renderAudit).not.toHaveBeenCalled();
    fireEvent.click(entry);
    expect(await screen.findByText('Global audit route')).toBeInTheDocument();
  });

  it('level one retains company filtering and can still reach the global audit', async () => {
    const renderAudit = renderAuditTab(1, '&company=20');

    expect(await screen.findByText('Audit scope: 20')).toBeInTheDocument();
    expect(renderAudit).toHaveBeenLastCalledWith(20);
    expect(screen.getByRole('link', { name: '查看全部审计记录（含未归属）' })).toBeInTheDocument();
  });

  it('level two ignores URL company and has no global audit entry', () => {
    const renderAudit = renderAuditTab(2, '&company=20');

    expect(screen.getByText('Audit scope: 10')).toBeInTheDocument();
    expect(renderAudit).toHaveBeenLastCalledWith(10);
    expect(
      screen.queryByRole('link', { name: '查看全部审计记录（含未归属）' }),
    ).not.toBeInTheDocument();
    expect(fetchAdminCompanies).not.toHaveBeenCalled();
  });
});
