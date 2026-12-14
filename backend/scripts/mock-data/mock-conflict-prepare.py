#!/usr/bin/env python3
"""Explicit S2-F conflict original preparation; no direct DB writes or cloud calls."""
import hashlib
import json
import os
import re
import secrets
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

CASES = {
    'local': ('source', '33312', '43121', 'cefa330b-f777-11f1-99e0-3a6e23ad6272',
              'local-v2.txt', '0a84d8b1aea266301547126d0b5550e9583778c45bdf6c556ea50000c541a1e5', 2),
    'cloud': ('destination', '33313', '43122', '5a44654b-f788-11f1-8ca2-6e4369be83f9',
              'cloud-v3.txt', '430d0fd6b87b29ce76a89da72513aeafecd2c9e6c79d7b4b0f8573c808c8279a', 3),
}
RECORD = 'a63a52bb-aab7-523e-8dcc-fa756bb26214'
ORDER = 'MOCK-RR-S2-XC-02'
UUID = re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}')


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


def require(condition, stage):
    if not condition:
        raise ValueError(stage)


def cmd(*args):
    return subprocess.check_output(args, text=True, stderr=subprocess.DEVNULL, timeout=10).strip()


def main():
    require(len(sys.argv) in (3,4) and sys.argv[1] == '--confirm=S2F-CONFLICT-ORIGINALS'
            and sys.argv[2] in CASES and (len(sys.argv)==3 or sys.argv[3]=='--resume-existing'), 'operation')
    recover = len(sys.argv)==4
    side, db_port, api_port, uuid, fixture, expected_sha, target_version = CASES[sys.argv[2]]
    root = Path('/home/gandiantx/secure') / ('s2f-protection-20261214-' + side)
    db = 'lithography_s2f_' + side + '_test'
    origin = 'http://127.0.0.1:' + api_port
    container = 's2f-' + side + '-mysql-20261214'
    fs = Path(__file__).resolve().parent / 'fixtures' / 's2-conflict' / fixture
    content = fs.read_bytes()
    name = 'mock-s2f-conflict-' + fixture
    require(hashlib.sha256(content).hexdigest() == expected_sha, 'fixture')

    def private(name):
        p = root / name
        require(p.resolve() == p and p.is_file() and not (p.stat().st_mode & 0o077), 'private file')
        return p

    def sql(q):
        return cmd('/usr/bin/mysql', '--defaults-extra-file=' + str(private('probe.cnf')),
                   '--protocol=TCP', '-h127.0.0.1', '-P' + db_port, '-D', db, '-NB', '-e', q)

    pid = int(private('run/api.pid').read_text())

    def verified():
        require(sql("SELECT CONCAT_WS(' ',DATABASE(),@@server_uuid,@@port)") ==
                db + ' ' + uuid + ' ' + db_port, 'independent identity')
        require(private('evidence/server-uuid').read_text().strip() == uuid, 'declared UUID')
        argv = Path(f'/proc/{pid}/cmdline').read_bytes().split(b'\0')
        require(os.fsencode('--env-file=' + str(private('api.env'))) in argv and
                any(s.endswith(b'/src/bootstraps/api/main.ts') for s in argv), 'official process')
        require(any(f'127.0.0.1:{api_port} ' in s and f'pid={pid},' in s
                    for s in cmd('/usr/bin/ss', '-H', '-ltnp').splitlines()), 'API listener')
        require(cmd('/usr/bin/docker', 'inspect', '--format', '{{.Id}}', container) ==
                private('evidence/container-id').read_text().strip(), 'container identity')
        require(cmd('/usr/bin/docker', 'port', container, db_port + '/tcp') ==
                '127.0.0.1:' + db_port, 'container route')
        sockets = cmd('/usr/bin/ss', '-Hntp', 'state', 'established')
        require(any(f'127.0.0.1:{db_port} ' in s and f'pid={pid},' in s
                    for s in sockets.splitlines()) and
                sql("SELECT DISTINCT DB FROM information_schema.PROCESSLIST WHERE USER='s2f_api'") == db,
                'active API pool')

    def order():
        values = sql(
            "SELECT r.id,r.maintenance_version_no,r.current_revision_no,"
            "IFNULL(r.maintenance_attachment_file_id,'-'),o.id FROM repair_request r "
            "JOIN base_user_account a ON a.id=r.accepted_by_engineer_account_id "
            "JOIN organization o ON o.id=r.owner_organization_id AND o.id=r.service_organization_id "
            "WHERE r.record_uuid='"+RECORD+"' AND r.request_no='"+ORDER+"' AND "
            "a.login_name='mock_xc_eng01' AND o.organization_code='MOCK-XC' "
            "AND r.closure_status='OPEN' AND r.deprecated=0").split('\t')
        require(len(values) == 5 and all(values[i].isdigit() for i in (0, 1, 2, 4)), 'work order')
        return values

    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    def request(path, token=None, data=None, mime='application/json'):
        require(path.startswith('/') and not path.startswith('//'), 'request path')
        headers = {'Content-Type': mime} if data is not None else {}
        if token:
            headers['Authorization'] = 'Bearer ' + token
        return opener.open(urllib.request.Request(origin + path, data, headers), timeout=25)

    def gql(q, variables, token=None):
        with request('/graphql', token, json.dumps({'query': q, 'variables': variables}).encode()) as response:
            envelope = json.load(response)
        require(not envelope.get('errors') and bool(envelope.get('data')), 'GraphQL response')
        return envelope['data']

    def login(name, role, org):
        require(name in ('mock_xc_eng01', 'mock_xc_admin'), 'actor allowlist')
        who = gql('mutation L($i:AuthLoginInput!){login(input:$i){accessToken accountId role restriction engineerOrganizationId}}',
                  {'i': {'loginName': name, 'loginPassword': private('fixture.secret').read_text().strip(),
                         'type': 'PASSWORD', 'audience': 'SSTSWEB'}})['login']
        actual = sql("SELECT a.id FROM base_user_account a JOIN organization_membership m ON m.account_id=a.id "
                     "WHERE a.status='ACTIVE' AND m.status='ACTIVE' AND a.login_name='"+name+
                     "' AND m.member_role='"+role+"' AND m.organization_id="+org)
        require(str(who['accountId']) == actual and who['role'] == role and who['restriction'] == 'NONE'
                and (role != 'ENGINEER' or str(who['engineerOrganizationId']) == org), 'authenticated actor')
        return who['accessToken'], actual

    verified()
    current = order()
    require(current[1:4] == ['1','0','-'], 'never overwrite an existing variant')
    report_before = sql('SELECT id,record_uuid,current_version_no,status FROM maintenance_report ORDER BY id')
    actor, uploader = login('mock_xc_eng01', 'ENGINEER', current[4])
    admin, _ = login('mock_xc_admin', 'SUPER_ADMIN', current[4])
    journal = root / 'journal' / 'conflict-original.reserved.json'
    identity = {'db': db, 'uuid': uuid, 'record': RECORD, 'expectedSha256': expected_sha}
    if recover:
        require(json.loads(private('journal/conflict-original.reserved.json').read_text()) == identity, 'reservation identity')
    else:
        with journal.open('x') as f:
            json.dump(identity, f)
            f.flush()
            os.fsync(f.fileno())
        directory = os.open(journal.parent, os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)

        verified()
        require(sql("SELECT COUNT(*) FROM stored_file WHERE original_filename='"+name+"'") == '0', 'prior same-named upload')
        marker = 'mock-s2f-' + secrets.token_hex(16)
        raw = ('--'+marker+'\r\nContent-Disposition: form-data; name="businessType"\r\n\r\nREPAIR_PROCESS\r\n'
               '--'+marker+'\r\nContent-Disposition: form-data; name="file"; filename="'+name+
               '"\r\nContent-Type: text/plain\r\n\r\n').encode() + content + ('\r\n--'+marker+'--\r\n').encode()
        try:
            with request('/api/stored-files', actor, raw, 'multipart/form-data; boundary='+marker) as response:
                require(response.status == 201, 'original upload receipt')
        except (urllib.error.URLError, TimeoutError):
            pass  # exact independent row plus authenticated temp readback is mandatory; never reupload
    verified()
    row = sql("SELECT file_id,upload_context_id FROM stored_file WHERE original_filename='"+name+
              "' AND uploaded_by_account_id="+uploader+" AND owner_organization_id="+current[4]+
              " AND checksum_sha256='"+expected_sha+"' AND business_type='REPAIR_PROCESS' AND "
              "status='VALID' AND binding_status='TEMPORARY' AND business_id IS NULL").split('\t')
    require(len(row) == 2 and all(UUID.fullmatch(x) for x in row), 'sole actual original')
    fid, context = row
    path = '/api/stored-files/' + fid
    with request(path + '?uploadContextId=' + context, actor) as response:
        envelope = json.load(response)
        info = envelope.get('data',envelope)
    require(isinstance(info,dict) and set(('fileId','uploadContextId','checksumSha256','byteSize')).issubset(info), 'official metadata shape')
    require(info['fileId'] == fid and info['uploadContextId'] == context and
            info['checksumSha256'] == expected_sha and int(info['byteSize']) == len(content), 'official temp metadata')
    with request(path + '/download?uploadContextId=' + context, actor) as response:
        require(response.read(len(content)+1) == content, 'official temp bytes')

    verified()
    now = order()
    require(now == current, 'work-order version changed')
    got = gql('mutation M($i:SaveRepairRequestMaintenanceInput!){saveRepairRequestMaintenance(input:$i){versionNo attachment{fileId}}}',
              {'i':{'requestId': int(current[0]), 'expectedVersion':1, 'supplementaryNote':'合成验收原件',
                    'steps':[], 'panels':[], 'attachment': {'fileId':fid,'uploadContextId':context}}},actor)['saveRepairRequestMaintenance']
    require(got['versionNo'] == 2 and got['attachment']['fileId'] == fid, 'maintenance receipt')
    for v in range(target_version):
        verified()
        prior = order()
        require(prior[2] == str(v) and prior[3] == fid, 'revision predecessor')
        response = gql('mutation R($i:AppendRepairRequestRevisionInput!){appendRepairRequestRevision(input:$i){revisionNo}}',
                       {'i':{'requestId':int(current[0]),'expectedVersion':v,'reason':'S2-F 合成冲突版本验收',
                             'contentMd':f'## Mock S2-F {sys.argv[2]} revision {v+1}\n合成记录，不含业务原件内容。'}},
                       admin)['appendRepairRequestRevision']
        require(response['revisionNo'] == v+1, 'revision receipt')
    verified()
    post = order()
    require(post[2:4] == [str(target_version),fid] and
            sql('SELECT id,record_uuid,current_version_no,status FROM maintenance_report ORDER BY id') == report_before,
            'final independent readback')
    with request(path+'/download', actor) as response:
        require(response.headers.get_content_type() == 'text/plain' and response.read(len(content)+1) == content,
                'final original download')
    return {'side': sys.argv[2], 'database': db, 'serverUuid': uuid, 'recordUuid': RECORD, 'requestNo': ORDER,
            'revision': target_version, 'attachmentId': fid, 'byteSize': len(content), 'sha256': expected_sha}


if __name__ == '__main__':
    try:
        print(json.dumps(main(), ensure_ascii=False))
    except Exception as exc:
        known = str(exc) if isinstance(exc, ValueError) and re.fullmatch(r'[a-zA-Z -]{1,40}', str(exc)) else type(exc).__name__
        print('S2-F 冲突原件停止：'+known+'；保留现场，不重试。', file=sys.stderr)
        sys.exit(1)
