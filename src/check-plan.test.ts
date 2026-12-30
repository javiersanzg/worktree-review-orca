import { assert, test } from 'orca/testing'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../check-plan.mjs', import.meta.url))

test('portable verifier leaves Git untouched and refuses unsafe worktree plans', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'worktree-review-plan-'))
  const repo = join(tmp, 'repo')
  const linked = join(tmp, 'linked')
  const planPath = join(tmp, 'plan.json')
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
  const commit = (cwd: string, message: string) => git(cwd, '-c', 'user.name=Worktree Test',
    '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', message, '--allow-empty')
  try {
    git(tmp, 'init', '-q', '-b', 'main', repo)
    writeFileSync(join(repo, '.gitignore'), 'cache.bin\n')
    git(repo, 'add', '.gitignore')
    commit(repo, 'Base')
    const head = git(repo, 'rev-parse', 'HEAD')
    git(repo, 'worktree', 'add', '-q', '-b', 'feature', linked)
    const plan = {
      schema: 1, scannedAt: new Date().toISOString(), base: 'refs/heads/main',
      baseHead: head, candidates: [{ branch: 'feature', head }],
    }

    function check(input: unknown, expected: boolean) {
      writeFileSync(planPath, JSON.stringify(input))
      const result = spawnSync(process.execPath, [script, planPath], { cwd: repo, encoding: 'utf8', timeout: 15_000 })
      assert.equal(result.status, expected ? 0 : 1, result.stdout || result.stderr)
      const json = JSON.parse(result.stdout)
      assert.equal(json.ok, expected)
      assert.equal(json.scope, 'git-only')
      assert.ok(!result.stdout.includes(tmp))
      return json
    }

    const before = git(repo, 'worktree', 'list', '--porcelain')
    assert.equal(check(plan, true).results[0].reason, null)
    assert.equal(git(repo, 'worktree', 'list', '--porcelain'), before)
    assert.equal(git(repo, 'rev-parse', 'refs/heads/feature'), head)

    git(linked, 'update-index', '--skip-worktree', '.gitignore')
    writeFileSync(join(linked, '.gitignore'), 'local edits\n')
    const recorder = fileURLToPath(new URL('../verify.mjs', import.meta.url))
    const result = spawnSync(process.execPath, [recorder, '--', process.execPath, '-e', ''], {
      cwd: linked, encoding: 'utf8',
    })
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, /local changes/)
    assert.equal(check(plan, false).results[0].reason, 'INDEX_UNVERIFIED')
    git(linked, 'update-index', '--no-skip-worktree', '.gitignore')
    git(linked, 'restore', '.gitignore')

    const ignored = join(linked, 'cache.bin')
    writeFileSync(ignored, 'keep')
    assert.equal(check(plan, false).results[0].reason, 'IGNORED_ARTIFACTS')
    rmSync(ignored)
    const untracked = join(linked, 'untracked.txt')
    writeFileSync(untracked, 'keep')
    assert.equal(check(plan, false).results[0].reason, 'LOCAL_CHANGES')
    rmSync(untracked)

    const sentinel = join(git(linked, 'rev-parse', '--absolute-git-dir'), 'CHERRY_PICK_HEAD')
    writeFileSync(sentinel, head + '\n')
    assert.equal(check(plan, false).results[0].reason, 'GIT_OPERATION_IN_PROGRESS')
    rmSync(sentinel)

    git(repo, 'worktree', 'lock', linked)
    assert.equal(check(plan, false).results[0].reason, 'WORKTREE_PROTECTED')
    git(repo, 'worktree', 'unlock', linked)
    assert.equal(check({ ...plan, base: 'refs/heads/feature' }, false).results[0].reason, 'WORKTREE_PROTECTED')
    assert.equal(check({ ...plan, candidates: [{ branch: 'main', head }] }, false).results[0].reason, 'WORKTREE_PROTECTED')

    git(repo, 'worktree', 'add', '-q', '--detach', join(tmp, 'detached-a'), head)
    git(repo, 'worktree', 'add', '-q', '--detach', join(tmp, 'detached-b'), head)
    assert.equal(check({ ...plan, candidates: [{ branch: 'Detached HEAD', head }] }, false).results[0].reason, 'AMBIGUOUS_WORKTREE')

    assert.equal(check({ ...plan, scannedAt: new Date(Date.now() - 16 * 60 * 1000).toISOString() }, false).error,
      'PLAN_EXPIRED_OR_FUTURE_DATED')
    assert.equal(check({ ...plan, base: 'HEAD~0' }, false).error, 'INVALID_BASE_REF')
    assert.equal(check({ ...plan, candidates: [{ branch: 'feature', head, path: linked }] }, false).error, 'INVALID_CANDIDATE')

    commit(linked, 'Unique')
    const unique = git(linked, 'rev-parse', 'HEAD')
    assert.equal(check(plan, false).results[0].reason, 'WORKTREE_NOT_FOUND')
    assert.equal(check({ ...plan, candidates: [{ branch: 'feature', head: unique }] }, false).results[0].reason,
      'UNMERGED_COMMIT')
    commit(repo, 'Move the base')
    assert.equal(check(plan, false).error, 'BASE_CHANGED')
  } finally { rmSync(tmp, { recursive: true, force: true }) }
})
