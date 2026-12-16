import { assertRestoreRows, type RestoreRow, type RestoreRows } from './local-restore-scope.plan';

const sha256 = 'a'.repeat(64);
const storage_reference = 'a'.repeat(32) + '.pdf';
const originals = [
  { source: 'stored_file:file-1', storage_reference, sha256 },
  { source: 'maintenance_report_attachment:3', storage_reference, sha256 },
];

function fixture(file: RestoreRow = {}, attachment: RestoreRow = {}): RestoreRows {
  return new Map([
    ['maintenance_report', [{ id: 2, ownerOrganizationId: 4 }]],
    [
      'stored_file',
      [
        {
          fileId: 'file-1',
          ownerOrganizationId: 4,
          bindingStatus: 'BOUND',
          businessType: 'MAINTENANCE_REPORT',
          businessId: '2',
          storageReference: storage_reference,
          checksumSha256: sha256,
          ...file,
        },
      ],
    ],
    [
      'maintenance_report_attachment',
      [
        {
          id: 3,
          reportId: 2,
          fileId: 'file-1',
          storageReference: storage_reference,
          checksumSha256: sha256,
          ...attachment,
        },
      ],
    ],
  ]);
}

describe('恢复报告原件共享引用', () => {
  it('接受同一报告中已绑定文件的合法共享引用', () => {
    expect(() => assertRestoreRows(fixture(), 4, 'local', originals)).not.toThrow();
  });

  it.each([
    ['另一个公司', { ownerOrganizationId: 9 }, {}],
    ['不是同一个文件', {}, { fileId: 'file-else' }],
    ['不是同一报告', { businessId: '12' }, {}],
    ['没有可信绑定', { bindingStatus: 'TEMPORARY' }, {}],
    ['同地址但摘要相冲突', {}, { checksumSha256: 'b'.repeat(64) }],
  ])('拒绝%s', (_label, file, attachment) => {
    expect(() => assertRestoreRows(fixture(file, attachment), 4, 'local', originals)).toThrow();
  });

  it('拒绝共享文件缺少任一来源或重复来源', () => {
    for (const manifest of [[originals[0]], [...originals, originals[0]]]) {
      expect(() => assertRestoreRows(fixture(), 4, 'local', manifest)).toThrow();
    }
  });

  it('拒绝无关资料记录借用已绑定的报告原件', () => {
    const rows = new Map(fixture());
    rows.set('reference_document', [
      { id: 5, ownerOrganizationId: 4, storageReference: storage_reference },
    ]);
    expect(() =>
      assertRestoreRows(rows, 4, 'local', [
        ...originals,
        { source: 'reference_document:5', storage_reference, sha256 },
      ]),
    ).toThrow();
  });
});
