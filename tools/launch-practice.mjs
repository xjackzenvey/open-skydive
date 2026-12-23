// Keep test launches in the practice canvas until the caller explicitly
// configures a disposable desktop. Language changes can reload the renderer.
export async function openPractice(page) {
  await page.waitForSelector('body[data-ready=yes]')
  if (await page.locator('#macIntro').isVisible()) await page.locator('#macMore').click()
  if (await page.locator('#macBar').isVisible()) await page.locator('#macMenu').click()
  if (await page.locator('body.standby').count()) await page.locator('#launchBack').click()
  const launch = page.locator('#macPractice:visible, #launchPractice:visible')
  if (await launch.isVisible()) await launch.click()
  await page.locator('#prompt').waitFor({ state: 'visible' })
}
