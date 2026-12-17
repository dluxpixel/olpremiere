// A reel plan in main: the dialog, the read, the check, and the clips on disk. Real
// files in a throwaway folder; only the file dialog is faked.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  /** What the fake file dialog answers, and what it was asked. */
  answer: { canceled: false, filePaths: [] as string[] },
  /** Answers for the dialogs after it, in order (the clip pickers). */
  then: [] as { canceled: boolean; filePaths: string[] }[],
  asked: [] as unknown[],
}))
vi.mock('electron', () => ({
  dialog: {
    showOpenDialog: async (...args: unknown[]) => {
      h.asked.push(args[args.length - 1])
      return h.asked.length === 1 ? h.answer : (h.then.shift() ?? { canceled: true, filePaths: [] })
    },
  },
}))

const root = mkdtempSync(path.join(tmpdir(), 'olp-reel-plan-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const { importReelPlan, importReelPlanFromPath, isLocalFullPath, readReelClip } = await import('./reelPlanFile')

const here = path.dirname(fileURLToPath(import.meta.url))
const fixture = () => JSON.parse(readFileSync(path.join(here, 'fixtures', 'reel-plan.json'), 'utf8'))

let dir = ''
/** The fixture plan with its clips written for real into this test's folder. */
function writePlan(edit?: (plan: ReturnType<typeof fixture>) => void): string {
  const plan = fixture()
  for (const c of plan.clips) {
    const real = path.join(dir, path.basename(c.path))
    writeFileSync(real, Buffer.from(`bytes of ${c.id}`))
    c.path = real.replace(/\\/g, '/')
  }
  edit?.(plan)
  const file = path.join(dir, 'reel-plan.json')
  writeFileSync(file, JSON.stringify(plan))
  return file
}

beforeEach(() => {
  dir = mkdtempSync(path.join(root, 'plan-'))
  h.asked = []
  h.then = []
  h.answer = { canceled: false, filePaths: [] }
})

describe('importing a reel plan', () => {
  it('opens a dialog that takes a .json, and hands back the plan and its clip files', async () => {
    h.answer = { canceled: false, filePaths: [writePlan()] }
    const r = await importReelPlan(null)
    expect(r.status).toBe('plan')
    if (r.status !== 'plan') return
    expect(r.plan.timeline).toHaveLength(4)
    expect(r.fileName).toBe('reel-plan.json')
    expect(r.files.map((f) => f.id)).toEqual(['c1', 'c2', 'c3'])
    expect(r.files[0]).toMatchObject({ name: 'IMG_4410.MOV', size: 'bytes of c1'.length, mime: 'video/quicktime' })
    expect(r.files[2].mime).toBe('video/mp4')
    const asked = h.asked[0] as { filters: { extensions: string[] }[] }
    expect(asked.filters[0].extensions).toEqual(['json'])
  })

  it('the path export takes a path instead of asking', async () => {
    const r = await importReelPlanFromPath(writePlan())
    expect(r.status).toBe('plan')
    expect(h.asked).toHaveLength(0)
  })

  it('the dialog import always asks, and reads only what the dialog answered, never a path it was handed', async () => {
    const handed = writePlan()
    const picked = path.join(dir, 'picked.json')
    writeFileSync(picked, '{not json')
    h.answer = { canceled: false, filePaths: [picked] }
    // An old caller that still passes a path (the IPC channel does not any more).
    const r = await (importReelPlan as (win: null, planPath: string) => ReturnType<typeof importReelPlan>)(null, handed)
    expect(h.asked).toHaveLength(1)
    expect(r).toEqual({ status: 'refused', problems: ['The file is not valid JSON.'] })
  })

  it('a dismissed dialog is cancelled, not an error', async () => {
    h.answer = { canceled: true, filePaths: [] }
    expect(await importReelPlan(null)).toEqual({ status: 'cancelled' })
  })

  it('refuses the WHOLE plan when a clip is missing, and names it by its path', async () => {
    let gone = ''
    const file = writePlan((p) => {
      gone = path.join(dir, 'nope', 'IMG_9999.MOV').replace(/\\/g, '/')
      p.clips[1].path = gone
    })
    const r = await importReelPlanFromPath(file)
    expect(r.status).toBe('refused')
    if (r.status !== 'refused') return
    expect(r.problems).toHaveLength(1)
    expect(r.problems[0]).toContain(gone)
    expect(r.problems[0]).toContain('clips[1]')
  })

  it('names every missing clip, not just the first', async () => {
    const file = writePlan((p) => {
      p.clips[0].path = path.join(dir, 'a.mov').replace(/\\/g, '/')
      p.clips[2].path = path.join(dir, 'b.mp4').replace(/\\/g, '/')
    })
    const r = await importReelPlanFromPath(file)
    expect(r.status).toBe('refused')
    if (r.status !== 'refused') return
    expect(r.problems).toHaveLength(2)
  })

  it('refuses a plan the validator refuses, with all its problems', async () => {
    const file = writePlan((p) => {
      p.titles[0].box = [0, 0, 10, 10]
      p.timeline[0].clip = 'ghost'
    })
    const r = await importReelPlanFromPath(file)
    expect(r.status).toBe('refused')
    if (r.status !== 'refused') return
    expect(r.problems.length).toBeGreaterThanOrEqual(2)
  })

  it('refuses a file that is not JSON, and a path that is not a .json', async () => {
    const bad = path.join(dir, 'bad.json')
    writeFileSync(bad, '{not json')
    expect(await importReelPlanFromPath(bad)).toEqual({ status: 'refused', problems: ['The file is not valid JSON.'] })
    const txt = path.join(dir, 'plan.txt')
    writeFileSync(txt, '{}')
    expect((await importReelPlanFromPath(txt)).status).toBe('refused')
    expect((await importReelPlanFromPath(path.join(dir, 'missing.json'))).status).toBe('refused')
  })

  it('refuses a clip that is a relative path or not a video', async () => {
    const rel = await importReelPlanFromPath(
      writePlan((p) => {
        p.clips[0].path = 'IMG_4410.MOV'
      }),
    )
    expect(rel.status).toBe('refused')
    const notVideo = await importReelPlanFromPath(
      writePlan((p) => {
        const secret = path.join(dir, 'notes.txt')
        writeFileSync(secret, 'x')
        p.clips[0].path = secret.replace(/\\/g, '/')
      }),
    )
    expect(notVideo.status).toBe('refused')
    if (notVideo.status === 'refused') expect(notVideo.problems[0]).toContain('notes.txt')
  })

  it('refuses a plan file that is far too big to be one', async () => {
    const big = path.join(dir, 'big.json')
    writeFileSync(big, Buffer.alloc(3 * 1024 * 1024, 0x20))
    expect((await importReelPlanFromPath(big)).status).toBe('refused')
  })
})

describe('only a path on a drive is touched', () => {
  // path.isAbsolute takes all three of these, and a stat on a share leaks his sign-in hash.
  const share = '\\\\host\\share\\a.mp4'
  const verbatim = '\\\\?\\C:\\a.mp4'
  const device = '\\\\.\\C:\\a.mp4'

  it('takes a drive path with either slash and refuses shares, device paths and relative ones', () => {
    expect(isLocalFullPath('C:\\clips\\a.mp4')).toBe(true)
    expect(isLocalFullPath('d:/clips/a.mp4')).toBe(true)
    for (const bad of [share, verbatim, device, '//host/share/a.mp4', '/clips/a.mp4', 'C:a.mp4', 'a.mp4', '']) {
      expect(isLocalFullPath(bad)).toBe(false)
    }
  })

  it('refuses a clip on a share or a device path without looking at it', async () => {
    for (const bad of [share, verbatim, device]) {
      const r = await importReelPlanFromPath(
        writePlan((p) => {
          p.clips[1].path = bad
        }),
      )
      expect(r.status).toBe('refused')
      if (r.status !== 'refused') return
      // The full-path refusal, not "the clip is missing": a missing clip means it was stat'ed.
      expect(r.problems).toHaveLength(1)
      expect(r.problems[0]).toContain('clips[1]')
      expect(r.problems[0]).toContain('must be a full path on a drive')
    }
  })

  it('refuses a plan file on a share or a device path without looking at it', async () => {
    for (const bad of ['\\\\host\\share\\plan.json', '\\\\?\\C:\\plan.json', '\\\\.\\C:\\plan.json']) {
      expect(await importReelPlanFromPath(bad)).toEqual({
        status: 'refused',
        problems: ['A reel plan is a .json file, given by its full path on a drive.'],
      })
    }
  })

  it('takes clips written with backslashes', async () => {
    const r = await importReelPlanFromPath(
      writePlan((p) => {
        for (const c of p.clips) c.path = c.path.replace(/\//g, '\\')
      }),
    )
    expect(r.status).toBe('plan')
  })
})

describe('reading a clip back', () => {
  const bytes = async (id: string, offset: number, length: number): Promise<string> =>
    Buffer.from(await readReelClip(id, offset, length)).toString()

  it('streams a clip of the plan that passed', async () => {
    await importReelPlanFromPath(writePlan())
    expect(await bytes('c1', 0, 'bytes of c1'.length)).toBe('bytes of c1')
    expect(await bytes('c2', 9, 2)).toBe('c2')
  })

  it('refuses an id the plan did not name, and a range outside the clip', async () => {
    await importReelPlanFromPath(writePlan())
    await expect(readReelClip('c9', 0, 1)).rejects.toThrow(/Refused/)
    await expect(readReelClip('c1', 0, 999)).rejects.toThrow(/Refused/)
    await expect(readReelClip('c1', -1, 2)).rejects.toThrow(/Refused/)
    await expect(readReelClip('c1', 0, 0)).rejects.toThrow(/Refused/)
    await expect(readReelClip('c1', 0.5, 2)).rejects.toThrow(/Refused/)
    await expect(readReelClip({ not: 'a string' }, 0, 1)).rejects.toThrow(/Refused/)
  })

  it('forgets the clips of an earlier plan once a plan is refused', async () => {
    await importReelPlanFromPath(writePlan())
    await expect(readReelClip('c1', 0, 1)).resolves.toBeInstanceOf(ArrayBuffer)
    const bad = path.join(dir, 'bad.json')
    writeFileSync(bad, '{not json')
    await importReelPlanFromPath(bad)
    await expect(readReelClip('c1', 0, 1)).rejects.toThrow(/Refused/)
  })

  it('refuses a piece when the clip shrank on disk since the plan was checked', async () => {
    await importReelPlanFromPath(writePlan())
    writeFileSync(path.join(dir, 'IMG_4410.MOV'), Buffer.from('by'))
    await expect(readReelClip('c1', 0, 'bytes of c1'.length)).rejects.toThrow(/the clip changed on disk/)
    // The changed clip is let go: even a range inside its new size is refused now.
    await expect(readReelClip('c1', 0, 1)).rejects.toThrow(/not a clip of the reel plan/)
    // The clip that did not change still reads.
    expect(await bytes('c2', 0, 'bytes of c2'.length)).toBe('bytes of c2')
  })

  it('lets a clip go once its last piece is read, and every clip when the next import starts', async () => {
    await importReelPlanFromPath(writePlan())
    expect(await bytes('c1', 0, 5)).toBe('bytes')
    expect(await bytes('c1', 5, 6)).toBe(' of c1')
    await expect(readReelClip('c1', 0, 1)).rejects.toThrow(/Refused/)
    await expect(readReelClip('c2', 0, 1)).resolves.toBeInstanceOf(ArrayBuffer)
    // A dismissed dialog is the next import too.
    h.answer = { canceled: true, filePaths: [] }
    expect(await importReelPlan(null)).toEqual({ status: 'cancelled' })
    await expect(readReelClip('c2', 0, 1)).rejects.toThrow(/Refused/)
  })

  it('serves only the clips of the newest plan', async () => {
    await importReelPlanFromPath(writePlan())
    const second = writePlan((p) => {
      p.clips = p.clips.slice(0, 1)
      p.timeline = p.timeline.filter((s: { clip: string }) => s.clip === 'c1')
    })
    expect((await importReelPlanFromPath(second)).status).toBe('plan')
    await expect(readReelClip('c2', 0, 1)).rejects.toThrow(/Refused/)
    await expect(readReelClip('c1', 0, 1)).resolves.toBeInstanceOf(ArrayBuffer)
  })
})

describe('the gym reel: a clip he picks, and overlay cards', () => {
  /** A real file in this test's folder, by name. */
  const real = (name: string, bytes = `bytes of ${name}`): string => {
    const p = path.join(dir, name)
    writeFileSync(p, Buffer.from(bytes))
    return p
  }
  /** One "ask" clip and the overlays given. */
  function gymPlan(overlays: { path: string; at: number; dur: number }[]): string {
    return writePlan((p) => {
      p.duration = 33
      p.clips = [{ id: 'clip', path: 'ask' }]
      p.timeline = [{ clip: 'clip', src_in: 0, src_out: 33, at: 0 }]
      p.titles = []
      p.captions = []
      p.overlays = overlays
    })
  }

  it('opens a video dialog for an "ask" clip and uses the file he picks', async () => {
    const picked = real('IMG_9.MOV', 'picked clip')
    h.answer = { canceled: false, filePaths: [gymPlan([])] }
    h.then = [{ canceled: false, filePaths: [picked] }]
    const r = await importReelPlan(null)
    expect(r.status).toBe('plan')
    if (r.status !== 'plan') return
    expect(r.plan.clips[0].path).toBe(picked)
    expect(r.files).toEqual([{ id: 'clip', name: 'IMG_9.MOV', size: 11, mime: 'video/quicktime', chosen: true }])
    const ask = h.asked[1] as { title: string; filters: { extensions: string[] }[] }
    expect(ask.title).toBe('Pick the video for this reel')
    expect(ask.filters[0].extensions).toEqual(expect.arrayContaining(['mp4', 'mov', 'm4v']))
    expect(ask.filters[0].extensions).not.toContain('json')
    expect(Buffer.from(await readReelClip('clip', 0, 11)).toString()).toBe('picked clip')
  })

  it('a dismissed clip dialog cancels the import, and nothing can be read', async () => {
    h.answer = { canceled: false, filePaths: [gymPlan([])] }
    h.then = [{ canceled: true, filePaths: [] }]
    expect(await importReelPlan(null)).toEqual({ status: 'cancelled' })
    await expect(readReelClip('clip', 0, 1)).rejects.toThrow(/Refused/)
  })

  it('refuses a picked file that is not a video the editor takes', async () => {
    h.answer = { canceled: false, filePaths: [gymPlan([])] }
    h.then = [{ canceled: false, filePaths: [real('notes.txt')] }]
    const r = await importReelPlan(null)
    expect(r.status).toBe('refused')
    if (r.status === 'refused') expect(r.problems[0]).toMatch(/not a video file/)
  })

  it('asks nothing for a plan the validator refuses', async () => {
    h.answer = { canceled: false, filePaths: [writePlan((p) => ((p.clips[0].path = 'ask'), (p.version = 9)))] }
    expect((await importReelPlan(null)).status).toBe('refused')
    expect(h.asked).toHaveLength(1)
  })

  it('hands back every overlay card and serves its bytes', async () => {
    const c1 = real('card1.png', 'png one')
    const c2 = real('card2.PNG', 'png two!')
    h.answer = { canceled: false, filePaths: [gymPlan([{ path: c1, at: 0, dur: 4 }, { path: c2, at: 4, dur: 29 }])] }
    h.then = [{ canceled: false, filePaths: [real('IMG_9.MOV')] }]
    const r = await importReelPlan(null)
    expect(r.status).toBe('plan')
    if (r.status !== 'plan') return
    expect(r.overlays).toEqual([
      { id: 'overlay-0', name: 'card1.png', size: 7, mime: 'image/png' },
      { id: 'overlay-1', name: 'card2.PNG', size: 8, mime: 'image/png' },
    ])
    expect(Buffer.from(await readReelClip('overlay-1', 0, 8)).toString()).toBe('png two!')
  })

  it('gives an overlay an id no clip of the plan has', async () => {
    const card = real('card1.png')
    const file = writePlan((p) => {
      p.clips[0].id = 'overlay-0'
      p.timeline = p.timeline.map((s: { clip: string }) => (s.clip === 'c1' ? { ...s, clip: 'overlay-0' } : s))
      p.overlays = [{ path: card.replace(/\\/g, '/'), at: 0, dur: 1 }]
    })
    const r = await importReelPlanFromPath(file)
    expect(r.status).toBe('plan')
    if (r.status !== 'plan') return
    expect(r.overlays[0].id).not.toBe('overlay-0')
    expect(r.files.map((f) => f.id)).not.toContain(r.overlays[0].id)
  })

  it('refuses the WHOLE plan for a missing card, and names every missing card and clip', async () => {
    const file = writePlan((p) => {
      p.clips[1].path = path.join(dir, 'gone.MOV')
      p.overlays = [
        { path: path.join(dir, 'missing1.png'), at: 0, dur: 1 },
        { path: real('here.png'), at: 1, dur: 1 },
        { path: path.join(dir, 'missing2.png'), at: 2, dur: 1 },
      ]
    })
    const r = await importReelPlanFromPath(file)
    expect(r.status).toBe('refused')
    if (r.status !== 'refused') return
    expect(r.problems).toHaveLength(3)
    expect(r.problems[0]).toMatch(/^clips\[1\]: the clip is missing/)
    expect(r.problems[1]).toMatch(/^overlays\[0\]: the overlay is missing: .*missing1\.png/)
    expect(r.problems[2]).toMatch(/^overlays\[2\]: the overlay is missing: .*missing2\.png/)
    await expect(readReelClip('c1', 0, 1)).rejects.toThrow(/Refused/)
  })

  it('refuses a card on a share without looking at it', async () => {
    const r = await importReelPlanFromPath(writePlan((p) => (p.overlays = [{ path: '\\\\host\\share\\card.png', at: 0, dur: 1 }])))
    expect(r.status).toBe('refused')
    if (r.status === 'refused') expect(r.problems).toEqual(['overlays[0]: the path must be a full path on a drive, not \\\\host\\share\\card.png'])
  })

  it('a plan without overlays hands back an empty list', async () => {
    const r = await importReelPlanFromPath(writePlan())
    expect(r.status === 'plan' && r.overlays).toEqual([])
  })
})
