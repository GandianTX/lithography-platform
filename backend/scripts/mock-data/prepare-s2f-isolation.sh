#!/usr/bin/env bash
# Independent Mock Data: reserve a fresh local MySQL instance and migrate structure only.
# Never rerun against a prior reservation. This script does not run Seed or start the API.
set -euo pipefail
umask 077
if [[ $# != 2 || "$1" != '--confirm=S2F-NEW-ISOLATION' ]]; then
  printf '%s\n' '需要 --confirm=S2F-NEW-ISOLATION source|destination|audit；未执行任何写入。' >&2
  exit 2
fi
side=$2
case "$side" in
  source) port=33312; redis=36392; api=43121 ;;
  destination) port=33313; redis=36393; api=43122 ;;
  audit) port=33314; redis=36394; api=43123 ;;
  *) printf '%s\n' '未知 S2-F 目标；未执行任何写入。' >&2; exit 2 ;;
esac
backend=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
repo=$(cd -- "$backend/.." && pwd -P)
cd -- "$repo"
[[ "$(git branch --show-current)" == 'feat/full-mock-data' ]]
git diff --cached --quiet
[[ "$(git rev-parse HEAD)" == 453f7d1050d687b284700067cc66780e01fa7ce8 ]]
secure=/home/gandiantx/secure
[[ "$(realpath -- "$secure")" == "$secure" && -d "$secure" && ! -L "$secure" ]]
root="$secure/s2f-protection-20261214-$side"
db="lithography_s2f_${side}_test"
instance="s2f-$side-mysql-20261214"
volume="s2f-$side-mysql-data-20261214"
network="s2f-$side-network-20261214"
if [[ -e "$root" || -L "$root" ]] ||
   docker container inspect "$instance" >/dev/null 2>&1 ||
   docker volume inspect "$volume" >/dev/null 2>&1 ||
   docker network inspect "$network" >/dev/null 2>&1 ||
   ss -H -ltn | grep -E ":(($port)|($redis)|($api)) " >/dev/null; then
  printf '%s\n' '发现现有目录、实例、卷、网络或端口；不会复用。' >&2
  exit 3
fi
docker image inspect mysql:8.0 >/dev/null
[[ -x "$backend/node_modules/.bin/ts-node" ]]
mkdir -m 700 -- "$root"
for child in evidence run storage journal backup exchange; do mkdir -m 700 -- "$root/$child"; done
mkdir -m 700 -- "$root/storage/$db"
python3 - "$root" "$side" "$db" "$port" "$redis" "$api" <<'PY'
from pathlib import Path
import json
import secrets
import sys
r=Path(sys.argv[1]); side,db,port,redis,api=sys.argv[2:]
passwords={n:secrets.token_hex(32) for n in (
    'root', 'deploy', 'loader', 'api', 'worker', 'probe', 'fixture', 'jwt', 'pagination',
    'field', 'fieldIv', 'redis', 'protection',
)}
def write(name, text):
    with (r/name).open('x') as f:
        f.write(text)
write('docker.env', 'MYSQL_ROOT_PASSWORD='+passwords['root']+'\n')
write('root.cnf', '[client]\nuser=root\npassword='+passwords['root']+'\n')
write('probe.cnf', '[client]\nuser=s2f_probe\npassword='+passwords['probe']+'\n')
fixture = passwords['fixture'][:48]
write('fixture.secret', 'Fg5!'+ '-'.join(fixture[i:i+2] for i in range(0,len(fixture),2))+'\n')
if side=='audit':
    def test_password():
        a=secrets.token_hex(24)
        return 'Fg5!'+ '-'.join(a[i:i+2] for i in range(0,len(a),2))
    accounts=[dict(login_name=f's2f_audit_l1_0{i}',password=test_password(),
                   nickname=f'S2F Audit L1 {i}',organization_code='MOCK-AUDIT-CLIENT')
              for i in (1,2,3)]
    write('admin-bootstrap.json', json.dumps(dict(schema_version=2, level_one_accounts=accounts, default_managed_companies=[])))
    write('audit-l1-replacement.secret',test_password()+'\n')
    write('organization-bootstrap.json',json.dumps(dict(schema_version=1,organizations=[
        dict(organization_code='MOCK-AUDIT-CLIENT',name='S2F Audit Client Fixture',kind='CLIENT',
             is_managed_company=False,is_service_provider=False,status='ACTIVE')
    ])))
write('redis.conf', 'bind 127.0.0.1\nprotected-mode yes\nport '+redis+
      '\nsave ""\nappendonly no\nrequirepass '+passwords['redis']+'\n')
scope={'deploy':'ALL PRIVILEGES','loader':'SELECT,INSERT,UPDATE','api':'SELECT,INSERT,UPDATE,DELETE',
       'worker':'SELECT,INSERT,UPDATE,DELETE','probe':'SELECT'}
sql=['CREATE DATABASE '+db+' CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;']
for n,g in scope.items():
    u="'s2f_"+n+"'@'%'"
    sql.extend(["CREATE USER "+u+" IDENTIFIED BY '"+passwords[n]+"';", "GRANT "+g+" ON "+db+".* TO "+u+";"])
