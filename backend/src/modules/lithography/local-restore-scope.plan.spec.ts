import type { BackupRestoreTable } from '@core/local-runtime/policy/protected-backup.policy';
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

describe('恢复未冻结的退役草稿原件', () => {
  const begin = '2026-12-16T00:01:00.000Z';
  const end = '2026-12-16T00:02:00.000Z';

  function draft(
    file: RestoreRow = {},
    attachment: RestoreRow = {},
    report: RestoreRow = {},
  ): Map<BackupRestoreTable, readonly RestoreRow[]> {
    const rows = new Map(
      fixture(
        {
          bindingStatus: 'TEMPORARY',
          businessId: null,
          status: 'VALID',
          verifiedAt: '2026-12-16T00:00:00.000Z',
          uploadedByAccountId: 8,
          byteSize: '6',
          ...file,
        },
        {
          status: 'RETIRED',
          uploadedByAccountId: 8,
          byteSize: 6,
          createdAt: begin,
          retiredAt: end,
          ...attachment,
        },
      ),
    );
    rows.set('maintenance_report', [
      {
        id: 2,
        ownerOrganizationId: 4,
        maintenanceEngineerAccountId: 8,
        currentVersionNo: 0,
        status: 'DRAFT',
        ...report,
      },
    ]);
    return rows;
  }

  it('允许首次提交前更换的退役草稿件，不要求伪造冻结关系', () => {
    expect(() => assertPackageOriginalManifest(draft(), 4, originals)).not.toThrow();
    expect(() => assertRestoreRows(draft(), 4, 'local', originals)).not.toThrow();
  });

  it('允许换件后报告已提交，但旧件在首次冻结前已经退役', () => {
    const rows = draft({}, {}, { currentVersionNo: 1, status: 'SUBMITTED' });
    rows.set('maintenance_report_version', [
      { id: 10, reportId: 2, versionNo: 1, submittedAt: '2026-12-16T00:03:00.000Z' },
    ]);
    expect(() => assertPackageOriginalManifest(rows, 4, originals)).not.toThrow();
  });

  it.each([
    ['外公司文件', draft({ ownerOrganizationId: 9 })],
    ['非报告用途', draft({ businessType: 'REPAIR_PROCESS' })],
    ['上传者不一致', draft({ uploadedByAccountId: 9 })],
    ['与报告负责人不一致', draft({}, {}, { maintenanceEngineerAccountId: 9 })],
    ['附件文件 ID 不符', draft({}, { fileId: 'other' })],
    ['附件报告 ID 不符', draft({}, { reportId: 9 })],
    ['摘要冲突', draft({}, { checksumSha256: 'b'.repeat(64) })],
    ['字节数不一致', draft({}, { byteSize: 7 })],
    ['缺少退役时间', draft({}, { retiredAt: null })],
    ['缺少声明存在的版本', draft({}, {}, { currentVersionNo: 1, status: 'SUBMITTED' })],
  ])('拒绝%s', (_label, rows) => {
    expect(() => assertPackageOriginalManifest(rows, 4, originals)).toThrow();
  });

  it('附件处于有效期间曾冻结，不允许把缺失版本关系当成草稿退役', () => {
    const rows = draft({}, {}, { currentVersionNo: 1, status: 'RETURNED' });
    rows.set('maintenance_report_version', [
      { id: 10, reportId: 2, versionNo: 1, submittedAt: '2026-12-16T00:01:30.000Z' },
    ]);
    expect(() => assertPackageOriginalManifest(rows, 4, originals)).toThrow();
  });

  it('允许两次冻结之间的草稿中间件，但不缺省跳过版本', () => {
    const rows = draft({}, {}, { currentVersionNo: 2, status: 'PENDING_REVIEW' });
    const v1 = { id: 10, reportId: 2, versionNo: 1, submittedAt: '2026-12-16T00:00:50.000Z' };
    const v2 = { id: 11, reportId: 2, versionNo: 2, submittedAt: '2026-12-16T00:03:00.000Z' };
    rows.set('maintenance_report_version', [v1, v2]);
    expect(() => assertPackageOriginalManifest(rows, 4, originals)).not.toThrow();
    rows.set('maintenance_report_version', [v1, { ...v2, versionNo: 1 }]);
    expect(() => assertPackageOriginalManifest(rows, 4, originals)).toThrow();
  });

  it('拒绝同一 fileId 在同公司另一个报告也被引用，即使路径不相同', () => {
    const rows = draft();
    const report = rows.get('maintenance_report')![0];
    const attachment = rows.get('maintenance_report_attachment')![0];
    const otherReference = 'b'.repeat(32) + '.pdf';
    rows.set('maintenance_report', [report, { ...report, id: 7 }]);
    rows.set('maintenance_report_attachment', [
      attachment,
      { ...attachment, id: 9, reportId: 7, storageReference: otherReference },
    ]);
    expect(() =>
      assertPackageOriginalManifest(rows, 4, [
        ...originals,
        { source: 'maintenance_report_attachment:9', storage_reference: otherReference, sha256 },
      ]),
    ).toThrow();
  });

  it('拒绝无效冻结关系落入草稿退役分支', () => {
    const rows = draft();
    rows.set('maintenance_report_version_attachment', [
      { versionId: 10, attachmentId: 3, reportId: 9 },
    ]);
    expect(() => assertPackageOriginalManifest(rows, 4, originals)).toThrow();
  });
});
