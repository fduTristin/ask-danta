import { test, expect } from '@playwright/test';
import { mergeCourseSlots, positionEvents } from '../src/schedule-data';
import type { ScheduleEvent } from '../src/schedule-data';

const importedSlot = (id: string, start: string, end: string, overrides: Partial<ScheduleEvent> = {}): ScheduleEvent => ({ id, source: 'academic', kind: 'course', title: '合成机器学习', start: `2026-11-23T${start}:00`, end: `2026-11-23T${end}:00`, location: '合成教室', teacher: '合成教师', notes: '', repeat_until: null, ...overrides });

test('consecutive imported slots merge without changing stored events or unrelated schedules', () => {
  const slots = [importedSlot('1', '09:55', '10:40'), importedSlot('2', '10:50', '11:35'), importedSlot('3', '11:45', '12:30'), importedSlot('4', '13:30', '14:15')];
  const original = JSON.stringify(slots);
  const merged = mergeCourseSlots(slots);
  expect(merged).toHaveLength(2);
  expect(merged[0].end).toBe('2026-11-23T12:30:00');
  expect(JSON.stringify(slots)).toBe(original);
  for (const override of [{ source: 'manual' as const }, { kind: 'exam' as const }, { location: '另一教室' }, { teacher: '另一教师' }]) {
    expect(mergeCourseSlots([slots[0], { ...slots[1], ...override }])).toHaveLength(2);
  }
  const layout = positionEvents([slots[0], importedSlot('overlap', '10:00', '10:30'), slots[3]]);
  expect(layout.map(item => item.columns)).toEqual([2, 2, 1]);
});

test('imported timetable and icon-only navigation match the reported layout', async ({ page }) => {
  const events = [importedSlot('1', '09:55', '10:40'), importedSlot('2', '10:50', '11:35'), importedSlot('3', '11:45', '12:30'), importedSlot('4', '13:30', '14:15')];
  await page.route('**/api/schedule', route => route.fulfill({ json: { events, sync: null } }));
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: '主导航' });
  await expect(nav.locator('img')).toHaveCount(0);
  await expect(page.locator('.sidebar .brand')).toHaveCount(0);
  await expect(page.locator('.topbar')).not.toContainText('Ask Danta');
  await expect(nav.getByRole('tooltip', { includeHidden: true, name: 'Home' })).toBeHidden();
  await nav.getByRole('button', { name: 'Home', exact: true }).hover();
  await expect(nav.getByRole('tooltip', { name: 'Home' })).toBeVisible();
  await page.screenshot({ path: '../.private/verification/home-icon-navigation.png' });
  await nav.getByRole('button', { name: '日程', exact: true }).click();
  await expect(nav.getByRole('button', { name: '日程', exact: true }).locator('svg')).toHaveCSS('color', 'rgb(17, 17, 17)');
  await page.getByLabel('跳转日期').fill('2026-11-23');
  await expect(page.locator('.calendar-event')).toHaveCount(2);
  await expect(page.locator('.calendar-event').first()).toContainText('09:55–12:30');
  await page.locator('.calendar-event').first().click();
  await expect(page.getByRole('dialog')).toContainText('09:55–12:30');
  await page.getByRole('button', { name: '关闭课程详情' }).click();
  // Reproduce larger desktop scaling as in the supplied screenshot.
  await page.setViewportSize({ width: 1500, height: 1000 });
  await page.evaluate(() => { document.body.style.zoom = '1.5'; });
  const shortCard = page.locator('.calendar-event').last();
  await expect(shortCard.locator('span')).toHaveCount(1);
  expect(await shortCard.evaluate(node => node.scrollHeight <= node.clientHeight)).toBeTruthy();
  await page.screenshot({ path: '../.private/verification/schedule-merged-scaled.png' });
});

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
  await expect(page.getByRole('button', { name: '打开教务登录' })).toBeEnabled();
});

test('Web academic login, sync, retry and logout work without the desktop bridge', async ({ page }) => {
  let fail = true;
  const calls: string[] = [];
  await page.route('**/api/schedule', route => route.fulfill({ json: { events: [], sync: null } }));
  await page.route('**/api/schedule/login', route => {
    expect(route.request().postDataJSON()).toEqual({ system: 'postgraduate' });
    calls.push('login');
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/schedule/logout', route => {
    calls.push('logout');
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/schedule/sync-session', route => {
    expect(route.request().postDataJSON()).toEqual({ system: 'postgraduate', semester_start: '2026-09-07' });
    calls.push('sync');
    if (fail) return route.fulfill({ status: 401, json: { detail: '请先打开所选教务系统并完成登录。' } });
    return route.fulfill({ json: { events: [importedSlot('web-import', '09:55', '12:30')], sync: { system: 'postgraduate', semester_start: '2026-09-07', updated_at: '2026-11-29T10:00:00', warnings: [] } } });
  });
  await page.goto('/');
  expect(await page.evaluate(() => window.academic)).toBeUndefined();
  await page.getByRole('button', { name: '日程', exact: true }).click();
  await page.getByLabel('跳转日期').fill('2026-11-23');
  await page.getByRole('button', { name: '教务同步', exact: true }).click();
  await page.getByRole('combobox', { name: /^教务系统/ }).selectOption('postgraduate');
  await page.getByLabel('学期第一周的周一').fill('2026-09-07');
  await page.getByRole('button', { name: '登录完成，开始同步' }).click();
  await expect(page.getByRole('alert')).toContainText('完成登录');
  await page.getByRole('button', { name: '打开教务登录' }).click();
  await expect(page.getByRole('dialog').getByRole('status')).toContainText('请在教务窗口完成登录');
  fail = false;
  await page.getByRole('button', { name: '登录完成，开始同步' }).click();
  await expect(page.getByRole('dialog').getByRole('status')).toContainText('同步完成，共 1 项安排');
  await page.getByRole('button', { name: '退出教务登录' }).click();
  await expect(page.getByRole('dialog').getByRole('status')).toContainText('本地日程仍保留');
  await page.getByRole('button', { name: '关闭教务同步' }).click();
  await expect(page.locator('.calendar-event')).toContainText('合成机器学习');
  expect(calls).toEqual(['sync', 'login', 'sync', 'logout']);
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
