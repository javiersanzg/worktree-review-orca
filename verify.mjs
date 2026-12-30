import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { delimiter, extname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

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
    clean: git(workspace, 'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none') === '' &&
      !/(?:^|\0)[a-zS] /.test(git(workspace, 'ls-files', '-v', '-z')),
  }
}

/**
 * Windows runs npm, npx and pnpm as .cmd scripts, which Node only starts through cmd.exe. Those go through
 * `cmd /d /s /c` with every argument checked first, so no argument can reach the shell as syntax.
 */
export function windowsInvocation(command, args, env = process.env) {
  if (extname(command) || /[\\/]/.test(command)) {
    if (!/\.(cmd|bat)$/i.test(command)) return { file: command, args }
  } else {
    const extensions = (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    const found = (env.PATH || env.Path || '').split(delimiter).filter(Boolean)
      .flatMap(dir => extensions.map(ext => join(dir, command + ext.toLowerCase())))
      .find(candidate => existsSync(candidate))
    if (!found || !/\.(cmd|bat)$/i.test(found)) return { file: command, args }
    command = found
  }
  for (const value of [command, ...args]) {
    // Inside double quotes cmd.exe reads & | < > ( ) ^ literally; a quote, % or ! would still be interpreted.
    // A trailing backslash would escape the closing quote for the program the script starts.
    if (/["%!\r\n]|\\$/.test(value)) throw new Error(`Argument not allowed for a Windows script: ${value}`)
  }
  const line = [command, ...args].map(value => `"${value}"`).join(' ')
  return { file: env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], verbatim: true }
}

function main() {
  const [separator, command, ...args] = process.argv.slice(2)
  if (separator !== '--' || !command) throw new Error('Usage: node verify.mjs -- executable [arguments...]')
  const label = command.split(/[\\/]/).at(-1)
  if (!label || label.length > 512 || /[\r\n]/.test(label)) throw new Error('Invalid executable name.')
  const workspace = realpathSync(git(process.cwd(), 'rev-parse', '--show-toplevel').replace(/\n$/, ''))
  const before = snapshot(workspace)
  if (!before.clean) throw new Error('Commit or set aside local changes before recording tests.')
  const run = process.platform === 'win32' ? windowsInvocation(command, args) : { file: command, args }
  const check = spawnSync(run.file, run.args, { cwd: workspace, shell: false, windowsHide: true,
    windowsVerbatimArguments: Boolean(run.verbatim), stdio: ['inherit', 2, 2] })
  if (check.error) throw check.error
  const after = snapshot(workspace)
  const exitCode = check.status ?? 1
  const stable = after.clean && after.head === before.head
  console.log(JSON.stringify({ schema: 1, workspace, head: before.head,
    checkedAt: new Date().toISOString(), command: label, exitCode, stable }, null, 2))
  process.exitCode = exitCode || (stable ? 0 : 1)
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) {
  try { main() } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
