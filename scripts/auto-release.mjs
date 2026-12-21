// Releases every finished commit on main by itself, with no chat watching it.
//
// His ask, 2026-12-18: "MAKE AN ACTUAL AUTO RELEASER THAT DOESNT TKA ANY YTOKENS OR
// BARE MINIMUM AND RELEASES IT EACH TIME TO GITHUB AUTOMATICALLY".
//
//   node scripts/auto-release.mjs --install   puts the git hook in place (once per clone)
//   node scripts/auto-release.mjs             releases now, in this window
//
// How it runs: a post-commit hook starts this script in the background, hidden, and the
// commit returns at once. The script hands the work to scripts/patch.mjs, the same
// release that was run by hand: it gates first, then bumps, pushes and publishes. A red
// gate publishes nothing.
//
// It only ever ships COMMITTED work. A tree with edits nobody committed yet means work is
// still going on, so it waits for the next commit instead of sweeping those edits in.
// The whole run goes to ship-auto.log in the repo (ignored by git, like ship-*.log).

import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const LOG = join(ROOT, 'ship-auto.log')
const LOCK = join(ROOT, 'ship-auto-lock.log')
const HOOK = join(ROOT, '.git', 'hooks', 'post-commit')
const MARK = 'OL Premiere auto release'

const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim()
const say = (line) => console.log(`[${new Date().toISOString()}] ${line}`)

if (process.argv.includes('--install')) {
  if (existsSync(HOOK) && !readFileSync(HOOK, 'utf8').includes(MARK)) {
    console.error(`A post-commit hook that is not ours is already at ${HOOK}. Left it alone.`)
    process.exit(1)
  }
  const hook = [
    '#!/bin/sh',
    `# ${MARK}: every commit on main starts scripts/auto-release.mjs in the background.`,
    '[ "$(git rev-parse --abbrev-ref HEAD)" = "main" ] || exit 0',
    'node scripts/auto-release.mjs --from-hook',
    'exit 0',
    '',
  ].join('\n')
  writeFileSync(HOOK, hook)
  console.log(`Installed ${HOOK}`)
  process.exit(0)
}

if (process.argv.includes('--from-hook')) {
  // Hand off to a hidden background copy and return, so the commit is not held up.
  // Git points a hook at its own index and folder through GIT_ variables. The release (and
  // the tests in its gate, which make repos of their own) must not inherit them.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(DIR|INDEX_FILE|WORK_TREE|PREFIX|EDITOR|EXEC_PATH|REFLOG_ACTION|AUTHOR_|COMMITTER_)/i.test(k)))
  const out = openSync(LOG, 'a')
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
    cwd: ROOT,
    env,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', out, out],
  })
  child.unref()
  process.exit(0)
}

// ---- one release run at a time -------------------------------------------------
const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
if (existsSync(LOCK)) {
  const pid = Number(readFileSync(LOCK, 'utf8'))
  if (pid && alive(pid)) {
    say(`A release is already running (process ${pid}); it picks up this commit when it is done.`)
    process.exit(0)
  }
}
writeFileSync(LOCK, String(process.pid))
const done = (code) => {
  rmSync(LOCK, { force: true })
  process.exit(code)
}

// Set, not defaulted: a chat's shell points this at an empty folder, and the browser checks
// then stop with "Executable doesn't exist".
process.env.PLAYWRIGHT_BROWSERS_PATH = join(process.env.LOCALAPPDATA ?? '', 'ms-playwright')
// Nobody waits for this one, so its checks run one after another and leave his PC room.
process.env.OLP_GATE_CALM = '1'

const lastTag = () => {
  try {
    return git('describe', '--tags', '--abbrev=0', '--match', 'v*')
  } catch {
    return ''
  }
}

// A build rewrites this file; it is never what a release is about.
const settle = () => {
  try {
    git('checkout', '--', 'tsconfig.tsbuildinfo')
  } catch {
    // Not tracked or not changed: nothing to put back.
  }
}

for (let round = 1; round <= 3; round++) {
  settle()
  const tag = lastTag()
  const subjects = git('log', '--reverse', '--format=%s', tag ? `${tag}..HEAD` : 'HEAD')
    .split('\n')
    .filter((s) => s && !/^Release v?\d/i.test(s))
  if (subjects.length === 0) {
    say(`Nothing new since ${tag || 'the start'}.`)
    done(0)
  }
  const dirty = git('status', '--porcelain')
  if (dirty) {
    say(`Not released: there are edits nobody committed yet, so work is still going on.\n${dirty}`)
    done(0)
  }
  const message = subjects.join('; ').slice(0, 200)
  say(`Releasing ${subjects.length} commit(s) since ${tag || 'the start'}: ${message}`)
  // One more try after a red gate: the first auto run (2026-12-18) went red on a real
  // ffmpeg test that took over 60 s under the gate's four lanes and 14 s alone. A second
  // red is real, and stops it.
  let status = 1
  for (let attempt = 1; attempt <= 2 && status !== 0; attempt++) {
    if (attempt > 1) say('The gate went red; trying once more in case it was the machine being busy.')
    status = spawnSync(process.execPath, ['scripts/patch.mjs', message], { cwd: ROOT, stdio: 'inherit', windowsHide: true }).status
  }
  if (status !== 0) {
    say(`The release stopped (exit ${status}). Nothing broken was published. The next commit tries again.`)
    done(1)
  }
  say(`Released ${lastTag()}.`)
}
done(0)
