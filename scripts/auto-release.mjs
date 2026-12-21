// Releases every finished commit on main by itself, with no chat watching it.
//
// His ask, 2026-12-18: "MAKE AN ACTUAL AUTO RELEASER THAT DOESNT TKA ANY YTOKENS OR
// BARE MINIMUM AND RELEASES IT EACH TIME TO GITHUB AUTOMATICALLY". And 2026-12-21: "It should
// not even be a button. You do it automatically, and in the app, it automatically updates."
// The app's half is electron/updateFlow.ts: it looks for a release every fifteen minutes.
//
//   node scripts/auto-release.mjs --install   puts the git hooks in place (once per clone)
//   node scripts/auto-release.mjs             releases now, in this window
//
// How it runs: a commit or a merge on main starts this script in the background, hidden, and
// git returns at once. The script hands the work to scripts/patch.mjs, the same release that
// was run by hand: it gates first, then bumps, pushes and publishes. A red gate publishes
// nothing.
//
// What it promises, each one a hole found on 2026-12-21:
//   - one release at a time. A commit made during a release WAITS here for its turn, it is
//     never dropped (takeReleaseLock in lib.mjs)
//   - only COMMITTED work ships. Edits nobody committed yet mean work is still going on, so
//     it waits for them (OLP_COMMITTED_ONLY in patch.mjs looks again at the exact tree)
//   - "Released" is only said once the new version's tag is there
//   - a release that passed its checks and lost the internet is tried again for half an hour
//   - a release that may already be live is never touched again (exit 3)
// The whole run goes to ship-auto.log in the repo (ignored by git, like ship-*.log).

import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { releaseMessage, takeReleaseLock } from './lib.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const LOG = join(ROOT, 'ship-auto.log')
/** The commit whose checks went red twice, so the runs waiting behind it do not repeat them. */
const RED = join(ROOT, 'ship-auto-red.log')
const MARK = 'OL Premiere auto release'
const MINUTE = 60_000

const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', windowsHide: true }).trim()
const say = (line) => console.log(`[${new Date().toISOString()}] ${line}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

if (process.argv.includes('--install')) {
  // A merge runs post-merge and never post-commit, so both are needed.
  for (const name of ['post-commit', 'post-merge']) {
    const file = join(ROOT, '.git', 'hooks', name)
    if (existsSync(file) && !readFileSync(file, 'utf8').includes(MARK)) {
      console.error(`A ${name} hook that is not ours is already at ${file}. Left it alone.`)
      process.exit(1)
    }
    const hook = [
      '#!/bin/sh',
      `# ${MARK}: every commit or merge on main starts scripts/auto-release.mjs in the background.`,
      '[ "$(git rev-parse --abbrev-ref HEAD)" = "main" ] || exit 0',
      'node scripts/auto-release.mjs --from-hook',
      'exit 0',
      '',
    ].join('\n')
    writeFileSync(file, hook)
    console.log(`Installed ${file}`)
  }
  process.exit(0)
}

if (process.argv.includes('--from-hook')) {
  // Hand off to a hidden background copy and return, so the commit is not held up.
  // Git points a hook at its own index and folder through GIT_ variables. The release (and
  // the tests in its gate, which make repos of their own) must not inherit them.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !/^GIT_(DIR|INDEX_FILE|WORK_TREE|PREFIX|EDITOR|EXEC_PATH|REFLOG_ACTION|AUTHOR_|COMMITTER_)/i.test(k),
    ),
  )
  const out = openSync(LOG, 'a')
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--waited-for'], {
    cwd: ROOT,
    env,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', out, out],
  })
  child.unref()
  process.exit(0)
}

// ---- wait for my turn ----------------------------------------------------------
const waitUntil = Date.now() + 4 * 60 * MINUTE
while (!(await takeReleaseLock())) {
  if (Date.now() > waitUntil) {
    say('Another release has been running for four hours, so this one gave up waiting. The next commit tries again.')
    process.exit(1)
  }
  await sleep(15_000)
}

