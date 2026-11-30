import { expect, test } from '@playwright/test';

test('browse reviews, choose an offering and publish from a narrow viewport', async ({ page }) => {
  const rank = { overall: 5, content: 4, workload: 2, assessment: 3 };
  const review = { id: 11, vote: 0, remark: 4, title: '合成课评', content: '课堂体验', rank, timeCreated: null };
  const course = { id: 4, name: '测试课程', teachers: '甲', year: 2025, semester: 3, review_list: [review] };
  const group = { id: 2, name: course.name, code: 'TEST', review_count: 1, department: '测试院系' };
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/api/health', async route => {
    const response = await route.fetch();
    const health = await response.json();
    await route.fulfill({ json: { ...health, campus: { ...health.campus, tools_enabled: true } } });
  });
  await page.route('**/api/danke/random', route => route.fulfill({ json: { ...review, course, group_id: group.id } }));
  await page.route('**/api/danke/groups?*', route => route.fulfill({ json: { items: [group] } }));
  await page.route('**/api/danke/groups/2', route => route.fulfill({ json: { ...group, course_list: [course] } }));
  await page.route('**/api/danke/reviews/11/vote', route => {
    expect(route.request().method()).toBe('PATCH');
    const direction = route.request().postDataJSON().upvote ? 1 : -1;
    const next = direction === review.vote ? 0 : direction;
    review.remark += next - review.vote;
    review.vote = next;
    return route.fulfill({ json: review });
  });
  const writes: unknown[] = [];
  await page.route('**/api/danke/courses/4/reviews', route => {
    const body = route.request().postDataJSON();
    writes.push(body);
    return route.fulfill({ status: 201, json: { ...body, id: 12 } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '蛋壳课评', exact: true }).click();
  await expect(page.getByText('合成课评')).toBeVisible();
  const up = page.getByRole('button', { name: '赞同', exact: true });
  await up.click();
  await expect(up).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByLabel('课评净票数')).toHaveText('5');
  const surface = page.locator('.app > main.danke-page');
  const sidebar = page.getByRole('complementary', { name: '课程浏览' });
  await expect(sidebar.getByRole('heading', { name: '蛋壳课评' })).toBeVisible();
  await expect(page.locator('.app-rail')).toHaveCSS('width', '52px');
  expect((await surface.boundingBox())!.y).toBeGreaterThan((await sidebar.boundingBox())!.y);
  await page.setViewportSize({ width: 1152, height: 800 });
  await expect(page.locator('.app-rail')).toHaveCSS('width', '64px');
  expect((await surface.boundingBox())!.x).toBeGreaterThan((await sidebar.boundingBox())!.x);
  await expect(sidebar.getByLabel('搜索课程')).toHaveCSS('margin-top', '0px');
  await page.getByLabel('搜索课程').focus();
  await expect(page.getByLabel('搜索课程')).toHaveCSS('outline-style', 'none');

  await page.getByLabel('搜索课程').fill('测试课程');
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  await page.getByRole('button', { name: /测试课程.*TEST/ }).click();
  await expect(surface.getByRole('heading', { name: '测试课程' })).toBeVisible();
  await expect(sidebar.locator('[aria-current=true]')).toContainText('测试课程');
  await expect(up).toHaveAttribute('aria-pressed', 'true');
  await expect(surface.locator('dd')).toHaveText(['特别好评', '较难', '较小', '中等']);
  expect(await surface.locator('dd').evaluateAll(nodes => nodes.map(n => n.dataset.level))).toEqual(['5', '2', '4', '3']);
  await page.screenshot({ path: '../.private/verification/danke-full-window.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  await up.click();
  await expect(up).toHaveAttribute('aria-pressed', 'false');
  const down = page.getByRole('button', { name: '反对', exact: true });
  await down.click();
  await expect(down).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByLabel('课评净票数')).toHaveText('3');
  await up.click();
  await expect(down).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByLabel('课评净票数')).toHaveText('4');
  await page.getByRole('button', { name: '写课评' }).click();
  await page.getByRole('combobox', { name: '开课记录', exact: true }).selectOption('4');
  await page.getByLabel('标题', { exact: true }).fill('新课评');
  await page.getByLabel('正文', { exact: true }).fill('小组练习');
  for (const [label, value] of Object.entries({ 总体评价: '5', 课程风格: '4', 工作量: '2', 考核要求: '3' })) {
    await page.getByRole('combobox', { name: label, exact: true }).selectOption(value);
  }
  await page.getByRole('button', { name: '发布到蛋壳' }).click();
  await expect(page.getByText('课评已发布。')).toBeVisible();
  await expect(page.getByRole('heading', { name: '新课评' })).toBeVisible();
  expect(writes).toEqual([{ title: '新课评', content: '小组练习', rank }]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
});
