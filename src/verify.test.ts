import { assert, test } from 'orca/testing'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
// @ts-expect-error verify.mjs is plain JavaScript shipped beside the plugin.
import { windowsInvocation } from '../verify.mjs'

const script = fileURLToPath(new URL('../verify.mjs', import.meta.url))

test('on Windows a .cmd such as npm runs through cmd.exe, and an argument cannot become shell syntax', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'worktree-review-verify-'))
  try {
    const bin = join(tmp, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'npm.cmd'), '@exit /b 0\r\n')
    const env = { PATH: bin, PATHEXT: '.EXE;.CMD', ComSpec: 'C:\\Windows\\system32\\cmd.exe' }
    const run = windowsInvocation('npm', ['test', '--', 'a&b'], env)
    assert.equal(run.file, env.ComSpec)
    assert.deepEqual(run.args.slice(0, 3), ['/d', '/s', '/c'])
    assert.equal(run.args[3], `""${join(bin, 'npm.cmd')}" "test" "--" "a&b""`)
    assert.equal(run.verbatim, true)
    assert.throws(() => windowsInvocation('npm', ['%PATH%'], env), /not allowed/)
    assert.throws(() => windowsInvocation('npm', ['a"b'], env), /not allowed/)
    assert.throws(() => windowsInvocation('npm', ['C:\\out\\'], env), /not allowed/)
    assert.deepEqual(windowsInvocation('python', ['-m', 'unittest'], env), { file: 'python', args: ['-m', 'unittest'] })
    assert.deepEqual(windowsInvocation('C:/tools/check.exe', ['x'], env), { file: 'C:/tools/check.exe', args: ['x'] })
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})

if (process.platform !== 'win32') test('the recorder preserves trailing spaces in the repository path', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'worktree-review-verify-'))
  try {
    const repo = join(tmp, 'repo ')
    execFileSync('git', ['init', '-q', repo])
    execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      'commit', '--allow-empty', '-qm', 'Fixture'])
    const result = spawnSync(process.execPath, [script, '--', process.execPath, '-e', ''], {
      cwd: repo, encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    assert.ok(JSON.parse(result.stdout).workspace.endsWith('repo '))
  } finally { rmSync(tmp, { recursive: true, force: true }) }
})

if (process.platform === 'win32') test('verify.mjs records a passing .cmd check end to end on Windows', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'worktree-review-verify-'))
  try {
    const repo = join(tmp, 'repo')
    const bin = join(tmp, 'bin')
    mkdirSync(repo)
    mkdirSync(bin)
    writeFileSync(join(bin, 'passing.cmd'), '@exit /b 0\r\n')
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
    git('init', '-q')
    writeFileSync(join(repo, 'a.txt'), 'a\n')
    git('add', 'a.txt')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', 'a')
    const result = spawnSync(process.execPath, [script, '--', 'passing', 'test'], {
      cwd: repo, encoding: 'utf8', env: { ...process.env, PATH: bin + ';' + process.env.PATH },
    })
    assert.equal(result.status, 0, result.stderr)
    const receipt = JSON.parse(result.stdout)
    assert.equal(receipt.exitCode, 0)
    assert.equal(receipt.stable, true)
    assert.equal(receipt.command, 'passing')
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})