sql.append("GRANT PROCESS ON *.* TO 's2f_probe'@'%';")
write('roles.sql', '\n'.join(sql)+'\n')
dbfields={'DB_HOST':'127.0.0.1','DB_PORT':port,'DB_NAME':db,'DB_TIMEZONE':'+08:00','DB_SYNCHRONIZE':'false',
          'DB_LOGGING':'false','FIELD_ENCRYPTION_KEY':passwords['field'],'FIELD_ENCRYPTION_IV':passwords['fieldIv'][:16]}
runtime={'NODE_ENV':'development','AI_PROVIDER_MODE':'mock','LITHO_RAG_MODE':'disabled',
         'APP_CORS_ENABLED':'false','GRAPHQL_INTROSPECTION_ENABLED':'false','GRAPHQL_SANDBOX_ENABLED':'false',
         'REDIS_HOST':'127.0.0.1','REDIS_PORT':redis,'REDIS_DB':'0','REDIS_PASSWORD':passwords['redis'],
         'REDIS_TLS':'false','BULLMQ_PREFIX':'s2f-'+side+'-20261214','JWT_SECRET':passwords['jwt'],
         'JWT_ENABLE_REFRESH':'false','PAGINATION_HMAC_SECRET':passwords['pagination'],
         'REFERENCE_DOCUMENT_STORAGE_DIR':str(r/'storage'/db),'LOCAL_BACKUP_STORAGE_DIR':str(r/'backup'),
         'LOCAL_BACKUP_PROTECTION_KEY_ID':'s2f-'+side,'LOCAL_BACKUP_PROTECTION_KEY':passwords['protection'],
         'AI_CONVERSATION_EXPORT_PDF_FONT_PATH':'/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf',
         'AI_QUEUE_DEBUG_ENABLED':'false','EMAIL_QUEUE_DEBUG_ENABLED':'false'}
for name in ('deploy','loader','api','worker'):
    conf={**dbfields,'DB_USER':'s2f_'+name,'DB_PASS':passwords[name]}
    if name in ('api','worker'):
        conf.update(runtime)
    if name=='api':
        conf.update(APP_HOST='127.0.0.1', APP_PORT=api)
    write(name+'.env',''.join(k+'='+v+'\n' for k,v in conf.items()))
PY
docker network create "$network" > "$root/evidence/network-id"
docker volume create "$volume" > "$root/evidence/volume"
docker run -d --pull=never --name "$instance" --network "$network" -p "127.0.0.1:$port:$port" \
  --mount "type=volume,source=$volume,target=/var/lib/mysql" \
  --mount "type=bind,source=$root/root.cnf,target=/opt/s2f-root.cnf,readonly" \
  --env-file "$root/docker.env" mysql:8.0 --port="$port" --default-time-zone=+08:00 \
  > "$root/evidence/container-id"
rootclient=(docker exec "$instance" mysql --defaults-extra-file=/opt/s2f-root.cnf -NB)
for _ in $(seq 1 55); do
  if [[ "$("${rootclient[@]}" -e 'SELECT @@port' </dev/null 2>/dev/null)" == "$port" ]]; then break; fi
  sleep 1
done
[[ "$("${rootclient[@]}" -e 'SELECT @@port' </dev/null)" == "$port" ]]
docker exec -i "$instance" mysql --defaults-extra-file=/opt/s2f-root.cnf \
  < "$root/roles.sql" > "$root/evidence/roles.private.log" 2>&1
probe=(mysql --defaults-extra-file="$root/probe.cnf" --protocol=TCP -h127.0.0.1 -P"$port" -D "$db" -NB)
uuid=$("${probe[@]}" -e 'SELECT @@server_uuid')
[[ "$uuid" =~ ^[a-f0-9-]{36}$ ]]
[[ "$("${probe[@]}" -e "SELECT CONCAT_WS(' ',DATABASE(),@@server_uuid,@@port)")" == "$db $uuid $port" ]]
[[ "$("${probe[@]}" -e 'SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE()')" == 0 ]]
printf '%s\n' "$uuid" > "$root/evidence/server-uuid"
cd -- "$backend"
init=()
if [[ "$side" == audit ]]; then
  init+=(--environment development --expect-server-uuid "$uuid"
    --organization-bootstrap-file "$root/organization-bootstrap.json" --confirm-organization-bootstrap APPLY-ORGANIZATION-BOOTSTRAP
    --admin-bootstrap-file "$root/admin-bootstrap.json" --confirm-admin-bootstrap APPLY-ADMIN-BOOTSTRAP)
fi
npm run database:deploy -- --mode init --config-file "$root/deploy.env" --database "$db" --confirm-database "$db" "${init[@]}" \
  > "$root/evidence/deploy.private.log" 2>&1
for operation in status verify; do
  node_modules/.bin/ts-node -r tsconfig-paths/register scripts/migration.ts "$operation" \
    --config-file "$root/deploy.env" --database "$db" > "$root/evidence/migration-$operation.private.log" 2>&1
done
"${probe[@]}" -e 'SELECT DATABASE(),@@server_uuid,@@port,(SELECT COUNT(*) FROM migrations)' \
  | tee "$root/evidence/target.tsv"
printf '%s\n' 'S2-F 结构准备完成；尚未装载、启 API／Worker 或恢复。'
