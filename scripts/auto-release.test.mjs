// The hidden release, run for real in a throwaway repo with a stand-in for patch.mjs, because
// every hole found in it on 2026-12-21 was about ORDER: what it does after a red gate, a lost
// upload, or a commit that lands while it works. Reading its source would have shown none of them.

import { execFileSync, spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { holdReleaseLock, releaseMessage, takeReleaseLock } from './lib.mjs'

const made = []
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})
let n = 0
const pipeName = () => `\\\\.\\pipe\\olp-release-test-${process.pid}-${++n}`

/** What the stand-in does on its k-th run is the k-th word of `script`; the last word repeats. */
function repo(script) {
  const dir = mkdtempSync(join(tmpdir(), 'olp-auto-'))
  made.push(dir)
  mkdirSync(join(dir, 'scripts'))
  for (const f of ['auto-release.mjs', 'lib.mjs']) copyFileSync(new URL(`./${f}`, import.meta.url), join(dir, 'scripts', f))
  writeFileSync(join(dir, 'script.txt'), script.join(' '))
  writeFileSync(
    join(dir, 'scripts', 'patch.mjs'),
    `import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim()
const runs = existsSync('ship-calls.log') ? readFileSync('ship-calls.log', 'utf8').trim().split('\\n') : []
appendFileSync('ship-calls.log', JSON.stringify({ message: process.argv[2], calm: process.env.OLP_GATE_CALM, lock: process.env.OLP_RELEASE_LOCK, only: process.env.OLP_COMMITTED_ONLY }) + '\\n')
const steps = readFileSync('script.txt', 'utf8').split(' ')
const step = steps[Math.min(runs.length, steps.length - 1)]
const commit = (s) => git('commit', '-q', '--allow-empty', '-m', s)
const release = () => { commit(process.argv[2] + '\\n\\nReleased as v9.' + runs.length + '.0 by scripts/patch.mjs.'); git('tag', 'v9.' + runs.length + '.0') }
if (step === 'ok') release()
if (step === 'landed') { release(); commit('landed during the upload') }
if (step === 'moved') { commit('landed during the checks'); process.exit(1) }
if (step === 'red') process.exit(1)
if (step === 'live') process.exit(3)
`,
  )
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 't@t')
  git('config', 'user.name', 't')
  writeFileSync(join(dir, '.gitignore'), 'ship-*.log\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'the start')
  git('tag', 'v8.0.0')
  git('commit', '-q', '--allow-empty', '-m', 'one finished thing')
  const pipe = pipeName()
  const run = (...args) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, ['scripts/auto-release.mjs', ...args], {
        cwd: dir,
        env: { ...process.env, OLP_RELEASE_PIPE: pipe, OLP_RELEASE_LOCK: '' },
        windowsHide: true,
      })
      let out = ''
      child.stdout.on('data', (d) => (out += d))
      child.stderr.on('data', (d) => (out += d))
      child.on('close', () => resolve(out))
    })
  const calls = () =>
    existsSync(join(dir, 'ship-calls.log'))
      ? readFileSync(join(dir, 'ship-calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      : []
  return { dir, git, run, calls, pipe }
}

describe('the hidden release', () => {
  it('releases the finished commits once, calm, holding the lock, committed work only', async () => {
    const r = repo(['ok'])
    const out = await r.run()
    expect(r.calls()).toEqual([{ message: 'one finished thing', calm: '1', lock: '1', only: '1' }])
    expect(out).toContain('Released v9.0.0.')
    expect(out).toContain('Nothing new since v9.0.0.')
  })

  it('⛔ a commit that lands while the installer uploads gets its own release', async () => {
    const r = repo(['landed', 'ok'])
    await r.run()
    expect(r.calls().map((c) => c.message)).toEqual(['one finished thing', 'landed during the upload'])
  })

  it('⛔ a commit that lands during the checks starts them again, with both in the message', async () => {
    const r = repo(['moved', 'red', 'ok'])
    const out = await r.run()
    expect(r.calls().map((c) => c.message)).toEqual([
      'one finished thing',
      'one finished thing; landed during the checks',
      'one finished thing; landed during the checks',
    ])
    expect(out).toContain('Released v9.2.0.')
  })

  it('stops after two red runs, and the runs waiting behind it do not repeat them', async () => {
    const r = repo(['red'])
    expect(await r.run()).toContain('went red twice')
    expect(r.calls()).toHaveLength(2)
    expect(await r.run('--waited-for')).toContain('already went red twice')
    expect(r.calls()).toHaveLength(2)
    // A new commit is a new chance.
    r.git('commit', '-q', '--allow-empty', '-m', 'the fix')
    await r.run('--waited-for')
    expect(r.calls().length).toBeGreaterThan(2)
  })

  it('⛔ never says Released when no new version is there, and never goes round again', async () => {
    const r = repo(['nothing'])
    const out = await r.run()
    expect(r.calls()).toHaveLength(1)
    expect(out).not.toContain('Released v')
    expect(out).toContain('no new version tag')
  })

  it('⛔ a release that may be live is left alone', async () => {
    const r = repo(['live'])
    expect(await r.run()).toContain('MAY ALREADY BE LIVE')
    expect(r.calls()).toHaveLength(1)
  })

  it('does nothing on another branch', async () => {
    const r = repo(['ok'])
    r.git('checkout', '-q', '-b', 'feat/x')
    await r.run()
    expect(r.calls()).toHaveLength(0)
  })

  it('installs a hook for commits and one for merges, and leaves a hook that is not ours', async () => {
    const r = repo(['ok'])
    await r.run('--install')
    for (const name of ['post-commit', 'post-merge']) {
      expect(readFileSync(join(r.dir, '.git', 'hooks', name), 'utf8')).toContain('auto-release.mjs --from-hook')
    }
    const other = repo(['ok'])
    writeFileSync(join(other.dir, '.git', 'hooks', 'post-merge'), '#!/bin/sh\necho his own\n')
    await other.run('--install')
    expect(readFileSync(join(other.dir, '.git', 'hooks', 'post-merge'), 'utf8')).toContain('his own')
  })
})

describe('one release at a time', () => {
  it('the second taker gets nothing until the first lets go', async () => {
    const name = pipeName()
    const first = await takeReleaseLock(name)
    expect(first).not.toBeNull()
    expect(await takeReleaseLock(name)).toBeNull()
    await new Promise((r) => first.close(r))
    const again = await takeReleaseLock(name)
    expect(again).not.toBeNull()
    again.close()
  })

  it('a script started by the one that holds the lock does not ask for it', async () => {
    const env = { OLP_RELEASE_LOCK: '1' }
    await holdReleaseLock(env)
    expect(env).toEqual({ OLP_RELEASE_LOCK: '1' })
  })
})

describe('the line a hidden release says', () => {
  it('keeps whole subjects, says each once, and counts the rest', () => {
    expect(releaseMessage(['a', 'b', 'a'])).toBe('a; b')
    expect(releaseMessage(['first thing', 'second thing', 'third thing'], 26)).toBe('first thing; second thing; and 1 more')
    expect(releaseMessage(['one very long subject'], 12)).toBe('one very...')
  })
})
