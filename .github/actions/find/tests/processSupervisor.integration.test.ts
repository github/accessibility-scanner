import {fork} from 'node:child_process'
import {once} from 'node:events'
import {fileURLToPath} from 'node:url'
import {expect, it} from 'vitest'
import {abortScan} from '../src/processSupervisor.js'

it.skipIf(process.platform === 'win32')(
  'terminates a child and its detached descendant',
  async () => {
    const child = fork(fileURLToPath(new URL('./fixtures/persistentProcessGroup.mjs', import.meta.url)), [], {
      detached: true,
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    })
    const [message] = await once(child, 'message')
    if (!Array.isArray(message) || message.length !== 2 || message.some(pid => typeof pid !== 'number')) {
      throw new Error('Fixture returned invalid process IDs')
    }
    const [childPid, descendantPid] = message
    const closed = once(child, 'close').then(() => undefined)

    await expect(abortScan([childPid, descendantPid], closed, new Error('stopped for test'))).rejects.toThrow(
      'stopped for test',
    )
    for (const pid of [childPid, descendantPid]) {
      expect(processIsGone(pid)).toBe(true)
    }
  },
  10_000,
)

function processIsGone(pid: number) {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ESRCH'
  }
}
