import { addDevModeTv, addRootedTv, expect, test } from './fixtures';

/** Splendid repo (2.2.0) against the rig's fake GitHub releases. */

test('lists Splendid’s releases and installs one straight onto the TV', async ({ paired: page, errors }) => {
  await addDevModeTv(page, 'Splendid Dev');
  await page.goto('/#/apps/splendid');
  const table = page.locator('.litefin-table');
  // Newest first; the draft, the player's and the server's releases are left out.
  await expect(table.locator('.litefin-version')).toHaveText(['v0.1.1', 'v0.1.0'], { timeout: 30_000 });
  await expect(table.locator('tbody tr').first()).toContainText('Pre-release');
  await expect(page.getByText(/Splendid (isn’t installed|v[\d.]+ is installed|dev build #\d+ .* is installed) on Splendid Dev/)).toBeVisible({ timeout: 30_000 });

  await page.getByRole('button', { name: 'Install Splendid 0.1.0' }).click();
  // The rig's TV is shared and kept between retries: Splendid may already be there.
  const replace = page.getByRole('dialog', { name: /Replace Splendid/ });
  await expect(page.getByRole('dialog')).toBeVisible();
  if (await replace.count()) await replace.getByRole('button', { name: 'Install' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(/Splendid.* v0\.1\.0 is installed/)).toBeVisible({ timeout: 30_000 });
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByText('Splendid v0.1.0 is installed on Splendid Dev')).toBeVisible();
  await expect(page.getByText('v0.1.1 available')).toBeVisible();
  await expect(table.locator('tbody tr').nth(1)).toContainText('Installed');
  await expect(table.locator('tbody tr').nth(0)).not.toContainText('Installed');

  // Installing another build asks first, and says what happens when Splendid is the TV's Home.
  await page.getByRole('button', { name: 'Install Splendid 0.1.1' }).click();
  const ask = page.getByRole('dialog', { name: /Replace Splendid/ });
  await expect(ask).toContainText('its settings stay');
  await expect(ask).toContainText('safety net');
  await ask.getByRole('button', { name: 'Cancel' }).click();
  expect(errors).toEqual([]);
});

test('lists the dev builds by number and commit, and knows which one is on the TV', async ({ paired: page, errors }) => {
  await addRootedTv(page, 'Splendid Root');
  await page.goto('/#/apps/splendid');
  await expect(page.locator('.litefin-table tbody tr')).toHaveCount(2, { timeout: 30_000 });
  await page.getByRole('button', { name: 'Dev builds', exact: true }).click();
  const table = page.locator('.litefin-table');
  // The newest one is still building (no package yet), so the list starts at #47; both carry the same version.
  await expect(table.locator('.litefin-version')).toHaveText(['#47', '#46'], { timeout: 30_000 });
  await expect(page.getByText('Dev builds are untested')).toBeVisible();
  // The commit message is shown as text, never as HTML.
  await expect(table.locator('.litefin-commit-message').first()).toHaveText('feat(smart-home): heating <b>panels</b>');
  await expect(table.getByRole('link', { name: '0ac5e76' })).toHaveAttribute('href', 'https://github.com/Scoty/Splendid/commit/0ac5e76');

  await page.getByRole('button', { name: 'Install Splendid dev build 46' }).click();
  const ask = page.getByRole('dialog', { name: /Splendid dev build #46/ });
  await expect(ask).toContainText('Dev builds aren’t tested releases');
  await ask.getByRole('button', { name: 'Install' }).click();
  const done = page.getByRole('dialog');
  await expect(done.getByText(/Splendid.* v0\.2\.0 is installed/)).toBeVisible({ timeout: 30_000 });
  await done.getByRole('button', { name: 'Done' }).click();
  // Splendid's build.json names the build.
  await expect(page.getByText('Splendid dev build #46 (v0.2.0) is installed on Splendid Root')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('Dev build #47 available')).toBeVisible();
  await expect(table.locator('tbody tr').nth(1)).toContainText('Installed');
  await expect(table.locator('tbody tr').nth(0)).not.toContainText('Installed');
  // No release is marked installed.
  await page.getByRole('button', { name: 'Releases', exact: true }).click();
  await expect(table.getByText('Installed', { exact: true })).toHaveCount(0);
  expect(errors).toEqual([]);
});
