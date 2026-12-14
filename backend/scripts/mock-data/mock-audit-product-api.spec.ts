import { readMockAuditPages, softDeleteDisposableMockDocument } from './mock-audit-product-api';

describe('S2-F product-backed audit probes', () => {
  it('requests an explicit company and consistent total for all pages', async () => {
    const first = Array.from({ length: 100 }, (_, eventId) => ({ eventId }));
    const second = [{ eventId: 100 }];
    const gql = jest
      .fn()
      .mockResolvedValueOnce({ managementAuditEvents: { items: first, total: 101, page: 1 } })
      .mockResolvedValueOnce({ managementAuditEvents: { items: second, total: 101, page: 2 } });
    await expect(readMockAuditPages(gql, 7)).resolves.toEqual([...first, ...second]);
    expect(gql).toHaveBeenNthCalledWith(2, expect.any(String), {
      p: { mode: 'OFFSET', page: 2, pageSize: 100, withTotal: true },
      org: 7,
    });
  });

  it('refuses incomplete or changing observation', async () => {
    const gql = jest.fn().mockResolvedValue({
      managementAuditEvents: { items: [{ eventId: 1 }], total: 101, page: 1 },
    });
    await expect(readMockAuditPages(gql, 7)).rejects.toThrow('incomplete');
  });

  it('uses the formal expectedVersion 0 for a newly submitted document', async () => {
    const gql = jest
      .fn()
      .mockResolvedValue({ adminDeleteReferenceDocument: { id: 2, revisionNo: 1 } });
    const doc = { id: 2, organizationId: 7, revisionNo: 0, title: 'MOCK-S2F-AUDIT-DISPOSABLE-XC' };
    await expect(
      softDeleteDisposableMockDocument(gql, 'S2F-DISPOSABLE-DOCUMENT', 1, 7, doc),
    ).resolves.toEqual({ documentId: 2, revisionNo: 1 });
    expect(gql).toHaveBeenCalledWith(expect.any(String), {
      id: 2,
      i: { expectedVersion: 0, reason: expect.any(String) },
    });
  });

  it('does not touch documents outside the explicit fixture and L1 scope', async () => {
    const gql = jest.fn();
    const doc = { id: 2, organizationId: 7, revisionNo: 1, title: 'MOCK-S2F-AUDIT-DISPOSABLE-XC' };
    await expect(
      softDeleteDisposableMockDocument(gql, 'S2F-DISPOSABLE-DOCUMENT', 2, 7, doc),
    ).rejects.toThrow('disposable');
    await expect(
      softDeleteDisposableMockDocument(gql, 'S2F-DISPOSABLE-DOCUMENT', 1, 8, doc),
    ).rejects.toThrow('disposable');
    expect(gql).not.toHaveBeenCalled();
  });
});
