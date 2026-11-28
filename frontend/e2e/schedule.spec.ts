import { test, expect } from '@playwright/test';

test('schedule navigation, manual recurrence, persistence and narrow layout', async ({ page, request }) => {
  const existing = await (await request.get('/api/schedule')).json();
  for (const event of existing.events) if (event.source === 'manual') await request.delete('/api/schedule/events/' + event.id);
  await page.goto('/');
  const input = page.getByRole('textbox', { name: '你的问题或追问' });
  await expect(input).toBeEnabled();
  await input.fill('保留这条草稿');
  await page.getByRole('button', { name: '日程', exact: true }).click();
  await expect(page.getByRole('main', { name: '日程表' })).toBeVisible();
  await page.getByLabel('跳转日期').fill('2026-11-30');
  await page.getByRole('button', { name: '添加日程', exact: true }).click();
  await page.getByLabel('名称', { exact: true }).fill('合成课程');
  await page.getByLabel('地点', { exact: true }).fill('合成教室');
  await page.getByLabel('每周重复').check();
  await page.getByLabel('重复至').fill('2026-12-14');
  await page.getByRole('button', { name: '保存日程' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.calendar-event')).toContainText('合成课程');
  await page.getByRole('button', { name: '下一周' }).click();
  await expect(page.locator('.calendar-event')).toContainText('合成课程');
  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await expect(input).toHaveValue('保留这条草稿');
  await page.reload();
  await page.getByRole('button', { name: '日程', exact: true }).click();
  await page.getByLabel('跳转日期').fill('2026-11-30');
  await expect(page.locator('.calendar-event')).toContainText('合成课程');
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: '../.private/verification/schedule-desktop.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('.schedule-list-event')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  await page.screenshot({ path: '../.private/verification/schedule-mobile.png' });
  await page.locator('.schedule-list-event').click();
  await page.getByRole('button', { name: '编辑日程' }).click();
  await page.getByLabel('名称', { exact: true }).fill('修改后的课程');
  await page.getByRole('button', { name: '保存日程' }).click();
  await expect(page.locator('.schedule-list-event')).toContainText('修改后的课程');
  await page.locator('.schedule-list-event').click();
  await page.getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('button', { name: '确认删除' }).click();
  await expect(page.locator('.schedule-list-event')).toHaveCount(0);
  await page.getByRole('button', { name: '教务同步', exact: true }).click();
  await expect(page.getByRole('button', { name: '打开教务登录' })).toBeDisabled();
});

test('courses and exams share a readable week with filters and desktop sync feedback', async ({ page, request }) => {
  for (const [day, title, kind, hour] of [
    ['30', '合成课程：机器学习', 'course', '08'], ['30', '合成课程：学术写作', 'course', '13'],
    ['01', '合成课程：概率论', 'course', '09'], ['02', '合成考试：数据结构', 'exam', '10'],
    ['03', '合成课程：计算机视觉', 'course', '13'], ['04', '合成考试：统计方法', 'exam', '09'],
  ]) {
    const date = day === '30' ? '2026-11-30' : `2026-12-${day}`;
    await request.post('/api/schedule/events', { data: { title, kind, start: `${date}T${hour}:00`, end: `${date}T${String(Number(hour) + 2).padStart(2, '0')}:00`, location: '合成教室 H101' } });
  }
  await page.addInitScript(() => {
    Object.assign(window, { academic: {
      login: async () => ({ ok: true }), logout: async () => ({ ok: true }),
      sync: async () => ({ error: '合成同步失败，原有日程已保留。' }),
    } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '日程', exact: true }).click();
  await page.getByLabel('跳转日期').fill('2026-11-30');
  await expect(page.locator('.calendar-event')).toHaveCount(6);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('heading', { name: '日程', exact: true }).click();
  await page.screenshot({ path: '../.private/verification/schedule-desktop.png' });
  await page.getByLabel('日程类型筛选').selectOption('exam');
  await expect(page.locator('.calendar-event')).toHaveCount(2);
  await page.getByRole('button', { name: '教务同步', exact: true }).click();
  await page.getByRole('button', { name: '登录完成，开始同步' }).click();
  await expect(page.getByRole('alert')).toContainText('原有日程已保留');
  await page.getByRole('button', { name: '关闭教务同步' }).click();
  await expect(page.locator('.calendar-event')).toHaveCount(2);
  await page.getByLabel('日程类型筛选').selectOption('all');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('heading', { name: '日程', exact: true }).click();
  await page.screenshot({ path: '../.private/verification/schedule-mobile.png' });
  const data = await (await request.get('/api/schedule')).json();
  for (const event of data.events) await request.delete('/api/schedule/events/' + event.id);
});
