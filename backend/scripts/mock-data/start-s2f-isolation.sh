#!/usr/bin/env bash
# Explicit continuation of prepare-s2f-isolation.sh, never called by startup/deployment.
set -euo pipefail
umask 077
if [[ $# != 3 || "$1" != '--confirm=S2F-APPLY-PREREQUISITES' ]]; then
  printf '%s\n' '需要 --confirm=S2F-APPLY-PREREQUISITES source|destination|audit 预期UUID。' >&2
  exit 2
fi
side=$2
uuid=$3
case "$side" in
  source) port=33312; redis=36392; api=43121; datasets=(s2-catalog s2-repair) ;;
  destination) port=33313; redis=36393; api=43122; datasets=(s2-catalog) ;;
  audit) port=33314; redis=36394; api=43123; datasets=(s2-catalog) ;;
  *) exit 2 ;;
esac
[[ "$uuid" =~ ^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ ]]
backend=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
root="/home/gandiantx/secure/s2f-protection-20261214-$side"
db="lithography_s2f_${side}_test"
instance="s2f-$side-mysql-20261214"
cd -- "$backend"
[[ "$(git branch --show-current)" == 'feat/full-mock-data' ]]
git diff --cached --quiet
[[ "$(git rev-parse HEAD)" == 453f7d1050d687b284700067cc66780e01fa7ce8 ]]
[[ "$(realpath -- "$root")" == "$root" && "$(stat -c %a -- "$root")" == 700 ]]
[[ "$(cat -- "$root/evidence/server-uuid")" == "$uuid" ]]
[[ "$(docker container inspect --format '{{.Id}}' "$instance")" == "$(cat -- "$root/evidence/container-id")" ]]
[[ "$(docker port "$instance" "$port/tcp")" == "127.0.0.1:$port" ]]
probe=(mysql --defaults-extra-file="$root/probe.cnf" --protocol=TCP -h127.0.0.1 -P"$port" -D "$db" -NB)
[[ "$("${probe[@]}" -e "SELECT CONCAT_WS(' ',DATABASE(),@@server_uuid,@@port)")" == "$db $uuid $port" ]]
if [[ "$side" == audit ]]; then
  [[ "$("${probe[@]}" -e "SELECT COUNT(*) FROM base_user_account WHERE login_name IN ('s2f_audit_l1_01','s2f_audit_l1_02','s2f_audit_l1_03') AND status='ACTIVE'")" == 3 ]]
  [[ "$("${probe[@]}" -e 'SELECT COUNT(*) FROM base_user_account')" == 3 ]]
else
  [[ "$("${probe[@]}" -e 'SELECT COUNT(*) FROM base_user_account')" == 0 ]]
fi
if ss -H -ltn | grep -E ":(($redis)|($api)) " >/dev/null; then exit 3; fi
set -o noclobber
python3 - "$root" "$db" "$port" "$redis" "$api" <<'PY'
from pathlib import Path
import sys
root=Path(sys.argv[1]); db,port,redis,api=sys.argv[2:]
def read(name):
    p=root/(name+'.env'); assert p.resolve()==p and p.stat().st_mode & 0o077 == 0
    return dict(line.split('=',1) for line in p.read_text().splitlines())
a,l,w=map(read,['api','loader','worker'])
for k in ('DB_HOST','DB_PORT','DB_NAME','DB_TIMEZONE','FIELD_ENCRYPTION_KEY','FIELD_ENCRYPTION_IV'):
    assert a[k] and a[k]==l[k]==w[k]
