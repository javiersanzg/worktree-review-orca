import { execFileSync, spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'

const gitEnvironment = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }
for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_NAMESPACE']) delete gitEnvironment[key]

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, '-c', 'core.fsmonitor=false', ...args], {
    env: gitEnvironment, encoding: 'utf8', windowsHide: true, timeout: 8000, maxBuffer: 8 * 1024 * 1024,
  })
}

function snapshot(workspace) {
  return {
    head: git(workspace, 'rev-parse', '--verify', 'HEAD').trim(),
    clean: git(workspace, 'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none') === '',
  }
}

function main() {
  const [separator, command, ...args] = process.argv.slice(2)
  if (separator !== '--' || !command) throw new Error('Usage: node verify.mjs -- executable [arguments...]')
  const label = command.split(/[\\/]/).at(-1)
  if (!label || label.length > 512 || /[\r\n]/.test(label)) throw new Error('Invalid executable name.')
  const workspace = realpathSync(git(process.cwd(), 'rev-parse', '--show-toplevel').trim())
  const before = snapshot(workspace)
  if (!before.clean) throw new Error('Commit or set aside local changes before recording tests.')
  const check = spawnSync(command, args, { cwd: workspace, shell: false, windowsHide: true, stdio: ['inherit', 2, 2] })
  if (check.error) throw check.error
  const after = snapshot(workspace)
  const exitCode = check.status ?? 1
  const stable = after.clean && after.head === before.head
  console.log(JSON.stringify({ schema: 1, workspace, head: before.head,
    checkedAt: new Date().toISOString(), command: label, exitCode, stable }, null, 2))
  process.exitCode = exitCode || (stable ? 0 : 1)
}

try { main() } catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
