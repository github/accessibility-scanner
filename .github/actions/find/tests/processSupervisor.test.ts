import {EventEmitter} from 'node:events'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {forkScan} from '../src/processSupervisor.js'

const mocks = vi.hoisted(() => ({fork: vi.fn(), launchServer: vi.fn(), killBrowser: vi.fn()}))
vi.mock('node:child_process', () => ({fork: mocks.fork}))
vi.mock('playwright', () => ({default: {chromium: {launchServer: mocks.launchServer}}}))

const request = {
  urlConfig: {url: 'https://example.com'},
  authContextInput: {},
  includeScreenshots: false,
  ignoreHttpsErrors: false,
}
const browserPid = 5678
const missingProcess = () => Object.assign(new Error('no such process'), {code: 'ESRCH'})

function createChild() {
  const child = Object.assign(new EventEmitter(), {
    pid: 4321,
    send: vi.fn((_message: unknown, callback: () => void) => callback()),
  })
  mocks.fork.mockReturnValue(child)
  return child
}

describe('forkScan', () => {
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
    const child = createChild()
    const running = forkScan(request, 1)
    await Promise.resolve()
    child.emit('message', {type: 'result', findings: [{problemShort: 'issue'}]})
    child.emit('close', 0, null)

    await expect(running).resolves.toEqual([{problemShort: 'issue'}])
    expect(kill).toHaveBeenCalledWith(-browserPid, 'SIGKILL')
  })

  it.each([
    ['deadline', 'URL deadline exceeded'],
    ['abnormal exit', 'URL scan process exited abnormally'],
  ])('terminates on %s', async (outcome, error) => {
    const child = createChild()
    const running = forkScan(request, 1)
    await Promise.resolve()
    const rejection = expect(running).rejects.toThrow(error)

    if (outcome === 'deadline') {
      await vi.advanceTimersByTimeAsync(1000)
      child.emit('close', null, 'SIGKILL')
    } else {
      child.emit('close', 1, null)
    }
    await vi.runAllTimersAsync()

    await rejection
    expect(kill).toHaveBeenCalledWith(-child.pid!, 'SIGKILL')
    expect(kill).toHaveBeenCalledWith(-browserPid, 'SIGKILL')
  })

  it.each([
    [false, 'URL scan process did not exit within 5000ms'],
    [true, 'process group 4321 is still alive'],
  ])('fails when cleanup cannot finish', async (closes, error) => {
    const child = createChild()
    kill.mockImplementation(() => true)
    const running = forkScan(request, 1)
    await Promise.resolve()
    const rejection = expect(running).rejects.toThrow(error)

    if (closes) child.emit('close', 1, null)
    await vi.advanceTimersByTimeAsync(6000)

    await rejection
  })
})
