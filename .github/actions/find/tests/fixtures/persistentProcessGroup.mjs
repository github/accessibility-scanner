import {fork} from 'node:child_process'
import {fileURLToPath} from 'node:url'

if (process.env.PROCESS_GROUP_DESCENDANT === '1') {
  process.on('message', () => {})
} else {
  const descendant = fork(fileURLToPath(import.meta.url), [], {
    detached: true,
    env: {...process.env, PROCESS_GROUP_DESCENDANT: '1'},
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  process.send?.([process.pid, descendant.pid])
}