// Set, not defaulted: a chat's shell points this at an empty folder, and the browser checks
// then stop with "Executable doesn't exist".
process.env.PLAYWRIGHT_BROWSERS_PATH = join(process.env.LOCALAPPDATA ?? '', 'ms-playwright')
process.env.OLP_RELEASE_LOCK = '1' // held here, for the scripts this one starts
process.env.OLP_COMMITTED_ONLY = '1'
// Nobody waits for this one, so its checks run one after another and leave his PC room, and
// nothing opens on his screen.
process.env.OLP_GATE_CALM = '1'
process.env.OLP_NO_WINDOW = '1'

const lastTag = () => {
  try {
    return git('describe', '--tags', '--abbrev=0', '--match', 'v*')
  } catch {
    return ''
  }
}
/** What is on main and in no release: the subjects of real commits, oldest first. */
const unreleased = (tag) => {
  const entries = git('log', '--reverse', '--format=%s%x1f%b%x1e', tag ? `${tag}..HEAD` : 'HEAD')
    .split('\x1e')
    .map((e) => e.trim().split('\x1f'))
    .filter(([s]) => s)
  return { count: entries.length, subjects: entries.filter(([, body]) => !isRelease(body)).map(([s]) => s) }
}
const isRelease = (body) => /^Released as v\S+ by scripts\/patch\.mjs/m.test(body ?? '')
const headIsRelease = () => isRelease(git('log', '-1', '--format=%b'))

let red = 0
let uploadTries = 0
let dirtyWaits = 0
for (;;) {
  if (git('rev-parse', '--abbrev-ref', 'HEAD') !== 'main') {
    say('Not on main any more, so nothing was released. The next commit on main tries again.')
    break
  }
  try {
    git('checkout', '--', 'tsconfig.tsbuildinfo') // a build rewrites it; it is never what a release is about
  } catch {
    // Not tracked or not changed: nothing to put back.
  }
  const tag = lastTag()
  const head = git('rev-parse', 'HEAD')
  const { count, subjects } = unreleased(tag)
  if (count === 0) {
    say(`Nothing new since ${tag || 'the start'}.`)
    break
  }
  if (process.argv.includes('--waited-for') && red === 0 && existsSync(RED) && readFileSync(RED, 'utf8').trim() === head) {
    say(`The checks already went red twice on ${head.slice(0, 7)}, so they are not run again. The next commit tries again.`)
    break
  }
  const dirty = git('status', '--porcelain')
  if (dirty) {
    if (dirtyWaits === 0) say(`Waiting: there are edits nobody committed yet, so work is still going on.\n${dirty}`)
    if (++dirtyWaits > 120) {
      say('Those edits were still there after two hours, so nothing was released. The next commit tries again.')
      break
    }
    await sleep(MINUTE)
    continue
  }
  dirtyWaits = 0

  const message = releaseMessage(subjects.length ? subjects : ['Finish the last release'])
  say(`Releasing ${count} commit(s) since ${tag || 'the start'}: ${message}`)
  const { status } = spawnSync(process.execPath, ['scripts/patch.mjs', message], { cwd: ROOT, stdio: 'inherit', windowsHide: true })

  if (status === 0) {
    rmSync(RED, { force: true })
    if (lastTag() === tag) {
      // Going round again would publish the same version over itself.
      say('The release said it was done, but no new version tag is here. Look at GitHub before the next one.')
      break
    }
    say(`Released ${lastTag()}.`)
    red = 0
    uploadTries = 0
    continue
  }
  if (status === 3) {
    say('This release MAY ALREADY BE LIVE, so nothing touches it again. Look at it on GitHub.')
    break
  }
  if (status === 4) continue // edits showed up in between: the look above waits for them
  if (headIsRelease()) {
    // The checks passed and the version is committed. Only the upload is left, so only that repeats.
    if (++uploadTries > 6) {
      say('The upload did not go through for half an hour. The next commit tries again.')
      break
    }
    say('The checks passed but the upload did not go through. Trying the upload again in five minutes.')
    await sleep(5 * MINUTE)
    continue
  }
  if (git('rev-parse', 'HEAD') !== head) {
    say('A new commit landed during the checks. Starting again with it.')
    red = 0
    continue
  }
  if (++red >= 2) {
    writeFileSync(RED, head)
    say(`The checks went red twice (exit ${status}), so nothing was published. The next commit tries again.`)
    break
  }
  say('The checks went red. Trying once more in case it was the machine being busy.')
}
process.exit(0)
