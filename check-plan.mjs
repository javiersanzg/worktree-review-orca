import { execFileSync } from 'node:child_process'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

const maxAgeMs = 15 * 60 * 1000
const maxCandidates = 200
const maxPlanBytes = 256 * 1024
const deadline = Date.now() + 30_000
const detached = 'Detached HEAD'
const oid = /^(?:[\da-f]{40}|[\da-f]{64})$/
const operations = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_START',
  'rebase-merge', 'rebase-apply', 'sequencer', 'AUTO_MERGE', 'index.lock']
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
Object.assign(env, {
  GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0',
  GIT_NO_LAZY_FETCH: '1',
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_ALLOW_PROTOCOL: '',
})

function git(cwd, ...args) {
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw new Error('TIMEOUT')
  return execFileSync('git', ['-C', cwd, '-c', 'core.fsmonitor=false', ...args], {
    env, encoding: 'utf8', windowsHide: true, timeout: Math.min(8000, remaining),
    maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function exactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

function readPlan(path) {
  // Check again on the open descriptor and cap the read from that descriptor.
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.size > maxPlanBytes) throw new Error('INVALID_PLAN_FILE')
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.size > maxPlanBytes || opened.dev !== stat.dev || opened.ino !== stat.ino) {
      throw new Error('INVALID_PLAN_FILE')
    }
    const bytes = Buffer.alloc(maxPlanBytes + 1)
    let length = 0
    while (length < bytes.length) {
      const read = readSync(fd, bytes, length, bytes.length - length, length)
      if (read === 0) break
      length += read
    }
    if (length > maxPlanBytes) throw new Error('INVALID_PLAN_FILE')
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)))
  } finally { closeSync(fd) }
}

function registrationList(cwd) {
  return git(cwd, 'worktree', 'list', '--porcelain', '-z').split('\0\0').filter(Boolean).map((entry, index) => {
    const fields = entry.split('\0')
    return {
      path: fields[0]?.startsWith('worktree ') ? fields[0].slice(9) : '',
      head: fields.find(field => field.startsWith('HEAD '))?.slice(5),
      branch: fields.find(field => field.startsWith('branch refs/heads/'))?.slice(18) ??
        (fields.includes('detached') ? detached : null),
      primary: index === 0,
      protected: fields.some(field => /^(?:bare|locked|prunable)(?: |$)/.test(field)),
    }
  })
}

function canonicalPath(path) {
  const value = realpathSync(path)
  return process.platform === 'win32' ? value.toLowerCase() : value
}

function validateCandidate(cwd, plan, primaryBranch, baseBranch, matches, candidate) {
  if (matches.length !== 1) return matches.length === 0 ? 'WORKTREE_NOT_FOUND' : 'AMBIGUOUS_WORKTREE'
  const row = matches[0]
  if (row.primary || row.protected || candidate.branch === baseBranch || candidate.branch === primaryBranch) {
    return 'WORKTREE_PROTECTED'
  }
  if (!row.path || !isAbsolute(row.path)) return 'WORKTREE_METADATA_INVALID'
  const [top, gitDir, head, extra] = git(row.path, 'rev-parse', '--show-toplevel', '--absolute-git-dir', 'HEAD')
    .replace(/\r?\n$/, '').split(/\r?\n/)
  if (extra !== undefined || !top || !gitDir || canonicalPath(top) !== canonicalPath(row.path) ||
      !isAbsolute(gitDir) || head !== candidate.head) return 'WORKTREE_CHANGED'
  try {
    git(cwd, 'merge-base', '--is-ancestor', candidate.head, plan.baseHead)
  } catch (error) {
    return error.status === 1 ? 'UNMERGED_COMMIT' : 'GIT_CHECK_FAILED'
  }
  for (const name of operations) {
    try {
      lstatSync(join(gitDir, name))
      return 'GIT_OPERATION_IN_PROGRESS'
    } catch (error) {
      if (error.code !== 'ENOENT') return 'GIT_OPERATION_UNVERIFIED'
    }
  }
  const status = git(row.path, 'status', '--porcelain=v1', '-z', '--no-renames',
    '--untracked-files=normal', '--ignored=matching', '--ignore-submodules=none').split('\0').filter(Boolean)
  if (status.some(entry => !entry.startsWith('!! '))) return 'LOCAL_CHANGES'
  if (status.length > 0) return 'IGNORED_ARTIFACTS'
  const files = git(row.path, 'ls-files', '-v', '--stage', '-z').split('\0')
  if (files.some(entry => /^[a-zS] /.test(entry))) return 'INDEX_UNVERIFIED'
  if (files.some(entry => entry.startsWith('H 160000 '))) {
    return 'SUBMODULES_REQUIRE_REVIEW'
  }
  return null
}

