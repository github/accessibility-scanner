import type {AuthContextInput, ColorSchemePreference, ReducedMotionPreference, UrlConfig} from './types.js'
import fs from 'node:fs'
import path from 'node:path'
import * as core from '@actions/core'
import {AuthContext} from './AuthContext.js'
import {findForUrl} from './findForUrl.js'
import {
  runScanInChildProcess,
  type ScanRequest,
  type ScanResponse,
} from './processSupervisor.js'

export default async function () {
  core.info("Starting 'find' action")
  // Load action inputs before starting any scan process.
  const urlConfigs = loadUrlConfigs()
  const urls = loadUrls({urlConfigs})
  const reducedMotion = loadReducedMotion()
  const colorScheme = loadColorScheme()
  const ignoreHttpsErrors = loadIgnoreHttpsErrors()
  const timeoutPerUrl = loadTimeoutPerUrl()

  const actualUrls = urlConfigs || urls || []

  const authContextInput: AuthContextInput = JSON.parse(core.getInput('auth_context', {required: false}) || '{}')
  const includeScreenshots = core.getInput('include_screenshots', {required: false}) !== 'false'

  // Scan URLs one at a time so only one scan process and browser process group exists.
  const findings = []
  for (const urlConfig of actualUrls) {
    const {url} = urlConfig
    core.info(`Preparing to scan ${url}`)
    let findingsForUrl
    try {
      findingsForUrl = await runScanInChildProcess(
        {
          urlConfig,
          authContextInput,
          includeScreenshots,
          reducedMotion,
          colorScheme,
          ignoreHttpsErrors,
        },
        timeoutPerUrl,
      )
    } catch (error) {
      throw new Error(`Scan incomplete for ${url}: ${errorMessage(error)}`, {cause: error})
    }
    if (findingsForUrl.length === 0) {
      core.info(`No accessibility gaps were found on ${url}`)
      continue
    }
    findings.push(...findingsForUrl)
    core.info(`Found ${findingsForUrl.length} findings for ${url}`)
  }

  // Publish output only after the complete URL set has succeeded.
  const findingsPath = path.join(process.env.RUNNER_TEMP || '/tmp', `findings-${crypto.randomUUID()}.json`)
  fs.writeFileSync(findingsPath, JSON.stringify(findings))
  core.setOutput('findings_file', findingsPath)

  core.debug(`Output: 'findings_file: ${findingsPath}'`)
  core.info(`Found ${findings.length} findings in total`)
  core.info("Finished 'find' action")
}

if (process.env.ACCESSIBILITY_SCANNER_SCAN_CHILD === '1') {
  process.once('message', request => {
    void processScanRequest(request)
  })
}

async function processScanRequest(request: unknown) {
  try {
    if (!isScanRequest(request)) {
      throw new Error('Scan process received an invalid request')
    }
    const findings = await findForUrl(
      request.urlConfig,
      new AuthContext(request.authContextInput),
      request.includeScreenshots,
      request.reducedMotion,
      request.colorScheme,
      request.ignoreHttpsErrors,
      request.browserEndpoint,
    )
    await sendScanResponse({type: 'result', findings})
  } catch (error) {
    process.exitCode = 1
    await sendScanResponse({type: 'error', error: errorMessage(error)})
  } finally {
    process.disconnect?.()
  }
}

async function sendScanResponse(response: ScanResponse) {
  const send = process.send
  if (!send || !process.connected) {
    throw new Error('Scan process IPC is unavailable')
  }
  await new Promise<void>((resolve, reject) => {
    send.call(process, response, error => {
      if (error) reject(error)
      else resolve()
    })
  })
}

function isScanRequest(request: unknown): request is ScanRequest {
  if (typeof request !== 'object' || request === null) return false
  if (!('urlConfig' in request) || typeof request.urlConfig !== 'object' || request.urlConfig === null) return false
  return (
    'url' in request.urlConfig &&
    typeof request.urlConfig.url === 'string' &&
    'browserEndpoint' in request &&
    typeof request.browserEndpoint === 'string'
  )
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function loadUrlConfigs() {
  const urlConfigInput = core.getInput('url_configs', {required: false})
  if (!urlConfigInput) return

  try {
    const parsed = JSON.parse(urlConfigInput)

    if (!Array.isArray(parsed)) {
      throw new Error("Input 'url_configs' must be a JSON array.")
    }

    for (const item of parsed) {
      if (typeof item !== 'object' || item === null || typeof item.url !== 'string') {
        throw new Error("Each entry in 'url_configs' must be an object with a 'url' string field.")
      }
      if (
        item.waitForSelectors !== undefined &&
        (!Array.isArray(item.waitForSelectors) ||
          item.waitForSelectors.some((selector: unknown) => typeof selector !== 'string'))
      ) {
        throw new Error("Each 'waitForSelectors' field in 'url_configs' must be an array of CSS selector strings.")
      }
    }

    return parsed as UrlConfig[]
  } catch (e) {
    throw new Error(`Invalid 'url_configs' input: ${(e as Error).message}`)
  }
}

function loadUrls({urlConfigs}: {urlConfigs?: UrlConfig[]} = {}) {
  // - no need to process this input if url_configs is provided
  if (urlConfigs) return

  const urls: string[] = core.getMultilineInput('urls', {required: false})
  core.debug(`Input: 'urls: ${JSON.stringify(urls)}'`)

  if (urls.length === 0) {
    throw new Error("Either 'urls' or 'url_configs' input must be provided.")
  }

  return urls.map(url => ({url})) as UrlConfig[]
}

function loadReducedMotion() {
  const reducedMotionInput = core.getInput('reduced_motion', {required: false})
  if (!reducedMotionInput) return

  if (!['reduce', 'no-preference', null].includes(reducedMotionInput)) {
    throw new Error(
      "Input 'reduced_motion' must be one of: 'reduce', 'no-preference', or null per Playwright documentation.",
    )
  }
  return reducedMotionInput as ReducedMotionPreference
}

function loadColorScheme() {
  const colorSchemeInput = core.getInput('color_scheme', {required: false})
  if (!colorSchemeInput) return

  if (!['light', 'dark', 'no-preference', null].includes(colorSchemeInput)) {
    throw new Error(
      "Input 'color_scheme' must be one of: 'light', 'dark', 'no-preference', or null per Playwright documentation.",
    )
  }

  return colorSchemeInput as ColorSchemePreference
}

function loadIgnoreHttpsErrors() {
  return core.getInput('ignore_https_errors', {required: false}).toLowerCase() === 'true'
}

function loadTimeoutPerUrl() {
  const input = core.getInput('timeout_per_url', {required: false}) || '300'
  const seconds = Number(input)
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 2_147_483) {
    throw new Error("Input 'timeout_per_url' must be a positive whole number less than 2,147,484.")
  }
  return seconds
}
