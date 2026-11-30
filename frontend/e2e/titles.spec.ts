import { expect, test } from '@playwright/test';

test('top-level titles share typography and panel-relative alignment', async ({ page }) => {
  await page.setViewportSize({ width: 1152, height: 800 });
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: '主导航' });
  const title = page.locator('.shell-title:visible');
  let family = '';
  async function check(narrow: boolean) {
    await expect(title).toBeVisible();
    const metrics = await title.evaluate(node => {
      const style = getComputedStyle(node);
      const box = node.getBoundingClientRect();
      const panel = node.closest('main, aside')!.getBoundingClientRect();
      return { family: style.fontFamily, size: style.fontSize, weight: style.fontWeight,
        line: style.lineHeight, spacing: style.letterSpacing,
        x: box.x + parseFloat(style.paddingInlineStart) - panel.x, y: box.y - panel.y };
    });
    family ||= metrics.family;
    expect(metrics).toEqual({ family, size: '20px', weight: '600', line: '28px',
      spacing: '-0.5px', x: narrow ? 12 : 24, y: narrow ? 16 : 22 });
  }
  await check(false);
  for (const name of ['日程', '蛋壳课评']) {
    await nav.getByRole('button', { name, exact: true }).click();
    await check(false);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await check(true);
  await nav.getByRole('button', { name: '日程', exact: true }).click();
  await check(true);
});
