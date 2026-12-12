import {EventEmitter} from 'node:events'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {runScanInChildProcess} from '../src/processSupervisor.js'

const mocks = vi.hoisted(() => ({fork: vi.fn(), launchServer: vi.fn(), killBrowser: vi.fn()}))
vi.mock('node:child_process', () => ({fork: mocks.fork}))
vi.mock('playwright', () => ({default: {chromium: {launchServer: mocks.launchServer}}}))

const options = {
  urlConfig: {url: 'https://example.com'},
  authContextInput: {},
  includeScreenshots: false,
  ignoreHttpsErrors: false,
}
const browserPid = 5678
const missingProcess = () => Object.assign(new Error('no such process'), {code: 'ESRCH'})

function createScanProcess() {
  const scanProcess = Object.assign(new EventEmitter(), {
    pid: 4321,
    send: vi.fn((_message: unknown, callback: () => void) => callback()),
  })
  mocks.fork.mockReturnValue(scanProcess)
  return scanProcess
}

describe('runScanInChildProcess', () => {
  let kill: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    mocks.killBrowser.mockResolvedValue(undefined)
    mocks.launchServer.mockResolvedValue({
      wsEndpoint: () => 'ws://browser.test',
      process: () => ({pid: browserPid}),
      kill: mocks.killBrowser,
    })
    kill = vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (signal === 0) throw missingProcess()
      return true
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('returns only complete results and stops the browser group', async () => {
    const scanProcess = createScanProcess()
    const running = runScanInChildProcess(options, 1)
    await Promise.resolve()
    scanProcess.emit('message', {type: 'result', findings: [{problemShort: 'issue'}]})
    scanProcess.emit('close', 0, null)

    await expect(running).resolves.toEqual([{problemShort: 'issue'}])
    expect(kill).toHaveBeenCalledWith(-browserPid, 'SIGKILL')
  })

  it('cleans up the browser when the scan fails to spawn asynchronously', async () => {
    const scanProcess = new EventEmitter()
    mocks.fork.mockReturnValue(scanProcess)
    const running = runScanInChildProcess(options, 1)
    await Promise.resolve()
    expect(mocks.killBrowser).toHaveBeenCalledOnce()
    scanProcess.emit('error', new Error('spawn EAGAIN'))
    scanProcess.emit('close', -1, null)

    await expect(running).rejects.toThrow('Scan process did not start')
    expect(kill).toHaveBeenCalledWith(-browserPid, 'SIGKILL')
  })

  it.each([
    ['timeout', 'Scan timed out'],
    ['abnormal exit', 'Scan process exited abnormally'],
  ])('terminates on %s', async (outcome, error) => {
    const scanProcess = createScanProcess()
    const running = runScanInChildProcess(options, 1)
    await Promise.resolve()
    const rejection = expect(running).rejects.toThrow(error)

    if (outcome === 'timeout') {
      await vi.advanceTimersByTimeAsync(1000)
      scanProcess.emit('close', null, 'SIGKILL')
    } else {
      scanProcess.emit('close', 1, null)
    }
    await vi.runAllTimersAsync()

    await rejection
    expect(kill).toHaveBeenCalledWith(-scanProcess.pid!, 'SIGKILL')
    expect(kill).toHaveBeenCalledWith(-browserPid, 'SIGKILL')
  })

  it.each([
    [false, 'Scan process did not exit within 5000ms'],
    [true, 'Process group 4321 is still alive'],
  ])('fails when cleanup cannot finish', async (closes, error) => {
    const scanProcess = createScanProcess()
    kill.mockImplementation(() => true)
    const running = runScanInChildProcess(options, 1)
    await Promise.resolve()
    const rejection = expect(running).rejects.toThrow(error)

    if (closes) scanProcess.emit('close', 1, null)
    await vi.advanceTimersByTimeAsync(6000)

    await rejection
  })
})
