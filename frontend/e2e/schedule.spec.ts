import { test, expect, type Page } from '@playwright/test';
import { mergeCourseSlots, positionEvents } from '../src/schedule-data';
import type { ScheduleEvent } from '../src/schedule-data';

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-11-29T12:00:00+08:00'));
});

async function openAcademicSettings(page: Page) {
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '设置' }).click();
  await page.getByRole('button', { name: '账号', exact: true }).click();
  await page.getByRole('button', { name: '复旦统一身份认证', exact: true }).click();
}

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
  await expect(page.locator('.sidebar').getByRole('heading', { name: 'Ask Danta', exact: true })).toBeVisible();
  await expect(page.locator('.topbar')).not.toContainText('Ask Danta');
  await expect(nav.getByRole('tooltip', { includeHidden: true, name: 'Home' })).toBeHidden();
  await nav.getByRole('button', { name: 'Home', exact: true }).hover();
  await expect(nav.getByRole('tooltip', { name: 'Home' })).toBeVisible();
  await page.screenshot({ path: '../.private/verification/home-icon-navigation.png' });
  await nav.getByRole('button', { name: '日程', exact: true }).click();
  await expect(nav.getByRole('button', { name: '日程', exact: true }).locator('svg')).toHaveCSS('color', 'rgb(0, 82, 155)');
  await expect(page.getByRole('button', { name: '本周', exact: true })).toHaveCount(0);
  await expect(page.getByLabel('跳转日期')).toHaveCount(0);
  await expect(page.locator('.week-header')).not.toContainText('时间');
  await expect(page.locator('.week-header strong').first()).toHaveText('11/23');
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
  await page.getByRole('button', { name: '下一周', exact: true }).click();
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
  await page.getByRole('button', { name: '下一周', exact: true }).click();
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
  await openAcademicSettings(page);
  await expect(page.getByRole('button', { name: '连接并同步' })).toBeEnabled();
});

for (const platform of ['Web', 'desktop']) test(`${platform} academic connection resumes on return and later updates without login`, async ({ page }) => {
  let fail = true;
  let connected = false;
  const calls: string[] = [];
  const snapshot = { events: [importedSlot('web-import', '09:55', '12:30')], sync: { system: 'postgraduate', semester_start: '2026-09-07', updated_at: '2026-11-29T10:00:00', warnings: [], remembered: true } };
  if (platform === 'desktop') await page.addInitScript(() => {
    window.academic = {
      login: async system => (await fetch('/api/schedule/login', { method: 'POST', body: JSON.stringify({ system }) })).json(),
      logout: async () => (await fetch('/api/schedule/logout', { method: 'POST' })).json(),
      sync: async options => {
        const response = await fetch('/api/schedule/sync-session', { method: 'POST', body: JSON.stringify(options) });
        const data = await response.json();
        return response.ok ? { data } : { error: data.detail, status: response.status };
      },
    };
  });
  await page.route('**/api/schedule', route => route.fulfill({ json: connected ? snapshot : { events: [], sync: null } }));
  await page.route('**/api/schedule/sync-saved', route => {
    calls.push('saved');
    return route.fulfill(connected ? { json: snapshot } : { status: 401, json: { detail: '请登录' } });
  });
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
    expect(route.request().postDataJSON()).toEqual({ system: 'postgraduate', semester_start: '2026-09-07', remember_login: true });
    if (!calls.includes('login')) return route.fulfill({ status: 401, json: { detail: '请登录' } });
    calls.push('sync');
    if (fail) return route.fulfill({ status: 401, json: { detail: '请先打开所选教务系统并完成登录。' } });
    connected = true;
    return route.fulfill({ json: snapshot });
  });
  await page.goto('/');
  if (platform === 'Web') expect(await page.evaluate(() => window.academic)).toBeUndefined();
  await page.getByRole('button', { name: '日程', exact: true }).click();
  await openAcademicSettings(page);
  await page.getByRole('combobox', { name: /^教务系统/ }).selectOption('postgraduate');
  await page.getByLabel('学期第一周的周一').fill('2026-09-07');
  await page.getByRole('button', { name: '连接并同步' }).click();
  await expect(page.getByRole('dialog').getByRole('status')).toContainText('请在教务窗口完成登录');
  await page.getByRole('button', { name: '完成登录，继续同步' }).click();
  await expect(page.getByRole('alert')).toContainText('完成登录');
  fail = false;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.getByRole('button', { name: '关闭设置' }).click();
  await expect(page.locator('.calendar-event')).toContainText('合成机器学习');
  await page.getByRole('button', { name: '更新课表' }).click();
  await expect(page.getByRole('button', { name: '更新课表' })).toBeEnabled();
  await page.reload();
  await page.getByRole('button', { name: '日程', exact: true }).click();
  await page.getByRole('button', { name: '更新课表' }).click();
  await expect(page.getByRole('button', { name: '更新课表' })).toBeEnabled();
  await openAcademicSettings(page);
  await expect(page.getByLabel('学期第一周的周一')).toHaveValue('2026-09-07');
  await page.getByRole('button', { name: '退出教务登录' }).click();
  await expect(page.getByRole('dialog').getByRole('status')).toContainText('本地日程仍保留');
  await page.getByRole('button', { name: '关闭教务同步' }).click();
  expect(calls).toEqual(['saved', 'login', 'sync', 'sync', 'saved', 'saved', 'logout']);
});

