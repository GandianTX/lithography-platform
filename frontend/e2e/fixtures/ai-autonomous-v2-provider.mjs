// Fixed HTTP acceptance fixture only. Never use this as the deployed AI service.
import http from 'node:http';

const sceneParts = [
  'controller',
  'reticle_cassette',
  'reticle_arm',
  'reticle_table',
  'reticle_vacuum',
  'positioning_laser',
  'wafer_cassette',
  'wafer_arm',
  'alignment_table',
  'wafer_stage',
  'projection_lens',
];
const port = Number(process.env.AI_V2_FIXTURE_PORT ?? 38933);
http
  .createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/diagnose') {
      res.writeHead(404).end();
      return;
    }
    const raw = [];
    for await (const chunk of req) raw.push(chunk);
    try {
      const body = JSON.parse(Buffer.concat(raw).toString('utf8'));
      if (
        body.schemaVersion !== 2 ||
        (body.animationContext &&
          (Object.keys(body.animationContext).length !== 1 ||
            body.animationContext.catalogVersion !== 'LITHO_PARTS_V1'))
      ) {
        res.writeHead(422).end();
        return;
      }
      const q = body.question;
      const stage = body.context.stage;
      const partId = q.includes('掩模板') ? 'reticle_arm' : 'wafer_stage';
      const code = (checkCode, outcome, label) => ({ checkCode, outcome, label });
      let kind = null;
      let steps = [];
      if (q.includes('查下手册')) kind = 'PART_LOOKUP';
      if (q.includes('回零正常')) {
        kind = 'RULE_OUT';
        steps = [code('HOME_RETURN', 'NORMAL', '回零暂可排除')];
        if (q.includes('行程正常'))
          steps.push(
            code('TRAVEL', 'NORMAL', '行程暂可排除'),
            code('POSITION_FEEDBACK', 'NORMAL', '定位反馈暂可排除'),
          );
      }
      if (q.includes('行程反复卡住')) {
        kind = 'FAULT_LOCATE';
        steps = [code('TRAVEL', 'FAULT', '行程可能异常')];
      }
      const animation =
        kind && body.animationContext
          ? {
              version: 2,
              kind,
              partId,
              stage,
              isFault: kind === 'PART_LOOKUP' ? null : kind === 'FAULT_LOCATE',
              steps,
            }
          : null;
      const payload = {
        schemaVersion: 2,
        requestId: body.requestId,
        content: {
          text: kind
            ? '固定验收回包：仅供 AI 判断，不代表实测确认。'
            : '固定验收回包：信息不足，请先核对设备现象。',
          visualization:
            q.includes('复审重开') && animation
              ? {
                  sceneId: 'LITHO_WORKFLOW_V1',
                  stage,
                  parts: sceneParts.map((id) => ({
                    partId: id,
                    display: id === partId ? 'WARNING' : 'NORMAL',
                  })),
                }
              : null,
          animation,
        },
      };
      if (q.includes('复审重开')) await new Promise((resolve) => setTimeout(resolve, 5_000));
      console.log(JSON.stringify({ request: body, response: payload }));
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload));
    } catch {
      res.writeHead(400).end();
    }
  })
  .listen(port, '127.0.0.1');
