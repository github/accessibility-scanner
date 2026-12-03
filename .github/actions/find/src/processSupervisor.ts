import {fork} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import playwright from 'playwright'
import type {AuthContextInput, ColorSchemePreference, Finding, ReducedMotionPreference, UrlConfig} from './types.d.js'

/** Maximum time allowed to terminate owned processes and verify their process groups are gone. */
const CLEANUP_TIMEOUT_MS = 5000
/** Delay between process-group existence checks during bounded cleanup verification. */
const PROCESS_GROUP_CHECK_INTERVAL_MS = 25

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
 * Runs one URL scan in a child process and returns only a fully completed result.
 * @param timeout Maximum scan time in seconds.
 */
export async function runScanInChildProcess(options: ScanOptions, timeout: number): Promise<Finding[]> {
  const deadline = Date.now() + timeout * 1000
  const server = await playwright.chromium.launchServer({
    headless: true,
    executablePath: process.env.CI ? '/usr/bin/google-chrome' : undefined,
    timeout: Math.max(1, deadline - Date.now()),
  })
  const browserPid = server.process().pid
  if (browserPid === undefined) throw new Error('URL browser process did not start')
  if (Date.now() >= deadline) {
    await terminateProcessGroups([browserPid], [server.kill()])
    throw new Error('URL deadline exceeded during browser startup')
  }

  let scanProcess
  try {
    scanProcess = fork(fileURLToPath(new URL('./index.js', import.meta.url)), [], {
      detached: true,
      execArgv: [],
      env: {...process.env, ACCESSIBILITY_SCANNER_SCAN_CHILD: '1'},
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    })
  } catch (error) {
    await terminateProcessGroups([browserPid], [server.kill()])
    throw error
  }

  let result: Finding[] | undefined
  let exitCode: number | null | undefined
  let exitSignal: NodeJS.Signals | null | undefined
  const closed = new Promise<void>(resolve => {
    scanProcess.once('close', (code, signal) => {
      exitCode = code
      exitSignal = signal
      resolve()
    })
  })
  if (scanProcess.pid === undefined) {
    return abortScan([browserPid], closed, new Error('Scan process did not start'), server.kill())
  }

  let fail: (error: Error) => void = () => {}
  const failure = new Promise<Error>(resolve => (fail = resolve))
  const timer = setTimeout(() => fail(new Error('URL deadline exceeded')), Math.max(0, deadline - Date.now()))
  scanProcess.on('error', fail)
  scanProcess.on('message', message => {
    if (typeof message !== 'object' || message === null || !('type' in message)) {
      fail(new Error('Scan process sent an invalid IPC message'))
      return
    }

    if (
      message.type === 'result' &&
      'findings' in message &&
      Array.isArray(message.findings)
    ) {
      result = message.findings
    } else if (
      message.type === 'error' &&
      'error' in message &&
      typeof message.error === 'string'
    ) {
      fail(new Error(message.error))
    } else {
      fail(new Error('Scan process sent an invalid IPC message'))
    }
  })
  scanProcess.send({...options, browserEndpoint: server.wsEndpoint()}, error => {
    if (error) fail(error)
  })

  const error = await Promise.race([closed.then(() => undefined), failure])
  clearTimeout(timer)
  const browserCleanup = server.kill()
  const pids = [scanProcess.pid, browserPid]

  if (error) return abortScan(pids, closed, error, browserCleanup)
  if (exitCode !== 0 || exitSignal !== null || result === undefined) {
    return abortScan(
      pids,
      closed,
      new Error(`Scan process exited abnormally (code ${exitCode}, signal ${exitSignal})`),
      browserCleanup,
    )
  }
  if (processGroupExists(scanProcess.pid)) {
    return abortScan(pids, closed, new Error('Scan process left descendant processes alive'), browserCleanup)
  }

  await terminateProcessGroups([browserPid], [browserCleanup])
  return result
}

/** Force-terminates owned process groups and preserves the original failure after cleanup is verified. */
export async function abortScan(
  processGroupPids: number[],
  childClosed: Promise<void>,
  originalError: Error,
  processCleanup: Promise<void> = Promise.resolve(),
): Promise<never> {
  try {
    await terminateProcessGroups(processGroupPids, [childClosed, processCleanup])
  } catch (cleanupError) {
    const message = cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
    throw new Error(`${originalError.message}; cleanup could not be verified: ${message}`, {cause: cleanupError})
  }
  throw originalError
}

async function terminateProcessGroups(processGroupPids: number[], closers: Promise<unknown>[]) {
  const deadline = Date.now() + CLEANUP_TIMEOUT_MS
  const pids = [...new Set(processGroupPids)]
  for (const pid of pids) {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch (error) {
      if (!hasErrorCode(error, 'ESRCH')) throw error
    }
  }

  let timer: NodeJS.Timeout | undefined
  const closed = await Promise.race([
    Promise.all(closers).then(() => true),
    new Promise<false>(resolve => {
      timer = setTimeout(() => resolve(false), CLEANUP_TIMEOUT_MS)
    }),
  ])
  if (timer) clearTimeout(timer)
  if (!closed) throw new Error(`Scan process did not exit within ${CLEANUP_TIMEOUT_MS}ms`)

  for (const pid of pids) {
    while (processGroupExists(pid)) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error(`URL process group ${pid} is still alive after SIGKILL`)
      await new Promise(resolve => setTimeout(resolve, Math.min(PROCESS_GROUP_CHECK_INTERVAL_MS, remaining)))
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
