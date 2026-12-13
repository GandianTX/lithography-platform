// scripts/seed-role-workspace-preview.mjs
// Adds only synthetic role-workspace fixtures after the normal Mock Seed.
import mysql from 'mysql2/promise';

const socketPath = process.argv[2];
const database = 'lithography_role_preview_dev';
if (
  process.argv.length !== 3 ||
  !/^\/tmp\/litho-role-preview\.[a-zA-Z0-9]+\/mysql\.sock$/.test(socketPath ?? '')
) {
  throw new Error('This fixture requires an isolated role preview MySQL socket.');
}

const reports = [
  ['6e7bbca4-e57b-40df-b903-8280ee943a13', 'client', 900101, '陈工', '演示补档：晶圆台吸附检查'],
  ['6e7bbca4-e57b-40df-b903-8280ee943a14', 'peer', 900302, '同行工程师', '同行演示补档：对准检查'],
];
const syncConflictId = '36bd27cc-992b-4601-a803-9e1abc467fde';
const auditEventId = 'dcda197b-73fa-426f-9364-2bff18d602ce';
const applicationNote = '演示注册申请：光刻机维护工程师';

const conn = await mysql.createConnection({
  socketPath,
  user: 'root',
  database,
  multipleStatements: true,
  supportBigNumbers: true,
  bigNumberStrings: true,
});
try {
  const [[target]] = await conn.query(
    'SELECT DATABASE() AS db, @@port AS port, @@bind_address AS host',
  );
  if (target.db !== database || Number(target.port) !== 33486 || target.host !== '127.0.0.1') {
    throw new Error(
      'Not the dedicated loopback role preview instance; no fixture writes performed.',
    );
  }
  // The locking preflight must protect missing unique keys until the insert.
  await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
  await conn.beginTransaction();
  try {
    const { client, peer, requests } = await validateTargets(conn);
    await conn.query(
      'UPDATE base_user_account SET admin_level=1 WHERE id=900001 AND admin_level IS NULL; UPDATE base_user_account SET admin_level=2 WHERE id=900301 AND admin_level IS NULL',
    );
    for (const [account, organization] of [
      [900201, client],
      [900202, peer],
    ]) {
      await conn.execute(
        'UPDATE base_user_info SET customer_organization_id=? WHERE account_id=? AND customer_organization_id IS NULL',
        [organization, account],
      );
    }
    for (const request of requests) {
      const { id, row, uuid, intakeUuid, owner, service, intakeId } = request;
      let linkedIntake = intakeId;
      if (linkedIntake === null) {
        const [inserted] = await conn.execute(
          `INSERT INTO repair_request_intake
            (record_uuid,customer_account_id,customer_organization_id,service_organization_id,
             equipment_model_id,error_code,fault_description,analysis_status,analysis_generation,converted_request_id)
           VALUES (?,?,?,?,?,?,?,'WAITING',0,?)`,
          [
            intakeUuid,
            row.customer_account_id,
            owner,
            service,
            row.equipment_model_id,
            row.error_code,
            row.content_md,
            id,
          ],
        );
        linkedIntake = inserted.insertId;
      }
      await conn.execute(
        `UPDATE repair_request SET record_uuid=?,service_organization_id=?,intake_id=?,
           owner_organization_id=?,customer_organization_id=?
         WHERE id=? AND intake_id IS NULL`,
        [uuid, service, linkedIntake, owner, owner, id],
      );
    }
    await conn.query(`
      UPDATE repair_request SET closure_status='CLOSED',closed_at=COALESCE(closed_at,NOW(3)),
      handling_result='FIXED',handling_status='COMPLETED',handling_ended_at=COALESCE(handling_ended_at,NOW(3)),
      handling_recorded_at=COALESCE(handling_recorded_at,NOW(3)),handling_recorded_by_account_id=900101
      WHERE id=920002 AND request_no='MOCK-RR-2026-0002' AND accepted_by_engineer_account_id=900101
        AND intake_id IS NOT NULL AND (closure_status IS NULL OR closure_status='OPEN');
    `);

    for (const [uuid, org, engineer, name, title] of reports) {
      await conn.query(
        `INSERT INTO maintenance_report
          (record_uuid,owner_organization_id,source_type,title,maintenance_engineer_account_id,maintenance_engineer_name_snapshot,
           created_by_account_id,updated_by_account_id,status,current_version_no,phase_flow_version,ai_usage)
         SELECT ?,?,'HISTORICAL_CASE',?,?,?, ?,?,'DRAFT',0,1,'NOT_USED'
         WHERE NOT EXISTS (SELECT 1 FROM maintenance_report WHERE record_uuid=?)`,
        [uuid, org === 'client' ? client : peer, title, engineer, name, engineer, engineer, uuid],
      );
    }
    await conn.query(
      `
      INSERT INTO sync_conflict (conflict_id,record_uuid,organization_id,resource_type,version_no,local_version,cloud_version,
        displayed_cloud_version,local_snapshot,cloud_snapshot,conflict_reason,status)
      SELECT ?,r.record_uuid,?,'REPAIR_REQUEST',1,1,2,2,
        JSON_OBJECT('schema_version',1,'resource_type','REPAIR_REQUEST','body',JSON_OBJECT('content_md',r.content_md)),
        JSON_OBJECT('schema_version',1,'resource_type','REPAIR_REQUEST','body',JSON_OBJECT('content_md','演示云端版本：晶圆台复检完成。')),
        '演示：本地与云端复检记录不同','PENDING'
      FROM repair_request r WHERE r.id=920001 AND r.request_no='MOCK-RR-2026-0001'
        AND NOT EXISTS (SELECT 1 FROM sync_conflict WHERE conflict_id=?);
      INSERT INTO management_audit_event (event_id,actor_account_id,actor_admin_level,organization_id,operation,target_type,target_id,result,detail)
      SELECT ?,900001,1,?,'RESTORE_LOCAL_BUSINESS','LOCAL_RESTORE','demo-preview-restore','FAILED',
        JSON_OBJECT('reason','演示：预检未通过')
      WHERE NOT EXISTS (SELECT 1 FROM management_audit_event WHERE event_id=?);
      INSERT INTO engineer_registration_application (account_id,organization_id,status,application_note,submitted_at)
      SELECT 900102,?,'PENDING',?,NOW(3)
      WHERE NOT EXISTS (SELECT 1 FROM engineer_registration_application WHERE account_id=900102);
    `,
      [
        syncConflictId,
        client,
        syncConflictId,
        auditEventId,
        client,
        auditEventId,
        client,
        applicationNote,
      ],
    );
    await conn.commit();
    console.log('Role workspace fixtures ready in the isolated preview database.');
  } catch (error) {
    await conn.rollback();
    throw error;
  }
} finally {
  await conn.end();
}

