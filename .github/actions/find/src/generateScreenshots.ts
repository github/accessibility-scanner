import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import type {Page} from 'playwright'
import * as core from '@actions/core'

// Use GITHUB_WORKSPACE to ensure screenshots are saved in the workflow workspace root
// where the artifact upload step can find them
const SCREENSHOT_DIR = path.join(process.env.GITHUB_WORKSPACE || process.cwd(), '.screenshots')

export const generateScreenshots = async function (page: Page) {
  // Ensure screenshot directory exists
  if (!fs.existsSync(SCREENSHOT_DIR)) {
    fs.mkdirSync(SCREENSHOT_DIR, {recursive: true})
    core.info(`Created screenshot directory: ${SCREENSHOT_DIR}`)
  } else {
    core.info(`Using existing screenshot directory ${SCREENSHOT_DIR}`)
  }

  const screenshotBuffer = await page.screenshot({
    fullPage: true,
    type: 'png',
  })

  const screenshotId = crypto.randomUUID()
  const filename = `${screenshotId}.png`
  const filepath = path.join(SCREENSHOT_DIR, filename)

  fs.writeFileSync(filepath, screenshotBuffer)
  core.info(`Screenshot saved: ${filename}`)

  return screenshotId
}
