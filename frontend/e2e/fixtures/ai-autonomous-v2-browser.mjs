import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';

const base = 'http://127.0.0.1:38932';
const evidence = process.env.AI_V2_EVIDENCE_DIR;
const password = process.env.MOCK_SEED_PASSWORD;
if (!password || !evidence)
  throw new Error('Use the dedicated seeded test instance and an evidence directory.');
await mkdir(evidence, { recursive: true });
const browser = await chromium.launch(
  process.env.AI_V2_CHROMIUM ? { executablePath: process.env.AI_V2_CHROMIUM } : {},
);
try {
  for (const [name, viewport] of [
    ['desktop', { width: 1440, height: 900 }],
    ['mobile', { width: 390, height: 844 }],
  ]) {
    const page = await browser.newPage({ viewport, locale: 'zh-CN', reducedMotion: 'reduce' });
    let conversationId = null;
    page.on('response', async (response) => {
      if (!response.url().endsWith('/graphql')) return;
      try {
        const result = await response.json();
        conversationId ??= result.data?.createAiConversation?.id;
        if (result.errors)
          console.log(
            'GraphQL',
            result.errors.map((e) => e.extensions?.code ?? e.message),
          );
      } catch {}
    });
    await page.goto(base + '/login');
    await page.getByLabel('账号或邮箱').fill('mock_engineer_chen');
    const credential = page.getByLabel('密码', { exact: true });
    await credential.fill(password);
    await credential.press('Enter');
    await page.waitForURL(/\/engineer(?:\/|$)/, { timeout: 20_000 });
    await page.goto(base + '/engineer/ai');
    const prompt = page.locator('.ai-compose textarea');
    const answers = page.locator('.ai-message:not(.ai-message--mine):not(.ai-message--pending)');
    const kinds = [
      ['PART_LOOKUP', '工作台是做什么的？帮我查下手册', null, 'IDENTIFIED'],
      ['RULE_OUT', '工作台回零正常，行程正常，定位反馈也正常', 7, 'COMPLETE'],
      ['FAULT_LOCATE', '掩模板手臂行程反复卡住，帮我定位异常', 2, 'FAULT'],
      [null, '工作台好像卡了一下，还没测', null, null],
    ];
    for (const [kind, question, stage, phase] of kinds) {
      if (kind !== 'PART_LOOKUP') {
        await page.locator('.ai-scene-stage .ant-select').click();
        const menu = page.locator('.ant-select-dropdown:visible');
        await menu
          .locator('.ant-select-item-option')
          .getByText(stage === null ? '全部阶段' : new RegExp('^' + stage + ' ·'))
          .click();
      }
      const before = await answers.count();
      await prompt.fill(question);
      await page.getByRole('button', { name: '发送问题' }).click();
      await answers.nth(before).waitFor({ timeout: 35_000 });
      if (kind) {
        await page
          .locator(
            'canvas[data-ai-animation-kind="' +
              kind +
              '"][data-ai-animation-phase="' +
              phase +
              '"]',
          )
          .waitFor();
        const expectedLabel = kind === 'FAULT_LOCATE' ? 'AI 推测故障' : 'AI 判断';
        assert.ok((await page.locator('.ai-scene').innerText()).includes(expectedLabel));
        await page.locator('.ai-scene').scrollIntoViewIfNeeded();
        await page.screenshot({
          path: evidence + '/' + name + '-' + kind + '.png',
          fullPage: true,
        });
      } else {
        assert.equal(await page.locator('canvas[data-ai-animation-kind]').count(), 0);
      }
      console.log(name, kind ?? 'text-only', stage ?? 'null');
    }
    assert.ok(conversationId);
    await page.goto(base + '/engineer/ai?conversation=' + conversationId);
    await answers.nth(3).waitFor();
    assert.equal(await answers.count(), 4);
    assert.equal(await page.locator('canvas[data-ai-animation-kind]').count(), 0);
    assert.equal(await answers.getByText('AI 判断', { exact: true }).count(), 3);
    const reopenedQuestion = '复审重开：掩模板手臂行程反复卡住，帮我定位异常';
    await prompt.fill(reopenedQuestion);
    await page.getByRole('button', { name: '发送问题' }).click();
    await page.getByText(reopenedQuestion, { exact: true }).waitFor();
    const pending = page.locator('.ai-message--pending');
    await pending.waitFor({ timeout: 4_000 });
    await page.goto(base + '/engineer/ai?conversation=' + conversationId);
    await pending.waitFor({ timeout: 4_000 });
    // Polling a previously submitted turn must receive the sanitized static graphic without
    // creating a playback gate. Inspect the GraphQL response as well as the actual canvas.
    const resumed = await page.waitForResponse(
      async (response) => {
        if (!response.url().endsWith('/graphql')) return false;
        const result = await response.json().catch(() => null);
        return Object.values(result?.data ?? {}).some(
          (value) => value?.status === 'SUCCEEDED' && value.animation?.version === 2,
        );
      },
      { timeout: 20_000 },
    );
    const result = await resumed.json();
    const status = Object.values(result.data).find((value) => value?.animation?.version === 2);
    assert.equal(status.animation.kind, 'FAULT_LOCATE');
    assert.equal(
      status.visualization?.parts.find((part) => part.partId === 'reticle_arm')?.display,
      'HIGHLIGHT',
    );
    await answers.nth(4).getByText('AI 判断', { exact: true }).waitFor();
    assert.equal(await page.locator('canvas[data-ai-animation-kind]').count(), 0);
    assert.equal(
      await page.locator('.ai-scene').getByText('AI 推测故障', { exact: false }).count(),
      0,
    );
    await page.screenshot({
      path: evidence + '/' + name + '-reopened-pending.png',
      fullPage: true,
    });
    console.log(name, 'reopened pending', 'HIGHLIGHT without replay');
    await page.close();
  }
} finally {
  await browser.close();
}
