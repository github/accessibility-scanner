import {beforeEach, describe, expect, it, vi} from 'vitest'
import find from '../src/index.js'

const mocks = vi.hoisted(() => ({
  inputs: {} as Record<string, string>,
  runScanInChildProcess: vi.fn(),
  writeFileSync: vi.fn(),
  setOutput: vi.fn(),
}))

vi.mock('@actions/core', () => ({
  getInput: vi.fn((name: string) => mocks.inputs[name] ?? ''),
  getMultilineInput: vi.fn(() => []),
  debug: vi.fn(),
  info: vi.fn(),
  setOutput: mocks.setOutput,
}))

vi.mock('node:fs', () => ({
  default: {
    writeFileSync: mocks.writeFileSync,
  },
}))

vi.mock('../src/processSupervisor.js', () => ({
  runScanInChildProcess: mocks.runScanInChildProcess,
}))

describe('find action', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    for (const name of Object.keys(mocks.inputs)) delete mocks.inputs[name]
    mocks.runScanInChildProcess.mockResolvedValue([])
  })

  it('passes the URL configuration and scan options to the scan process', async () => {
    const urlConfig = {
      url: 'https://example.com',
      excludeSelectors: ['iframe'],
      waitForSelectors: ['#app', '[data-ready]'],
    }
    mocks.inputs.url_configs = JSON.stringify([urlConfig])
    mocks.inputs.auth_context = JSON.stringify({username: 'octocat'})
    mocks.inputs.include_screenshots = 'false'
    mocks.inputs.timeout_per_url = '42'

    await find()

    expect(mocks.runScanInChildProcess).toHaveBeenCalledWith(
      expect.objectContaining({urlConfig, authContextInput: {username: 'octocat'}}),
      42,
    )
  })

  it('fails with the URL and does not start a later process', async () => {
    mocks.inputs.url_configs = JSON.stringify([{url: 'https://broken.example'}, {url: 'https://later.example'}])
    let failFirst: ((error: Error) => void) | undefined
    mocks.runScanInChildProcess.mockImplementationOnce(() => new Promise((_resolve, reject) => (failFirst = reject)))

    const running = expect(find()).rejects.toThrow(
      'Scan incomplete for https://broken.example: process timed out and cleanup was verified',
    )
    await vi.waitFor(() => expect(mocks.runScanInChildProcess).toHaveBeenCalledTimes(1))
    failFirst?.(new Error('process timed out and cleanup was verified'))
    await running

    expect(mocks.runScanInChildProcess).toHaveBeenCalledTimes(1)
    expect(mocks.writeFileSync).not.toHaveBeenCalled()
    expect(mocks.setOutput).not.toHaveBeenCalled()
  })

  it("rejects invalid 'timeout_per_url' values", async () => {
    mocks.inputs.url_configs = JSON.stringify([{url: 'https://example.com'}])
    mocks.inputs.timeout_per_url = '0'

    await expect(find()).rejects.toThrow("Input 'timeout_per_url' must be a positive whole number")
    expect(mocks.runScanInChildProcess).not.toHaveBeenCalled()
  })

  it('rejects waitForSelectors values that are not arrays of strings', async () => {
    mocks.inputs.url_configs = JSON.stringify([{url: 'https://example.com', waitForSelectors: ['#app', 42]}])

    await expect(find()).rejects.toThrow(
      "Invalid 'url_configs' input: Each 'waitForSelectors' field in 'url_configs' must be an array of CSS selector strings.",
    )
    expect(mocks.runScanInChildProcess).not.toHaveBeenCalled()
  })
})
