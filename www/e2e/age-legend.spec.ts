import { expect, test } from '@playwright/test'

/** `/stations?c=1`: scrubbing the birth-date bar picks out stations (≈ by
 *  default, ⇧ = on or after); a click pins the value in the URL. */
test('scrubbing the age legend picks stations; a click pins the month', async ({ page }) => {
  await page.goto('/stations?c=1&m=2506')
  const legend = page.getByTestId('age-legend')
  const caption = page.getByTestId('age-legend-caption')
  await expect(caption).toHaveText('Station birth date', { timeout: 30000 })
  const box = (await legend.locator('> div').first().boundingBox())!
  const y = box.y + box.height / 2
  await page.mouse.move(box.x + 0.15 * box.width, y)
  await expect(caption).toHaveText('≈ Mar 2015: 134 stations')
  await page.keyboard.down('Shift')
  await expect(caption).toHaveText('Mar 2015 or later: 1,955 stations')
  await page.keyboard.up('Shift')
  await page.mouse.click(box.x + 0.6 * box.width, y)
  await page.mouse.move(box.x + box.width / 2, box.y + box.height + 45)
  await expect(caption).toHaveText('≈ Aug 2020: 443 stations')
  expect(new URL(page.url()).searchParams.get('cbv')).toBe('2008')
  await page.getByRole('button', { name: 'Clear the picked date' }).click()
  await expect(caption).toHaveText('Station birth date')
  expect(new URL(page.url()).searchParams.get('cbv')).toBeNull()
})
