import {
  assertPackageOriginalManifest,
  assertRestoreRows,
  type RestoreRow,
  type RestoreRows,
} from './local-restore-scope.plan';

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

describe('恢复冻结版本保留的退役原件', () => {
  function historic(
    file: RestoreRow = {},
    attachment: RestoreRow = {},
    version: RestoreRow | null = {},
    link: RestoreRow | null = {},
  ): RestoreRows {
    const rows = new Map(
      fixture(
        {
          bindingStatus: 'TEMPORARY',
          businessId: null,
          status: 'VALID',
          verifiedAt: '2026-12-16T00:00:00.000Z',
          ...file,
        },
        { status: 'RETIRED', ...attachment },
      ),
    );
    if (version) rows.set('maintenance_report_version', [{ id: 10, reportId: 2, ...version }]);
    if (link) {
      rows.set('maintenance_report_version_attachment', [
        { versionId: 10, reportId: 2, attachmentId: 3, publishFlag: false, ...link },
      ]);
    }
    return rows;
  }

  it('包校验和正式写入校验均接受带冻结归属证据的已核验原件', () => {
    expect(() => assertPackageOriginalManifest(historic(), 4, originals)).not.toThrow();
    expect(() => assertRestoreRows(historic(), 4, 'local', originals)).not.toThrow();
  });

  it.each([
    ['跨公司登记', historic({ ownerOrganizationId: 9 })],
    ['未核验登记', historic({ verifiedAt: null })],
    ['非有效登记', historic({ status: 'FAILED' })],
    ['仍有业务绑定', historic({ businessId: '2' })],
    ['附件仍是当前版本', historic({}, { status: 'CURRENT' })],
    ['不同文件 ID', historic({}, { fileId: 'other' })],
    ['缺冻结版本', historic({}, {}, null)],
    ['缺冻结关系', historic({}, {}, {}, null)],
    ['关系指向其他报告', historic({}, {}, {}, { reportId: 7 })],
    ['版本属于其他报告', historic({}, {}, { reportId: 7 })],
    ['关系指向其他附件', historic({}, {}, {}, { attachmentId: 99 })],
    ['登记没有摘要', historic({ checksumSha256: null })],
    ['附件没有摘要', historic({}, { checksumSha256: null })],
    ['附件摘要冲突', historic({}, { checksumSha256: 'b'.repeat(64) })],
  ])('包校验拒绝%s', (_label, rows) => {
    expect(() => assertPackageOriginalManifest(rows, 4, originals)).toThrow();
  });
});