assert (a['DB_HOST'],a['DB_NAME'],a['DB_PORT'],a['REDIS_HOST'],a['REDIS_PORT'],a['APP_HOST'],a['APP_PORT']) == ('127.0.0.1',db,port,'127.0.0.1',redis,'127.0.0.1',api)
assert all(a[k] and a[k]==w[k] for k in ('REDIS_PASSWORD','BULLMQ_PREFIX','REFERENCE_DOCUMENT_STORAGE_DIR','LOCAL_BACKUP_PROTECTION_KEY','LOCAL_BACKUP_STORAGE_DIR'))
assert all(cfg['AI_PROVIDER_MODE']=='mock' and cfg['DB_SYNCHRONIZE']=='false' and cfg['LITHO_RAG_MODE']=='disabled' for cfg in (a,w))
assert not any((root/'run'/x).exists() for x in ('env','.env','src'))
PY
loader=(node_modules/.bin/ts-node -r tsconfig-paths/register scripts/mock-data-loader.ts
  --config-env "$root/loader.env" --expect-database "$db" --expect-server-uuid "$uuid"
  --code-sha "$(git rev-parse HEAD)")
for set_name in "${datasets[@]}"; do
  options=(--dataset "$set_name")
  if [[ "$set_name" == s2-repair ]]; then
    options+=(--storage-root "$root/storage/$db")
  fi
  TZ=Asia/Shanghai "${loader[@]}" "${options[@]}" --mode precheck \
    > "$root/evidence/$set_name-precheck.private.log" 2>&1
  MOCK_DATA_LOADER_PASSWORD="$(cat -- "$root/fixture.secret")" TZ=Asia/Shanghai \
    "${loader[@]}" "${options[@]}" --mode write --confirm APPLY-MOCK-DATA \
      > "$root/evidence/$set_name-load.private.log" 2>&1
  printf '%s\n' "$set_name applied"
done
"${probe[@]}" -e 'SELECT COUNT(*) FROM base_user_account;SELECT COUNT(*) FROM repair_request;SELECT COUNT(*) FROM stored_file' \
  > "$root/evidence/loaded-counts"
if [[ "$side" == source ]]; then
  [[ "$(paste -sd, "$root/evidence/loaded-counts")" == '10,7,3' ]]
elif [[ "$side" == audit ]]; then
  [[ "$(paste -sd, "$root/evidence/loaded-counts")" == '13,0,0' ]]
else
  [[ "$(paste -sd, "$root/evidence/loaded-counts")" == '10,0,0' ]]
fi
node_bin=$(command -v node)
cd -- "$root/run"
ln -s -- "$backend/src" src
nohup /usr/bin/redis-server "$root/redis.conf" > "$root/evidence/redis.private.log" 2>&1 </dev/null &
redis_pid=$!
printf '%s\n' "$redis_pid" > "$root/run/redis.pid"
for _ in $(seq 1 20); do
 if ss -H -lntp | grep "127.0.0.1:$redis " | grep "pid=$redis_pid," >/dev/null; then break; fi
 sleep 1
done
ss -H -lntp | grep "127.0.0.1:$redis " | grep "pid=$redis_pid," >/dev/null
nohup env -i HOME=/home/gandiantx PATH="$(dirname -- "$node_bin"):/usr/bin:/bin" LANG=C.UTF-8 TZ=Asia/Shanghai \
  TS_NODE_PROJECT="$backend/tsconfig.json" TS_NODE_TRANSPILE_ONLY=true TS_NODE_COMPILER_OPTIONS='{"rootDir":"."}' \
  "$node_bin" --env-file="$root/api.env" -r "$backend/node_modules/ts-node/register" \
  -r "$backend/node_modules/tsconfig-paths/register" "$root/run/src/bootstraps/api/main.ts" \
  > "$root/evidence/api.private.log" 2>&1 </dev/null &
api_pid=$!
printf '%s\n' "$api_pid" > "$root/run/api.pid"
for _ in $(seq 1 45); do
  if curl -fsS --max-time 2 "http://127.0.0.1:$api/health/readiness" >/dev/null 2>&1; then break; fi
  sleep 1
done
curl -fsS --max-time 2 "http://127.0.0.1:$api/health/readiness" > "$root/evidence/readiness.private.json"
ss -H -lntp | grep "127.0.0.1:$api " | grep "pid=$api_pid," >/dev/null
printf '%s\n' 'S2-F 前置装载、专用 Redis 和 API 就绪；尚未做恢复任何数据。'
