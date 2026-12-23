import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { start } from './demo.mjs'

const server = start(0)
await new Promise((resolve) => server.once('listening', resolve))
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH })
try {
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.addInitScript(() => {
    window.reviewed = []
    window.sky = {
      listen(callback) { window.receive = callback },
      async call(op, data) {
        if (op === 'boot') return {
          platform: 'win32',
          settings: { desktop: true, mode: 'vision' },
          connection: { source: 'default', canPersist: true },
        }
        if (op === 'review') window.reviewed.push(data)
      },
    }
  })
  await page.goto('http://127.0.0.1:' + server.address().port + '/ui/index.html')
  await page.waitForFunction(() => typeof window.receive === 'function')
  await page.evaluate(() => window.receive('state', {
    phase: 'review', id: 101, text: '输入项目计划', verifyInputAvailable: true,
  }))
  assert.equal(await page.locator('#verifyInputOption').isVisible(), true)
  assert.equal(await page.locator('#verifyInput').isChecked(), false)
  await page.locator('#verifyInput').check()
  await page.locator('#allow').click()
  assert.deepEqual(await page.evaluate(() => window.reviewed.at(-1)), {
    id: 101, accept: true, verifyInput: true,
  })
  await page.evaluate(() => window.receive('state', {
    phase: 'review', id: 102, text: '再次输入', verifyInputAvailable: true,
  }))
  assert.equal(await page.locator('#verifyInput').isChecked(), false)
  await page.locator('#allow').click()
  assert.deepEqual(await page.evaluate(() => window.reviewed.at(-1)), {
    id: 102, accept: true, verifyInput: false,
  })
  await page.evaluate(() => window.receive('state', {
    phase: 'review', id: 103, text: '再次输入', verifyInputAvailable: true,
  }))
  await page.locator('#verifyInput').check()
  await page.locator('#prompt').press('Enter')
  assert.deepEqual(await page.evaluate(() => window.reviewed.at(-1)), {
    id: 103, accept: true, verifyInput: true,
  })
  assert.deepEqual(errors, [])
  console.log('Recovery approval UI passed')
  await page.close()
} finally {
  await browser.close()
  server.close()
}
