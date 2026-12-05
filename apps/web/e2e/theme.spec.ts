import { expect, test } from './fixtures';

/**
 * The theme menu: light, dark, or the system's setting — followed live, so an OS that turns dark at sunset takes the
 * open page with it. Before, the system's setting was only read when the page loaded, and never again once the old
 * toggle had been clicked.
 */
test.use({ colorScheme: 'light' });

test('“Match the system” follows the system as it changes, and is one click away after choosing by hand', async ({ page, errors }) => {
  await page.goto('/#/');
  const html = page.locator('html');
  const pick = async (name: string | RegExp) => {
    await page.getByRole('button', { name: 'Theme' }).click();
    await page.getByRole('menu', { name: 'Theme' }).getByRole('menuitemradio', { name, exact: typeof name === 'string' }).click();
  };
  await expect(html).toHaveAttribute('data-theme', 'light');
  await page.getByRole('button', { name: 'Theme' }).click();
  await expect(page.getByRole('menuitemradio', { name: /Match the system/ })).toHaveAttribute('aria-checked', 'true'); // the default
  await page.keyboard.press('Escape');

  // The system turns dark (at sunset, say): the open page follows, and back.
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(html).toHaveAttribute('data-theme', 'light');

  // Chosen by hand, it stays, whatever the system does — also after a reload.
  await pick('Dark');
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await page.reload();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(html).toHaveAttribute('data-theme', 'dark');

  // And back to following the system.
  await pick(/Match the system/);
  await expect(html).toHaveAttribute('data-theme', 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(html).toHaveAttribute('data-theme', 'dark');
  expect(errors).toEqual([]);
});
