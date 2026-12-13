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

const conn = await mysql.createConnection({
  socketPath,
  user: 'root',
  database,
  multipleStatements: true,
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
  const [[seed]] = await conn.query(
    "SELECT COUNT(*) AS n FROM base_user_account WHERE (id = 900001 AND login_name = 'mock_super_admin') OR (id = 900301 AND login_name = 'mock_admin_peer') OR (id = 900101 AND login_name = 'mock_engineer_chen')",
  );
  if (Number(seed.n) !== 3) throw new Error('Run the normal Mock Seed first.');

  await conn.beginTransaction();
  try {
    await conn.query(`
      UPDATE base_user_account SET admin_level=1 WHERE id=900001 AND login_name='mock_super_admin';
      UPDATE base_user_account SET admin_level=2 WHERE id=900301 AND login_name='mock_admin_peer';
      UPDATE base_user_info SET customer_organization_id=1 WHERE account_id=900201 AND customer_organization_id IS NULL;
      UPDATE base_user_info SET customer_organization_id=910002 WHERE account_id=900202 AND customer_organization_id IS NULL;
      UPDATE repair_request SET service_organization_id=1,record_uuid=COALESCE(record_uuid,'2a013bed-6739-4edb-99ee-014a583f90a1') WHERE id=920001 AND request_no='MOCK-RR-2026-0001';
      UPDATE repair_request SET service_organization_id=1,record_uuid=COALESCE(record_uuid,'2a013bed-6739-4edb-99ee-014a583f90a2') WHERE id=920002 AND request_no='MOCK-RR-2026-0002';
      UPDATE repair_request SET service_organization_id=910002,record_uuid=COALESCE(record_uuid,'2a013bed-6739-4edb-99ee-014a583f90a3') WHERE id=920003 AND request_no='MOCK-RR-2026-0003';
      INSERT INTO repair_request_intake(record_uuid,customer_account_id,customer_organization_id,service_organization_id,equipment_model_id,error_code,fault_description,analysis_status,analysis_generation,converted_request_id)
      SELECT CONCAT('6f753d93-1411-4c29-878a-1b94a5',LPAD(r.id,6,'0')),r.customer_account_id,u.customer_organization_id,r.service_organization_id,r.equipment_model_id,r.error_code,r.content_md,'WAITING',0,r.id
      FROM repair_request r JOIN base_user_info u ON u.account_id=r.customer_account_id
      WHERE r.id IN (920001,920002,920003) AND r.request_no LIKE 'MOCK-RR-%'
        AND NOT EXISTS (SELECT 1 FROM repair_request_intake WHERE converted_request_id=r.id);
      UPDATE repair_request r JOIN repair_request_intake i ON i.converted_request_id=r.id
      SET r.intake_id=i.id,r.owner_organization_id=i.customer_organization_id,r.customer_organization_id=i.customer_organization_id
      WHERE r.id IN (920001,920002,920003) AND r.request_no LIKE 'MOCK-RR-%';
      UPDATE repair_request SET closure_status='CLOSED',closed_at=COALESCE(closed_at,NOW(3)),
      handling_result='FIXED',handling_status='COMPLETED',handling_ended_at=COALESCE(handling_ended_at,NOW(3)),
      handling_recorded_at=COALESCE(handling_recorded_at,NOW(3)),handling_recorded_by_account_id=900101
      WHERE id=920002 AND request_no='MOCK-RR-2026-0002' AND accepted_by_engineer_account_id=900101
        AND intake_id IS NOT NULL AND (closure_status IS NULL OR closure_status='OPEN');
    `);

    for (const [uuid, org, engineer, name, title] of [
      ['6e7bbca4-e57b-40df-b903-8280ee943a13', 1, 900101, '陈工', '演示补档：晶圆台吸附检查'],
      [
        '6e7bbca4-e57b-40df-b903-8280ee943a14',
        910002,
        900302,
        '同行工程师',
        '同行演示补档：对准检查',
      ],
    ]) {
      await conn.query(
        `INSERT INTO maintenance_report
          (record_uuid,owner_organization_id,source_type,title,maintenance_engineer_account_id,maintenance_engineer_name_snapshot,
           created_by_account_id,updated_by_account_id,status,current_version_no,phase_flow_version,ai_usage)
         SELECT ?,?,'HISTORICAL_CASE',?,?,?, ?,?,'DRAFT',0,1,'NOT_USED'
         WHERE NOT EXISTS (SELECT 1 FROM maintenance_report WHERE record_uuid=?)`,
        [uuid, org, title, engineer, name, engineer, engineer, uuid],
      );
    }
    await conn.query(`
      INSERT INTO sync_conflict (conflict_id,record_uuid,organization_id,resource_type,version_no,local_version,cloud_version,
        displayed_cloud_version,local_snapshot,cloud_snapshot,conflict_reason,status)
      SELECT '36bd27cc-992b-4601-a803-9e1abc467fde',r.record_uuid,1,'REPAIR_REQUEST',1,1,2,2,
        JSON_OBJECT('schema_version',1,'resource_type','REPAIR_REQUEST','body',JSON_OBJECT('content_md',r.content_md)),
        JSON_OBJECT('schema_version',1,'resource_type','REPAIR_REQUEST','body',JSON_OBJECT('content_md','演示云端版本：晶圆台复检完成。')),
        '演示：本地与云端复检记录不同','PENDING'
      FROM repair_request r WHERE r.id=920001 AND r.request_no='MOCK-RR-2026-0001'
        AND NOT EXISTS (SELECT 1 FROM sync_conflict WHERE conflict_id='36bd27cc-992b-4601-a803-9e1abc467fde');
      INSERT INTO management_audit_event (event_id,actor_account_id,actor_admin_level,organization_id,operation,target_type,target_id,result,detail)
      SELECT 'dcda197b-73fa-426f-9364-2bff18d602ce',900001,1,1,'RESTORE_LOCAL_BUSINESS','LOCAL_RESTORE','demo-preview-restore','FAILED',
        JSON_OBJECT('reason','演示：预检未通过')
      WHERE NOT EXISTS (SELECT 1 FROM management_audit_event WHERE event_id='dcda197b-73fa-426f-9364-2bff18d602ce');
      INSERT INTO engineer_registration_application (account_id,organization_id,status,application_note,submitted_at)
      SELECT 900102,1,'PENDING','演示注册申请：光刻机维护工程师',NOW(3)
      WHERE NOT EXISTS (SELECT 1 FROM engineer_registration_application WHERE account_id=900102);
    `);
    await conn.commit();
    console.log('Role workspace fixtures ready in the isolated preview database.');
  } catch (error) {
    await conn.rollback();
    throw error;
  }
} finally {
  await conn.end();
}
