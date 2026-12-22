// A reel plan in main: the dialog, the read, the check, and the clips on disk. Real
// files in a throwaway folder; only the file dialog is faked.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

const {
  cancelReelPlanWaiting,
  fillReelPlanDropped,
  importReelPlan,
  importReelPlanDropped,
  importReelPlanFromPath,
  isLocalFullPath,
  readReelClip,
  reelPlanWaiting,
} = await import('./reelPlanFile')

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

describe('what a reel is called', () => {
  it("is the maker's own name for it when the plan has one", async () => {
    const file = writePlan((p) => (p.source.reel = '  20261217-dirty-bulk '))
    expect(await importReelPlanFromPath(file)).toMatchObject({ status: 'plan', name: '20261217-dirty-bulk' })
  })

  it('is the folder of a reel-plan.json without one, whatever else the plan says', async () => {
    for (const reel of [undefined, '', '   ', 7]) {
      const file = writePlan((p) => (p.source.reel = reel))
      expect(await importReelPlanFromPath(file)).toMatchObject({ status: 'plan', name: path.basename(dir) })
    }
    const file = writePlan((p) => delete p.source)
    expect(await importReelPlanFromPath(file)).toMatchObject({ status: 'plan', name: path.basename(dir) })
  })

  it('is the name of a plan file called anything else', async () => {
    const other = path.join(dir, 'squat-day.json')
    writeFileSync(other, readFileSync(writePlan(), 'utf8'))
    expect(await importReelPlanFromPath(other)).toMatchObject({ status: 'plan', name: 'squat-day' })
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

  it('a reel with texts takes several videos from the dialog, in name order, one for each text at most', async () => {
    const card = (n: number) => ({ path: real(`card${n}.png`), at: n * 4, dur: 4 })
    const ten = real('IMG_10.MOV', 'ten')
    const nine = real('IMG_9.MOV', 'nine')
    const eleven = real('IMG_11.MOV', 'eleven')
    h.answer = { canceled: false, filePaths: [gymPlan([card(0), card(1)])] }
    h.then = [{ canceled: false, filePaths: [ten, eleven, nine] }]
    const r = await importReelPlan(null)
    const ask = h.asked[1] as { title: string; properties: string[] }
    expect(ask.title).toBe('Pick the videos for this reel, one or more')
    expect(ask.properties).toContain('multiSelections')
    expect(r.status).toBe('plan')
    if (r.status !== 'plan') return
    expect(r.plan.clips).toEqual([
      { id: 'clip', path: nine },
      { id: 'clip-2', path: ten },
    ])
    expect(r.files.map((f) => [f.id, f.name, f.chosen])).toEqual([
      ['clip', 'IMG_9.MOV', true],
      ['clip-2', 'IMG_10.MOV', true],
    ])
    expect(r.unused).toEqual(['IMG_11.MOV'])
    // Main hands them over; which text each plays behind is the page's work.
    expect(r.plan.timeline).toEqual([{ clip: 'clip', src_in: 0, src_out: 33, at: 0 }])
    expect(Buffer.from(await readReelClip('clip-2', 0, 3)).toString()).toBe('ten')
    await expect(readReelClip('clip-3', 0, 1)).rejects.toThrow(/Refused/)
  })

  it('a reel dropped with several videos takes them all, and refuses the whole reel when one is gone', async () => {
    const cards = [0, 1, 2, 3].map((n) => ({ path: real(`card${n}.png`), at: n * 4, dur: 4 }))
    const plan = gymPlan(cards)
    const three = [real('c.mp4'), real('a.mp4'), real('b.mp4')]
    const r = await importReelPlanDropped([plan, ...three])
    expect(r.status === 'plan' && r.plan.clips.map((c) => path.basename(c.path))).toEqual(['a.mp4', 'b.mp4', 'c.mp4'])
    expect(r.status === 'plan' && r.unused).toBeUndefined()
    // Dropped alone it waits for one video, and the next drop may bring several.
    expect(await importReelPlanDropped([plan])).toMatchObject({ status: 'waiting', clips: 1 })
    expect(await fillReelPlanDropped([three[0], path.join(dir, 'gone.mp4')])).toMatchObject({ status: 'refused', waiting: true })
    const filled = await fillReelPlanDropped([three[2], three[1]])
    expect(filled.status === 'plan' && filled.files.map((f) => f.name)).toEqual(['a.mp4', 'b.mp4'])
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

describe('a reel plan dragged onto the window', () => {
  const real = (name: string, bytes = `bytes of ${name}`): string => {
    const p = path.join(dir, name)
    writeFileSync(p, Buffer.from(bytes))
    return p
  }
  /** A plan with `asks` clips left as "ask", one shot each. */
  function askPlan(asks: number): string {
    let fixtureClips: string[] = []
    const file = writePlan((p) => {
      fixtureClips = p.clips.map((c: { path: string }) => c.path)
      p.duration = 10
      p.clips = Array.from({ length: asks }, (_, i) => ({ id: `clip${i + 1}`, path: 'ask' }))
      p.timeline = p.clips.map((c: { id: string }, i: number) => ({ clip: c.id, src_in: 0, src_out: 2, at: i * 2 }))
      p.titles = []
      p.captions = []
    })
    // The folder holds the plan and nothing else, as the gym reel maker leaves it
    // before he adds his clip.
    for (const c of fixtureClips) rmSync(c, { force: true })
    return file
  }

  it('fills the "ask" clip with the video dropped with it, and opens no dialog', async () => {
    const video = real('IMG_1.MOV', 'the clip')
    const r = await importReelPlanDropped([askPlan(1), video])
    expect(r.status).toBe('plan')
    if (r.status !== 'plan') return
    expect(r.plan.clips[0].path).toBe(video)
    expect(r.files[0]).toMatchObject({ id: 'clip1', name: 'IMG_1.MOV', chosen: true })
    expect(h.asked).toHaveLength(0)
    expect(Buffer.from(await readReelClip('clip1', 0, 8)).toString()).toBe('the clip')
  })

  it('fills several clips in name order, clip2 before clip10, and leaves extra videos out', async () => {
    const ten = real('clip10.mp4')
    const two = real('clip2.mp4')
    const one = real('clip1.mp4')
    const r = await importReelPlanDropped([askPlan(2), ten, two, one])
    expect(r.status).toBe('plan')
    if (r.status !== 'plan') return
    expect(r.plan.clips.map((c) => path.basename(c.path))).toEqual(['clip1.mp4', 'clip2.mp4'])
    // Left out, and said so: he is told which.
    expect(r.unused).toEqual(['clip10.mp4'])
  })

  it('takes only videos on a drive from a drop: no shares, no other files', async () => {
    const r = await importReelPlanDropped([askPlan(1), '\\\\host\\share\\a.mp4', real('notes.txt'), 'relative.mp4', 42])
    expect(r).toEqual({ status: 'waiting', fileName: 'reel-plan.json', name: path.basename(dir), clips: 1 })
  })

  it('a plan dropped without its clip waits, and the next videos dropped fill it', async () => {
    const plan = askPlan(1)
    expect(await importReelPlanDropped([plan])).toEqual({
      status: 'waiting',
      fileName: 'reel-plan.json',
      name: path.basename(dir),
      clips: 1,
    })
    expect(reelPlanWaiting()).toBe(true)
    await expect(readReelClip('clip1', 0, 1)).rejects.toThrow(/Refused/)
    const r = await fillReelPlanDropped([real('later.mp4')])
    expect(r.status).toBe('plan')
    if (r.status === 'plan') expect(path.basename(r.plan.clips[0].path)).toBe('later.mp4')
    // The page has not built the reel yet, and it may not manage to: it ends the wait itself.
    expect(reelPlanWaiting()).toBe(true)
    cancelReelPlanWaiting()
    expect(reelPlanWaiting()).toBe(false)
  })

  it('a reel the page could not build is filled again by the same clip, or by another', async () => {
    await importReelPlanDropped([askPlan(1)])
    const clip = real('IMG_1.MOV')
    expect((await fillReelPlanDropped([clip])).status).toBe('plan')
    const again = await fillReelPlanDropped([clip])
    expect(again.status === 'plan' && again.plan.clips[0].path).toBe(clip)
    const other = await fillReelPlanDropped([real('IMG_2.MOV')])
    expect(other.status === 'plan' && path.basename(other.plan.clips[0].path)).toBe('IMG_2.MOV')
  })

  it('a clip that is gone is refused and the plan goes on waiting; a plan that is gone waits for nothing', async () => {
    const plan = askPlan(1)
    await importReelPlanDropped([plan])
    expect(await fillReelPlanDropped([path.join(dir, 'gone.mp4')])).toMatchObject({ status: 'refused', waiting: true })
    expect(reelPlanWaiting()).toBe(true)
    rmSync(plan)
    const r = await fillReelPlanDropped([real('here.mp4')])
    expect(r).toEqual({ status: 'refused', problems: [`The reel plan could not be read: ${plan}`] })
    expect(reelPlanWaiting()).toBe(false)
  })

  it('keeps waiting while drops bring too few videos, counts down, and keeps what each drop gave', async () => {
    expect(await importReelPlanDropped([askPlan(3), real('c.mp4')])).toMatchObject({ status: 'waiting', clips: 2 })
    expect(await fillReelPlanDropped([real('a.mp4')])).toMatchObject({ status: 'waiting', clips: 1 })
    expect(reelPlanWaiting()).toBe(true)
    const r = await fillReelPlanDropped([real('b.mp4')])
    expect(r.status).toBe('plan')
    // In the order they were dropped.
    if (r.status === 'plan') expect(r.plan.clips.map((c) => path.basename(c.path))).toEqual(['c.mp4', 'a.mp4', 'b.mp4'])
  })

  it('a clip an earlier drop gave does not fill a second place when it is dropped again', async () => {
    const one = real('clip1.mp4')
    expect(await importReelPlanDropped([askPlan(2), one])).toMatchObject({ status: 'waiting', clips: 1 })
    expect(await fillReelPlanDropped([one.toUpperCase()])).toMatchObject({ status: 'waiting', clips: 1 })
    const r = await fillReelPlanDropped([one, real('clip2.mp4')])
    expect(r.status).toBe('plan')
    if (r.status !== 'plan') return
    expect(r.plan.clips.map((c) => path.basename(c.path))).toEqual(['clip1.mp4', 'clip2.mp4'])
    expect(r.unused).toBeUndefined()
  })

  it('videos with no plan waiting are refused, never imported as a plan', async () => {
    cancelReelPlanWaiting()
    const r = await fillReelPlanDropped([real('a.mp4')])
    expect(r.status).toBe('refused')
  })

  it('the Import reel plan button, and Cancel, let a waiting plan go', async () => {
    await importReelPlanDropped([askPlan(1)])
    h.answer = { canceled: true, filePaths: [] }
    await importReelPlan(null)
    expect(reelPlanWaiting()).toBe(false)
    await importReelPlanDropped([askPlan(1)])
    cancelReelPlanWaiting()
    expect((await fillReelPlanDropped([real('a.mp4')])).status).toBe('refused')
  })

  it('a dropped plan with real clip paths uses them and ignores the videos beside it', async () => {
    const r = await importReelPlanDropped([writePlan(), real('other.mp4')])
    expect(r.status).toBe('plan')
    if (r.status !== 'plan') return
    expect(r.files.map((f) => f.id)).toEqual(['c1', 'c2', 'c3'])
    expect(r.files.some((f) => f.chosen)).toBe(false)
    expect(r.unused).toEqual(['other.mp4'])
  })

  it('a video the plan names by its path never fills the "ask" clip beside it', async () => {
    writePlan((p) => {
      p.clips = [p.clips[0], { id: 'me', path: 'ask' }]
      p.timeline = [
        { clip: 'c1', src_in: 0, src_out: 2, at: 0 },
        { clip: 'me', src_in: 0, src_out: 2, at: 2 },
      ]
    })
    // The folder also holds the fixture's other two clips, which this plan does not name.
    rmSync(path.join(dir, 'IMG_4411.MOV'))
    rmSync(path.join(dir, 'IMG_4412.MP4'))
    expect(await importReelPlanDropped([dir])).toMatchObject({ status: 'waiting', clips: 1 })
    real('IMG_9000.MOV')
    const r = await importReelPlanDropped([dir])
    expect(r.status).toBe('plan')
    if (r.status !== 'plan') return
    expect(r.plan.clips.map((c) => path.basename(c.path))).toEqual(['IMG_4410.MOV', 'IMG_9000.MOV'])
    // It is in the reel, so it is not called unused either.
    expect(r.unused).toBeUndefined()
  })

  it('a drop that names no plan path is refused', async () => {
    expect((await importReelPlanDropped([''])).status).toBe('refused')
    expect((await importReelPlanDropped(undefined)).status).toBe('refused')
  })

  it('a dragged reel folder brings its reel-plan.json and the video he put in it', async () => {
    askPlan(1)
    const clip = real('IMG_7.MOV', 'in the folder')
    const r = await importReelPlanDropped([dir])
    expect(r.status).toBe('plan')
    if (r.status !== 'plan') return
    expect(r.plan.clips[0].path).toBe(clip)
    expect(Buffer.from(await readReelClip('clip1', 0, 13)).toString()).toBe('in the folder')
  })

  it('finds the clip in a folder inside the reel folder too, and is not fooled by a plan in it', async () => {
    askPlan(1)
    mkdirSync(path.join(dir, 'clips'))
    writeFileSync(path.join(dir, 'clips', 'take1.mp4'), 'take')
    writeFileSync(path.join(dir, 'clips', 'reel-plan.json'), '{}')
    const r = await importReelPlanDropped([dir])
    expect(r.status).toBe('plan')
    if (r.status === 'plan') expect(path.basename(r.plan.clips[0].path)).toBe('take1.mp4')
  })

  it('a reel folder with no clip yet waits for one, like a plan dropped alone', async () => {
    askPlan(1)
    expect(await importReelPlanDropped([dir])).toEqual({
      status: 'waiting',
      fileName: 'reel-plan.json',
      name: path.basename(dir),
      clips: 1,
    })
  })

  it("never takes the maker's own preview or reel video for his clip, however it arrives", async () => {
    const plan = askPlan(1)
    const preview = real('preview.mp4')
    const reel = real('REEL.MP4')
    // The folder alone, the folder with its own files, and the files without the folder.
    for (const drop of [[dir], [dir, plan, preview, reel], [plan, preview, reel]]) {
      expect(await importReelPlanDropped(drop)).toMatchObject({ status: 'waiting', clips: 1 })
    }
    // Dropped later, on the plan that waits.
    expect(await fillReelPlanDropped([preview])).toMatchObject({ status: 'waiting', clips: 1 })
    expect(await fillReelPlanDropped([dir])).toMatchObject({ status: 'waiting', clips: 1 })
    // His clip wins although its name sorts after both, and they are not called unused.
    const clip = real('VID_1.mp4')
    const r = await importReelPlanDropped([dir])
    expect(r.status).toBe('plan')
    if (r.status !== 'plan') return
    expect(r.plan.clips[0].path).toBe(clip)
    expect(r.unused).toBeUndefined()
  })

  it('leaves out the preview of another reel one folder down', async () => {
    askPlan(1)
    mkdirSync(path.join(dir, 'old'), { recursive: true })
    writeFileSync(path.join(dir, 'old', 'reel-plan.json'), '{}')
    writeFileSync(path.join(dir, 'old', 'preview.mp4'), 'x')
    expect(await importReelPlanDropped([dir])).toMatchObject({ status: 'waiting', clips: 1 })
  })

  it('takes a clip of his called preview from any other folder', async () => {
    const elsewhere = mkdtempSync(path.join(root, 'phone-'))
    const his = path.join(elsewhere, 'preview.mp4')
    writeFileSync(his, 'his own')
    const r = await importReelPlanDropped([askPlan(1), his])
    expect(r.status === 'plan' && r.plan.clips[0].path).toBe(his)
  })

  /** A reel folder of its own inside this test's folder: a one clip plan and the files named. */
  function reelFolder(name: string, files: string[]): string {
    const text = readFileSync(askPlan(1), 'utf8')
    const at = path.join(dir, name)
    mkdirSync(at)
    writeFileSync(path.join(at, 'reel-plan.json'), text)
    for (const f of files) writeFileSync(path.join(at, f), `bytes of ${f}`)
    return at
  }

  it('several reels in one drop: the first with its own clip, and how many were left', async () => {
    const a = reelFolder('a', ['IMG_0009.MOV'])
    const b = reelFolder('b', ['IMG_0004.MOV'])
    const r = await importReelPlanDropped([a, b])
    expect(r.status).toBe('plan')
    if (r.status !== 'plan') return
    expect(r.name).toBe('a')
    expect(r.plan.clips[0].path).toBe(path.join(a, 'IMG_0009.MOV'))
    expect(r.otherPlans).toBe(1)
    // The other reel's clip is that reel's, not a leftover of this one.
    expect(r.unused).toBeUndefined()
  })

  it("the first of several reels waits for its own clip, and never takes the other reel's", async () => {
    const drop = [reelFolder('a', []), reelFolder('b', ['IMG_0004.MOV'])]
    expect(await importReelPlanDropped(drop)).toMatchObject({ status: 'waiting', name: 'a', clips: 1, otherPlans: 1 })
    // A clip dropped beside the folders is in neither of them, so it is for the first.
    const r = await importReelPlanDropped([...drop, real('loose.mp4')])
    expect(r.status === 'plan' && path.basename(r.plan.clips[0].path)).toBe('loose.mp4')
  })

  it('a folder with no reel-plan.json is not a reel', async () => {
    const empty = mkdtempSync(path.join(root, 'no-plan-'))
    writeFileSync(path.join(empty, 'a.mp4'), 'x')
    expect(await importReelPlanDropped([empty])).toEqual({ status: 'refused', problems: ['That drop held no reel plan.'] })
  })

  it('a folder and its own files dropped together count each file once', async () => {
    const plan = askPlan(1)
    const clip = real('IMG_8.MOV')
    const r = await importReelPlanDropped([dir, plan, clip])
    expect(r.status).toBe('plan')
    if (r.status === 'plan') expect(r.files).toHaveLength(1)
  })

  it('takes the file named reel-plan.json over another .json in the drop', async () => {
    const plan = askPlan(1)
    const other = real('notes.json', '{"not":"a plan"}')
    const r = await importReelPlanDropped([other, plan, real('IMG_9.MOV')])
    expect(r.status).toBe('plan')
  })

  it('a .json not named reel-plan.json is never read as a plan', async () => {
    const notes = real('notes.json', '{"not":"a plan"}')
    expect(await importReelPlanDropped([notes])).toEqual({ status: 'refused', problems: ['That drop held no reel plan.'] })
    const footage = mkdtempSync(path.join(root, 'footage-'))
    writeFileSync(path.join(footage, 'metadata.json'), '{}')
    writeFileSync(path.join(footage, 'IMG_1.MOV'), 'x')
    expect(await importReelPlanDropped([footage])).toEqual({ status: 'refused', problems: ['That drop held no reel plan.'] })
  })
})