test('compact header, teaching weeks and unified calendar', async ({ page }) => {
  const data = { events: [importedSlot('course', '09:55', '12:30'),
    importedSlot('future-exam', '09:00', '11:00', { title: '下月考试', kind: 'exam', start: '2026-12-15T09:00:00', end: '2026-12-15T11:00:00' }),
    importedSlot('past-exam', '09:00', '11:00', { title: '已结束考试', kind: 'exam' })],
    sync: { system: 'postgraduate', semester_start: '2026-09-07', updated_at: '2026-11-29T10:00:00', warnings: [] } };
  await page.route('**/api/schedule', route => route.fulfill({ json: data }));
  await page.goto('/');
  await page.getByRole('button', { name: '日程', exact: true }).click();
  await expect(page.getByLabel('当前教学周')).toHaveText('第 12 周');
  await expect(page.getByRole('combobox', { name: '教学周' })).toHaveCount(0);
  await page.getByRole('button', { name: '上一周', exact: true }).click();
  await expect(page.locator('.week-header strong').first()).toHaveText('11/16');
  await page.getByRole('button', { name: '下一周', exact: true }).click();
  await expect(page.getByLabel('当前教学周')).toHaveText('第 12 周');
  const day = page.locator('.week-day').first();
  await day.focus();
  await expect(day).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('开始时间')).toHaveValue('2026-11-23T08:00');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(page.getByRole('group', { name: '日程类型筛选' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '周视图' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '列表视图' })).toHaveCount(0);
  await expect(page.locator('.calendar-event')).toHaveCount(2);
  await expect(page.locator('.calendar-event.course')).toContainText('合成机器学习');
  await expect(page.locator('.calendar-event.exam')).toContainText('已结束考试');
  for (let i = 0; i < 3; i++) await page.getByRole('button', { name: '下一周', exact: true }).click();
  await expect(page.locator('.calendar-event')).toHaveCount(1);
  await expect(page.locator('.calendar-event')).toContainText('下月考试');
  for (let i = 0; i < 3; i++) await page.getByRole('button', { name: '上一周', exact: true }).click();
  expect(await page.locator('.schedule-heading').evaluate(node => node.getBoundingClientRect().height)).toBeLessThanOrEqual(80);
  await page.screenshot({ path: '../.private/verification/schedule-week-flow.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('.schedule-list-event')).toHaveCount(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  await page.screenshot({ path: '../.private/verification/schedule-week-mobile-flow.png' });
});

test('courses and exams share one week with desktop sync feedback', async ({ page, request }) => {
  const existing = await (await request.get('/api/schedule')).json();
  for (const event of existing.events) if (event.source === 'manual') await request.delete('/api/schedule/events/' + event.id);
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
      sync: async () => ({ error: '合成同步失败，原有日程已保留。', status: 502 }),
    } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '日程', exact: true }).click();
  await page.getByRole('button', { name: '下一周', exact: true }).click();
  await expect(page.locator('.calendar-event')).toHaveCount(6);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: '../.private/verification/schedule-desktop.png' });
  await expect(page.locator('.calendar-event')).toHaveCount(6);
  await openAcademicSettings(page);
  await page.getByRole('button', { name: '连接并同步' }).click();
  await expect(page.getByRole('alert')).toContainText('原有日程已保留');
  await page.getByRole('button', { name: '关闭教务同步' }).click();
  await page.getByRole('button', { name: '关闭设置' }).click();
  await expect(page.locator('.calendar-event')).toHaveCount(6);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: '../.private/verification/schedule-mobile.png' });
  const data = await (await request.get('/api/schedule')).json();
  for (const event of data.events) await request.delete('/api/schedule/events/' + event.id);
});

for (const platform of ['Web', 'desktop']) test(`${platform} uses Fudan ID credentials from account settings`, async ({ page }) => {
  if (platform === 'desktop') await page.addInitScript(() => {
    window.desktop = { platform: 'win32' };
  });
  await page.route('**/api/schedule', route => route.fulfill({ json: { events: [], sync: null } }));
  let attempts = 0;
  await page.route('**/api/schedule/identity-login', route => {
    expect(route.request().postDataJSON()).toMatchObject({ username: 'synthetic', password: 'synthetic-password', system: 'undergraduate' });
    attempts++;
    return attempts === 1 ? route.fulfill({ status: 403, json: { detail: '学号或密码错误。' } })
      : route.fulfill({ json: { events: [], sync: null } });
  });
  await page.goto('/');
  await openAcademicSettings(page);
  await page.getByLabel('复旦学号').fill('synthetic');
  await page.getByLabel('统一身份认证密码').fill('synthetic-password');
  await page.getByRole('button', { name: '连接并同步' }).click();
  await expect(page.getByRole('alert')).toContainText('学号或密码错误');
  await expect(page.getByLabel('统一身份认证密码')).toHaveValue('');
  await page.getByLabel('统一身份认证密码').fill('synthetic-password');
  await page.getByRole('button', { name: '连接并同步' }).click();
  await expect(page.getByRole('button', { name: '关闭设置' })).toBeVisible();
  expect(attempts).toBe(2);
});
