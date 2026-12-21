// Which tests a release runs (2026-12-22). A release got short on his word, so what is left has to
// be the right ones: this is what keeps a renamed file from quietly leaving the list.

import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { aloneTestFiles, allTestFiles, RELEASE_TESTS, releaseTestFiles, releaseTestPlan, touchesExport } from './lib.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const all = allTestFiles(ROOT)
const pick = (...changed) => releaseTestFiles(changed, { all, heavy: ['electron/sdrMaster.test.ts'] })

describe('the short release', () => {
  it('every test on the list exists, so a rename cannot drop one without a word', () => {
    for (const f of RELEASE_TESTS) expect(existsSync(new URL(`../${f}`, import.meta.url)), f).toBe(true)
  })

  it('always runs the list, and stays a small part of the suite', () => {
    expect(pick('docs/notes.md')).toEqual([...RELEASE_TESTS].sort())
    expect(RELEASE_TESTS.length).toBeLessThan(all.length / 10)
  })

  it('adds the tests of what changed: beside the file by name, and a changed test itself', () => {
    const files = pick('src/state/reelPlanDrop.ts', 'src/engine/timeline.test.ts')
    expect(files).toContain('src/state/reelPlanDrop.test.ts')
    expect(files).toContain('src/engine/timeline.test.ts')
    expect(files).not.toContain('src/state/store.test.ts')
    // A deleted test file is not asked for.
    expect(pick('src/gone.test.ts')).toEqual(pick())
  })

  it('brings the real ffmpeg tests when conversion code changed, and only then', () => {
    expect(pick('electron/remuxRun.ts')).toContain('electron/sdrMaster.test.ts')
    expect(pick('electron/main.ts')).not.toContain('electron/sdrMaster.test.ts')
  })

  it('never brings the minutes long tests of the release scripts', () => {
    expect(pick('scripts/lib.mjs', 'scripts/lib.test.mjs')).not.toContain('scripts/lib.test.mjs')
  })

  it('exports every frame shape only when the export code changed', () => {
    expect(touchesExport(['src/engine/export/exportPlan.ts'])).toBe(true)
    expect(touchesExport(['src/engine/render/compositor.ts'])).toBe(true)
    expect(touchesExport(['electron/nativeExport.ts'])).toBe(true)
    expect(touchesExport(['src/state/exportPresets.ts', 'electron/main.ts'])).toBe(false)
  })

  it('runs each file once: the ones that need a quiet PC alone, the rest together', () => {
    const files = pick('src/engine/timeline.ts')
    const plan = releaseTestPlan([], { files, quiet: aloneTestFiles(ROOT) })
    const named = (cmd) => cmd.split(' ').filter((w) => /\.test\./.test(w))
    expect([...named(plan.main), ...named(plan.alone)].sort()).toEqual(files)
    expect(named(plan.alone)).toContain('src/engine/timeline.test.ts')
  })

  it('a change too wide for one command line gets the whole suite', () => {
    const plan = releaseTestPlan([], { files: Array.from({ length: 300 }, (_, i) => `src/state/some-long-name-${i}.test.ts`), quiet: [] })
    expect(plan.main).toContain('--exclude')
  })
})
