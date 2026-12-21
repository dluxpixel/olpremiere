// One-command release: build the desktop app, then publish it to GitHub Releases
// (via scripts/publish.mjs, which generates latest.yml + uploads reliably). Every
// installed copy then auto-updates. Usage:
//   the whole thing:      npm run patch -- "<message>"   (scripts/patch.mjs, which bumps
//                         the version by his rule, commits, pushes, then runs this)
//   repair after a push:  npm run release            (version already bumped and committed)
// Never `npm version` by hand: the middle number stops at 39 (lib.mjs nextVersion).

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import {
  changedBetween,
  codeFiles,
  holdReleaseLock,
  isBigUpdate,
  loadToken,
  mayBeLiveReport,
  openShipLog,
  runLogged,
  runLoggedRetry,
  SHIP_LOG,
  treeHash,
} from './lib.mjs'

/**
 * The last released tag, or '' when git cannot say. Never throws: a missing tag
 * makes `isBigUpdate` answer yes, which runs the stronger check rather than
 * skipping it.
 */
const previousTag = () => {
  try {
    return execFileSync('git', ['describe', '--tags', '--abbrev=0', '--match', 'v*'], { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

await holdReleaseLock()

const OUT = process.env.OLP_OUT || 'C:/Users/skyle/AppData/Local/olp-build/release'
const token = loadToken()
if (!token) {
  console.error('❌ No GitHub token. Put GH_TOKEN=... in a gitignored .env.release (copy .env.release.example), or set $GH_TOKEN.')
  process.exit(1)
}
process.env.GH_TOKEN = token // so the build/publish subprocesses inherit it
const version = JSON.parse(readFileSync('package.json', 'utf8')).version
console.log(`\n▶ Releasing OL Premiere v${version}\n`)

// Every step is shown live AND kept in the ship log, because on 2026-08-12 this
// script exited 1 after a 25 minute gate had gone green and the reason was gone:
// the run had been piped through `tail`, so all that survived was the error
// object. The rebuild worked and the cause is still unknown. See runLogged.
const shipLog = openShipLog(`release: ${new Date().toISOString()}`)

// ⛔ THE INSTALLER IS BUILT FROM THE FOLDER, NOT FROM THE COMMIT (2026-12-21), so code saved after
// the gate could be inside it with nothing having checked it. patch.mjs names the commit it made;
// the folder must match it before and after the compile. The build rewrites tsconfig.tsbuildinfo.
const mustMatchCommit = () => {
  const commit = process.env.OLP_RELEASE_COMMIT
  if (!commit) return
  const moved = codeFiles(changedBetween(`${commit}^{tree}`, treeHash())).filter((f) => f !== 'tsconfig.tsbuildinfo')
  if (moved.length) {
    throw new Error(`These files changed after the gate, so the installer would not match v${version}: ${moved.slice(0, 10).join(', ')}`)
  }
}

try {
  mustMatchCommit()
  // Purely local: a failure here is the code, so it fails once and says so.
  await runLogged('npm run build:electron', 'compile the desktop bundle', shipLog)
  mustMatchCommit()

  // The installer ships NO node_modules, which is 200 MB he no longer uploads, and
  // that is only safe while the desktop bundle reaches for nothing but node
  // builtins and electron. Checked HERE, right after the bundle is built and
  // before anything is packaged, so a new dependency costs a build rather than a
  // release that installs and then fails on his machine.
  await runLogged('node scripts/check-self-contained.mjs', 'the bundle needs no node_modules', shipLog)

  // Build the installer + blockmap (no electron-builder publish, since publish.mjs owns
  // the upload so a transient network blip can't leave a half-published release).
  //
  // ⛔ IT TOUCHES THE NETWORK, which is easy to forget because it reads like a
  // local build. electron-builder downloads its own toolchain, and on 2026-08-12
  // that download died on `socket hang up` AFTER the gate had gone green and the
  // commit was already pushed. Retried, and only on a network signature.
  await runLoggedRetry(`npx electron-builder --win --publish never -c.directories.output=${OUT}`, 'package the installer', shipLog)

  // On a BIG update, open the finished app once, prove it starts, and close it.
  // His ask, 2026-08-17: "you can check the app every time it does a big thing, and
  // then it automatically goes." Nothing had ever checked the packaged app, and no
  // e2e spec can: they all drive the web build through the dev server, which cannot
  // see a file missing from the asar or a path that only breaks inside an installer.
  //
  // ⛔ Gated to a minor or major bump on purpose. He streams, and a window on camera
  // is the thing he asked me to stop doing. A patch ships on the static proof above.
  // Never from the hidden release (OLP_NO_WINDOW): nobody asked for a window at that moment.
  if (!process.env.OLP_NO_WINDOW && isBigUpdate(previousTag(), version)) {
    await runLogged(
      `node scripts/smoke-packaged.mjs "${OUT}/win-unpacked/OL Premiere.exe"`,
      'the packaged app starts',
      shipLog,
    )
    // ⛔ AND THEN THE PART NOTHING HAS EVER CHECKED: does it work for somebody who
    // has never run it? The line above proves a window renders. This one drives the
    // finished app against a profile that has never existed, through an import, a
    // cut and an export, and reads the file that lands on disk.
    //
    // Every e2e spec exports through the BROWSER path (ExportDialog branches
    // `isElectron ? startNative() : start()`), so until this existed the ffmpeg
    // path his installed app actually uses had only ever been run by his own hands.
    //
    // Same gate and the same reason: it opens a window, so it waits for a big
    // update rather than riding on every patch.
    await runLogged(
      `node scripts/cold-start.mjs "${OUT}/win-unpacked/OL Premiere.exe"`,
      'a stranger could actually use it',
      shipLog,
    )
  } else {
    console.log('▶ patch release, so the packaged app check is skipped (no window on his screen)')
  }

  // Generate latest.yml + create the tag + a DRAFT release + upload all assets, and
  // publish it only once every file is on it at its real size (githubRelease.mjs).
  // A failure here leaves a draft nobody can see, and running this again clears it.
  // ⛔ EXCEPT ONE THAT MAY ALREADY BE LIVE, which is never retried (lib.mjs MAY_BE_LIVE):
  // a new run starts by deleting the release, and this one may be the live one.
  await runLoggedRetry('node scripts/publish.mjs', 'upload to GitHub', shipLog)
} catch (e) {
  const live = mayBeLiveReport(version, e.output)
  if (live) {
    console.error('')
    for (const line of live) console.error(line)
    console.error(`   The whole run is in ${SHIP_LOG}`)
    process.exit(1)
  }
  console.error(`\n❌ v${version} did not publish. ${e.message}`)
  console.error(`   The whole run is in ${SHIP_LOG}`)
  process.exit(1)
}