function assertFixture(matches, target) {
  if (!matches)
    throw new Error(`Role workspace fixture conflict: ${target}; no fixture writes performed.`);
}

function sameId(left, right) {
  return left !== null && right !== null && String(left) === String(right);
}

async function validateTargets(conn) {
  // Lock both identity keys before any writes. Fixed IDs alone cannot establish fixture ownership.
  const [organizations] = await conn.query(
    "SELECT id,organization_code,kind FROM organization WHERE organization_code IN ('CLIENT_DEFAULT','PEER_ALT') FOR UPDATE",
  );
  const client = organizations.find(
    (org) => org.organization_code === 'CLIENT_DEFAULT' && org.kind === 'CLIENT',
  )?.id;
  const peer = organizations.find(
    (org) => org.organization_code === 'PEER_ALT' && org.kind === 'PEER',
  )?.id;
  assertFixture(client != null && peer != null, 'organization CLIENT_DEFAULT / PEER_ALT');

  for (const [id, login, role, scope] of [
    [900001, 'mock_super_admin', 'SUPER_ADMIN', 1],
    [900301, 'mock_admin_peer', 'SUPER_ADMIN', 2],
    [900101, 'mock_engineer_chen', 'ENGINEER', null],
    [900102, 'mock_engineer_li', 'ENGINEER', null],
    [900302, 'mock_engineer_peer', 'ENGINEER', null],
    [900201, 'mock_customer_alpha', 'CUSTOMER', null],
    [900202, 'mock_customer_beta', 'CUSTOMER', null],
  ]) {
    const [rows] = await conn.execute(
      'SELECT id,login_name,identity_hint,admin_level FROM base_user_account WHERE id=? OR login_name=? FOR UPDATE',
      [id, login],
    );
    const account = rows[0];
    assertFixture(
      rows.length === 1 &&
        sameId(account.id, id) &&
        account.login_name === login &&
        account.identity_hint === role &&
        (scope === null || account.admin_level === null || account.admin_level === scope),
      `base_user_account ${id} (${login})`,
    );
  }
  for (const [account, profile, owner] of [
    [900201, 901201, client],
    [900202, 901202, peer],
  ]) {
    const [rows] = await conn.execute(
      'SELECT id,account_id,customer_organization_id FROM base_user_info WHERE id=? OR account_id=? FOR UPDATE',
      [profile, account],
    );
    const row = rows[0];
    assertFixture(
      rows.length === 1 &&
        sameId(row.id, profile) &&
        sameId(row.account_id, account) &&
        (row.customer_organization_id === null || sameId(row.customer_organization_id, owner)),
      `base_user_info ${profile} (account ${account})`,
    );
  }

  const requests = [];
  for (const [suffix, customer, owner, service] of [
    [1, 900201, client, client],
    [2, 900202, peer, client],
    [3, 900201, client, peer],
  ]) {
    const id = 920000 + suffix;
    const requestNo = `MOCK-RR-2026-000${suffix}`;
    const uuid = `2a013bed-6739-4edb-99ee-014a583f90a${suffix}`;
    const intakeUuid = `6f753d93-1411-4c29-878a-1b94a5${id}`;
    const [orders] = await conn.execute(
      `SELECT id,request_no,record_uuid,customer_account_id,equipment_model_id,error_code,content_md,
              accepted_by_engineer_account_id,intake_id,service_organization_id,owner_organization_id,
              customer_organization_id
       FROM repair_request WHERE id=? OR request_no=? OR record_uuid=? FOR UPDATE`,
      [id, requestNo, uuid],
    );
    const row = orders[0];
    assertFixture(
      orders.length === 1 &&
        sameId(row.id, id) &&
        row.request_no === requestNo &&
        sameId(row.customer_account_id, customer) &&
        (row.record_uuid === null || row.record_uuid === uuid) &&
        (suffix !== 2 || sameId(row.accepted_by_engineer_account_id, 900101)),
      `repair_request ${id} (${requestNo})`,
    );
    const [intakes] = await conn.execute(
      `SELECT id,record_uuid,converted_request_id,customer_account_id,customer_organization_id,
              service_organization_id,equipment_model_id,error_code
       FROM repair_request_intake
       WHERE converted_request_id=? OR record_uuid=? OR id=? FOR UPDATE`,
      [id, intakeUuid, row.intake_id],
    );
    const intake = intakes[0];
    if (row.intake_id === null) {
      assertFixture(
        row.service_organization_id === null &&
          row.owner_organization_id === null &&
          row.customer_organization_id === null,
        `repair_request ${id} already has organization references`,
      );
      assertFixture(
        intakes.length === 0,
        `repair_request_intake for order ${id} (UUID ${intakeUuid})`,
      );
    } else {
      assertFixture(
        intakes.length === 1 &&
          sameId(intake.id, row.intake_id) &&
          intake.record_uuid === intakeUuid &&
          sameId(intake.converted_request_id, id) &&
          sameId(intake.customer_account_id, customer) &&
          sameId(intake.customer_organization_id, owner) &&
          sameId(intake.service_organization_id, service) &&
          sameId(intake.equipment_model_id, row.equipment_model_id) &&
          intake.error_code === row.error_code &&
          row.record_uuid === uuid &&
          sameId(row.owner_organization_id, owner) &&
          sameId(row.customer_organization_id, owner) &&
          sameId(row.service_organization_id, service),
        `repair_request_intake ${row.intake_id} for order ${id} (UUID ${intakeUuid})`,
      );
      const [references] = await conn.execute(
        'SELECT id FROM repair_request WHERE intake_id=? FOR UPDATE',
        [row.intake_id],
      );
      assertFixture(
        references.length === 1 && sameId(references[0].id, id),
        `repair_request_intake ${row.intake_id} references (order ${id})`,
      );
    }
    requests.push({ id, row, uuid, intakeUuid, owner, service, intakeId: row.intake_id });
  }
  for (const [uuid, org, engineer] of reports) {
    const [rows] = await conn.execute(
      `SELECT owner_organization_id,source_type,created_by_account_id,maintenance_engineer_account_id
       FROM maintenance_report WHERE record_uuid=? FOR UPDATE`,
      [uuid],
    );
    const row = rows[0];
    assertFixture(
      rows.length === 0 ||
        (rows.length === 1 &&
          row.source_type === 'HISTORICAL_CASE' &&
          sameId(row.owner_organization_id, org === 'client' ? client : peer) &&
          sameId(row.created_by_account_id, engineer) &&
          sameId(row.maintenance_engineer_account_id, engineer)),
      `maintenance_report ${uuid}`,
    );
  }
  const [conflicts] = await conn.execute(
    'SELECT record_uuid,organization_id,resource_type FROM sync_conflict WHERE conflict_id=? FOR UPDATE',
    [syncConflictId],
  );
  assertFixture(
    conflicts.length === 0 ||
      (conflicts.length === 1 &&
        conflicts[0].record_uuid === requests[0].uuid &&
        sameId(conflicts[0].organization_id, client) &&
        conflicts[0].resource_type === 'REPAIR_REQUEST'),
    `sync_conflict ${syncConflictId}`,
  );
  const [audit] = await conn.execute(
    `SELECT actor_account_id,organization_id,operation,target_type,target_id FROM management_audit_event
     WHERE event_id=? FOR UPDATE`,
    [auditEventId],
  );
  assertFixture(
    audit.length === 0 ||
      (audit.length === 1 &&
        sameId(audit[0].actor_account_id, 900001) &&
        sameId(audit[0].organization_id, client) &&
        audit[0].operation === 'RESTORE_LOCAL_BUSINESS' &&
        audit[0].target_type === 'LOCAL_RESTORE' &&
        audit[0].target_id === 'demo-preview-restore'),
    `management_audit_event ${auditEventId}`,
  );
  const [applications] = await conn.execute(
    'SELECT organization_id,application_note FROM engineer_registration_application WHERE account_id=900102 FOR UPDATE',
  );
  assertFixture(
    applications.length === 0 ||
      (applications.length === 1 &&
        sameId(applications[0].organization_id, client) &&
        applications[0].application_note === applicationNote),
    'engineer_registration_application for account 900102',
  );
  return { client, peer, requests };
}
