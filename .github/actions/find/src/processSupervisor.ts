import {fork} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import playwright from 'playwright'
import type {AuthContextInput, ColorSchemePreference, Finding, ReducedMotionPreference, UrlConfig} from './types.d.js'

/** Maximum time allowed to stop owned processes and verify their process groups are gone. */
const PROCESS_CLEANUP_TIMEOUT_MS = 5000
/** Delay between process-group existence polls during bounded cleanup verification. */
const PROCESS_GROUP_POLL_INTERVAL_MS = 25

export type ScanOptions = {
  urlConfig: UrlConfig
  authContextInput: AuthContextInput
  includeScreenshots: boolean
  reducedMotion?: ReducedMotionPreference
  colorScheme?: ColorSchemePreference
  ignoreHttpsErrors: boolean
}

export type ScanRequest = ScanOptions & {browserEndpoint: string}

export type ScanResponse = {type: 'result'; findings: Finding[]} | {type: 'error'; error: string}

/**
 * Runs one URL scan in an isolated process and returns its findings after that process exits successfully.
 * @param timeout Maximum scan time in seconds.
 */
export async function runScanInChildProcess(options: ScanOptions, timeout: number): Promise<Finding[]> {
  const scanCutoffMs = Date.now() + timeout * 1000

  // The supervisor owns the browser server so one cutoff covers browser startup and scanning.
  const browserServer = await playwright.chromium.launchServer({
    headless: true,
    executablePath: process.env.CI ? '/usr/bin/google-chrome' : undefined,
    timeout: Math.max(1, scanCutoffMs - Date.now()),
  })
  const browserPid = browserServer.process().pid
  if (browserPid === undefined) throw new Error('URL browser process did not start')

  if (Date.now() >= scanCutoffMs) {
    await terminateProcessGroups([browserPid], [browserServer.kill()])
    throw new Error('Scan timed out during browser startup')
  }

  // A detached scan process lets cleanup terminate the process and any descendants as one group.
  let scanProcess
  try {
    scanProcess = fork(fileURLToPath(new URL('./index.js', import.meta.url)), [], {
      detached: true,
      execArgv: [],
      env: {...process.env, ACCESSIBILITY_SCANNER_SCAN_PROCESS: '1'},
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    })
  } catch (error) {
    await terminateProcessGroups([browserPid], [browserServer.kill()])
    throw error
  }

  let findings: Finding[] | undefined
  let exitCode: number | null | undefined
  let exitSignal: NodeJS.Signals | null | undefined

  const scanProcessClosed = new Promise<void>(resolve => {
    scanProcess.once('close', (code, signal) => {
      exitCode = code
      exitSignal = signal
      resolve()
    })
  })

  // Resolve scan failure from any timeout, process error, or invalid/error IPC message.
  let reportScanFailure: (error: Error) => void = () => {}
  const scanFailure = new Promise<Error>(resolve => (reportScanFailure = resolve))
  scanProcess.on('error', reportScanFailure)

  if (scanProcess.pid === undefined) {
    return abortScan([browserPid], scanProcessClosed, new Error('Scan process did not start'), browserServer.kill())
  }

  const scanTimeoutTimer = setTimeout(
    () => reportScanFailure(new Error('Scan timed out')),
    Math.max(0, scanCutoffMs - Date.now()),
  )
  scanProcess.on('message', message => {
    if (typeof message !== 'object' || message === null || !('type' in message)) {
      reportScanFailure(new Error('Scan process sent an invalid IPC message'))
      return
    }

    if (message.type === 'result' && 'findings' in message && Array.isArray(message.findings)) {
      findings = message.findings
    } else if (message.type === 'error' && 'error' in message && typeof message.error === 'string') {
      reportScanFailure(new Error(message.error))
    } else {
      reportScanFailure(new Error('Scan process sent an invalid IPC message'))
    }
  })

  scanProcess.send({...options, browserEndpoint: browserServer.wsEndpoint()}, error => {
    if (error) reportScanFailure(error)
  })

  // A clean close is accepted only after the exit state and complete findings response are checked.
  const scanError = await Promise.race([scanProcessClosed.then(() => undefined), scanFailure])
  clearTimeout(scanTimeoutTimer)

  const browserClosed = browserServer.kill()
  const processGroupPids = [scanProcess.pid, browserPid]

  if (scanError) return abortScan(processGroupPids, scanProcessClosed, scanError, browserClosed)
  if (exitCode !== 0 || exitSignal !== null || findings === undefined) {
    return abortScan(
      processGroupPids,
      scanProcessClosed,
      new Error(`Scan process exited abnormally (code ${exitCode}, signal ${exitSignal})`),
      browserClosed,
    )
  }
  if (processGroupExists(scanProcess.pid)) {
    return abortScan(
      processGroupPids,
      scanProcessClosed,
      new Error('Scan process left descendant processes alive'),
      browserClosed,
    )
  }

  // The scan process must not leave descendants alive before the browser is stopped normally.
  await terminateProcessGroups([browserPid], [browserClosed])
  return findings
}

/** Force-terminates owned process groups and preserves the original failure after cleanup is verified. */
export async function abortScan(
  processGroupPids: number[],
  scanProcessClosed: Promise<void>,
  originalError: Error,
  browserClosed: Promise<void> = Promise.resolve(),
): Promise<never> {
  try {
    await terminateProcessGroups(processGroupPids, [scanProcessClosed, browserClosed])
  } catch (cleanupError) {
    const message = cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
    throw new Error(`${originalError.message}; cleanup could not be verified: ${message}`, {cause: cleanupError})
  }
  throw originalError
}

async function terminateProcessGroups(processGroupPids: number[], shutdownPromises: Promise<unknown>[]) {
  // Give shutdown and process-group disappearance checks one shared cleanup budget.
  const cleanupCutoffMs = Date.now() + PROCESS_CLEANUP_TIMEOUT_MS
  const uniqueProcessGroupPids = [...new Set(processGroupPids)]

  for (const pid of uniqueProcessGroupPids) {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch (error) {
      if (!hasErrorCode(error, 'ESRCH')) throw error
    }
  }

  // Wait for expected process shutdowns, but retain the cutoff for final OS-level verification.
  let shutdownTimer: NodeJS.Timeout | undefined
  const shutdownFinished = await Promise.race([
    Promise.all(shutdownPromises).then(() => true),
    new Promise<false>(resolve => {
      shutdownTimer = setTimeout(() => resolve(false), PROCESS_CLEANUP_TIMEOUT_MS)
    }),
  ])
  if (shutdownTimer) clearTimeout(shutdownTimer)

  if (!shutdownFinished) throw new Error(`Scan process did not exit within ${PROCESS_CLEANUP_TIMEOUT_MS}ms`)

  for (const pid of uniqueProcessGroupPids) {
    while (processGroupExists(pid)) {
      const remainingMs = cleanupCutoffMs - Date.now()
      if (remainingMs <= 0) throw new Error(`Process group ${pid} is still alive after SIGKILL`)
      await new Promise(resolve => setTimeout(resolve, Math.min(PROCESS_GROUP_POLL_INTERVAL_MS, remainingMs)))
    }
  }
}

function processGroupExists(pid: number) {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    if (hasErrorCode(error, 'ESRCH')) return false
    throw error
  }
}

function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}