function run(args) {
  if (args.length !== 1 || args[0].length === 0) throw new Error('USAGE_EXPECTED_PLAN_PATH')
  let plan
  try { plan = readPlan(args[0]) } catch { throw new Error('INVALID_PLAN_FILE') }
  if (!exactKeys(plan, ['schema', 'scannedAt', 'base', 'baseHead', 'candidates']) ||
      plan.schema !== 1 || typeof plan.scannedAt !== 'string' || typeof plan.base !== 'string' ||
      typeof plan.baseHead !== 'string' || !oid.test(plan.baseHead) ||
      !Array.isArray(plan.candidates) || plan.candidates.length > maxCandidates) throw new Error('INVALID_PLAN')

  const scanTime = Date.parse(plan.scannedAt)
  if (!Number.isFinite(scanTime) || new Date(scanTime).toISOString() !== plan.scannedAt) throw new Error('INVALID_SCAN_DATE')
  const checkAge = () => {
    const age = Date.now() - scanTime
    if (age < 0 || age > maxAgeMs) throw new Error('PLAN_EXPIRED_OR_FUTURE_DATED')
  }
  checkAge()
  const baseBranch = /^(?:refs\/heads\/|refs\/remotes\/origin\/)(?!HEAD$)(.+)$/.exec(plan.base)?.[1]
  if (!baseBranch || plan.base.length > 1024) throw new Error('INVALID_BASE_REF')

  const cwd = process.cwd()
  const seen = new Set()
  for (const candidate of plan.candidates) {
    if (!exactKeys(candidate, ['branch', 'head']) || typeof candidate.branch !== 'string' ||
        typeof candidate.head !== 'string' || !oid.test(candidate.head) || candidate.branch.length > 1024 ||
        !candidate.branch || /[\u0000-\u0020\u007F]/.test(candidate.branch.replace(/^Detached HEAD$/, 'Detached-HEAD'))) {
      throw new Error('INVALID_CANDIDATE')
    }
    const key = candidate.branch + '\0' + candidate.head
    if (seen.has(key)) throw new Error('DUPLICATE_CANDIDATE')
    seen.add(key)
  }
  try { git(cwd, 'check-ref-format', plan.base) } catch { throw new Error('INVALID_BASE_REF') }
  const checkBase = () => {
    let head
    try { head = git(cwd, 'show-ref', '--verify', '--hash', plan.base).trim() }
    catch { throw new Error('BASE_UNAVAILABLE') }
    if (head !== plan.baseHead) throw new Error('BASE_CHANGED')
  }
  checkBase()
  let registrations
  try { registrations = registrationList(cwd) } catch { throw new Error('GIT_INVENTORY_UNAVAILABLE') }
  const matching = (list, candidate) => list.filter(row => row.branch === candidate.branch && row.head === candidate.head)
  const results = plan.candidates.map(candidate => {
    const matches = matching(registrations, candidate)
    let reason
    try {
      if (candidate.branch !== detached) git(cwd, 'check-ref-format', 'refs/heads/' + candidate.branch)
      reason = validateCandidate(cwd, plan, registrations[0]?.branch, baseBranch, matches, candidate)
    } catch { reason = 'GIT_CHECK_FAILED' }
    return { ...candidate, reason }
  })
  const last = registrationList(cwd)
  checkBase()
  checkAge()
  for (const result of results) {
    if (result.reason) continue
    const initial = matching(registrations, result)[0]
    const current = matching(last, result)
    if (current.length !== 1 || JSON.stringify(current[0]) !== JSON.stringify(initial)) result.reason = 'WORKTREE_CHANGED'
  }
  return { schema: 1, scope: 'git-only', ok: results.every(row => row.reason === null), results }
}

try {
  const result = run(process.argv.slice(2))
  process.stdout.write(JSON.stringify(result) + '\n')
  process.exitCode = result.ok ? 0 : 1
} catch (error) {
  const code = error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : 'UNVERIFIED'
  process.stdout.write(JSON.stringify({ schema: 1, scope: 'git-only', ok: false, error: code }) + '\n')
  process.exitCode = 1
}
