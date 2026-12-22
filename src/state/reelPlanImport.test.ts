// "Import reel plan..." on the page: all of it or none of it. A clip that will not come
// in must leave the open edit as it was, no project behind, and nothing for him to Undo.
// The file dialog and the clip files are faked (window.api), and so are the app's media
// import and its saves; the tabs, the store and the mapper are the real ones.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReelPlanImportResult } from '../../electron/ipc-types'
import type { ReelPlan } from '../../electron/reelPlan'
import { newProject, type MediaAsset, type Project } from '../engine/types'

const saved = new Map<string, Project>()
interface Shown {
  message: string
  kind?: string
  action?: unknown
}
const toasts: Shown[] = []
interface ShownOptions {
  durationMs?: number
  replaceKey?: string
  onClose?: () => void
}
/** The keyed toasts still on screen (the waiting one), with how they were shown. */
const up = new Map<string, Shown & { opts: ShownOptions }>()
const h = vi.hoisted(() => ({
  importFiles: vi.fn<(files: File[], opts?: unknown) => Promise<string[]>>(),
}))

vi.mock('./toasts', () => ({
  useToasts: {
    getState: () => ({
      show: (message: string, kind?: string, action?: unknown, opts?: ShownOptions) => {
        toasts.push({ message, kind, action })
        if (opts?.replaceKey) up.set(opts.replaceKey, { message, kind, action, opts })
      },
      dismissKey: (key: string) => {
        up.delete(key)
      },
    }),
  },
}))
vi.mock('./playbackControl', () => ({ pausePlayback: () => {} }))
const room = vi.hoisted(() => ({ session: null as object | null }))
vi.mock('../collab/collabControl', () => ({ useCollab: { getState: () => ({ session: room.session }) } }))
vi.mock('./transcribeActions', () => ({ useTranscribe: { getState: () => ({ status: 'idle' }) } }))
vi.mock('./voiceRecorder', () => ({
  useRecorder: { getState: () => ({ recording: false, pendingTake: null, keeping: false }) },
}))
// The app's media import: its progress store is real (a switch reads it), the import is ours.
vi.mock('./mediaActions', async () => {
  const { create } = await import('zustand')
  return {
    importFiles: h.importFiles,
    useImportProgress: create(() => ({ total: 0, done: 0, name: '', step: '', frac: 0 })),
  }
})
vi.mock('./persistence', () => ({
  saveSettled: vi.fn(async () => {
    const p = useStore.getState().project
    saved.set(p.id, p)
  }),
  loadProjectById: vi.fn(async (id: string) => saved.get(id) ?? null),
  rememberOpenProject: vi.fn(async () => {}),
  settleAfterLoad: vi.fn(),
  saveProject: vi.fn(async (p: Project) => {
    saved.set(p.id, p)
  }),
  deleteProject: vi.fn(async (id: string) => {
    const p = saved.get(id) ?? null
    saved.delete(id)
    return p
  }),
  dropUnusedBlobs: vi.fn(async () => 0),
  listProjects: vi.fn(async () => [...saved.values()].map((p) => ({ id: p.id, name: p.name, updatedAt: 0 }))),
}))

const { importReelPlan, importReelPlanDropped, fillReelPlanDropped, reelPlanIsWaiting, reelWaitingForDrop, resetReelPlanWaitingForTests } = await import(
  './reelPlanImport'
)
const { useStore } = await import('./store')
const { useEditTabs, resetEditTabsForTests } = await import('./editTabs')
const { useImportProgress } = await import('./mediaActions')
const { deleteProject, saveSettled } = await import('./persistence')

const here = path.dirname(fileURLToPath(import.meta.url))
const loadPlan = (): ReelPlan => JSON.parse(readFileSync(path.join(here, '..', '..', 'electron', 'fixtures', 'reel-plan.json'), 'utf8'))

/** What main answers for a plan that passed: the plan and one small file per clip. */
function planAnswer(): ReelPlanImportResult {
  const plan = loadPlan()
  return {
    status: 'plan',
    plan,
    fileName: 'reel-plan.json',
    name: 'reel-plan',
    files: plan.clips.map((c) => ({ id: c.id, name: `${c.id}.mp4`, size: 10, mime: 'video/mp4' })),
    overlays: [],
  }
}

/** The gym reel: one clip he picks ("ask"), one 33 s shot, and two full frame cards. */
function gymAnswer(): ReelPlanImportResult {
  const plan: ReelPlan = {
    ...loadPlan(),
    duration: 33,
    clips: [{ id: 'clip', path: 'D:/picked/IMG_1.MOV' }],
    timeline: [{ clip: 'clip', src_in: 0, src_out: 33, at: 0 }],
    titles: [],
    captions: [],
    overlays: [
      { path: 'D:/cards/card1.png', at: 0, dur: 4 },
      { path: 'D:/cards/card2.png', at: 4, dur: 29 },
    ],
  }
  return {
    status: 'plan',
    plan,
    fileName: 'reel-plan.json',
    name: 'reel-plan',
    files: [{ id: 'clip', name: 'IMG_1.MOV', size: 10, mime: 'video/quicktime', chosen: true }],
    overlays: [
      { id: 'overlay-0', name: 'card1.png', size: 10, mime: 'image/png' },
      { id: 'overlay-1', name: 'card2.png', size: 10, mime: 'image/png' },
    ],
  }
}

/** The desktop shell's two calls the import makes. */
function shell(answer: () => Promise<ReelPlanImportResult> = async () => planAnswer()) {
  const api = {
    reelPlanImport: vi.fn(answer),
    reelPlanReadClip: vi.fn(async (_id: string, _offset: number, length: number) => new ArrayBuffer(length)),
    reelPlanImportDrop: vi.fn<(files: File[]) => Promise<ReelPlanImportResult>>(async () => answer()),
    reelPlanFillDrop: vi.fn<(files: File[]) => Promise<ReelPlanImportResult>>(async () => answer()),
    reelPlanCancelWait: vi.fn(async () => {}),
  }
  // setTimeout is the one window call a tab switch makes when it wakes a sleeping edit.
  vi.stubGlobal('window', { api, setTimeout: () => 0 })
  return api
}

/** The edit that was open when the media import was asked to run: the project the import made. */
const openWhenImporting = { id: '' }

/** The app's media import, finishing with `count` of the clips stored in the open edit. */
function bringIn(count: number): void {
  h.importFiles.mockImplementation(async (files) => {
    const live = useStore.getState().project
    openWhenImporting.id = live.id
    const made = files.slice(0, count).map(
      (f, i): MediaAsset => ({
        id: `a${i}`,
        name: f.name,
        kind: 'video',
        blobKey: `blob/a${i}`,
        durationS: 30,
        width: 1080,
        height: 1920,
        hasAudio: true,
        hasVideo: true,
      }),
    )
    useStore.setState({ project: { ...live, assets: { ...live.assets, ...Object.fromEntries(made.map((a) => [a.id, a])) } } })
    // Like the real import, it clears the progress it set when it is done.
    useImportProgress.setState({ total: 0, done: 0, name: '', step: '', frac: 0 })
    return made.map((a) => a.id)
  })
}

let before: Project
beforeEach(() => {
  resetReelPlanWaitingForTests()
  toasts.length = 0
  up.clear()
  saved.clear()
  h.importFiles.mockReset()
  openWhenImporting.id = ''
  vi.mocked(deleteProject).mockClear()
  resetEditTabsForTests()
  useImportProgress.setState({ total: 0, done: 0, name: '', step: '', frac: 0 })
  before = newProject('Current')
  useStore.getState().setProject(before)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** Every project that exists anywhere: stored, open, or sitting in the tab strip. */
const everywhere = (): string[] =>
  [...new Set([...saved.keys(), useStore.getState().project.id, ...useEditTabs.getState().tabs.map((t) => t.id)])].sort()

/** What a half built import must leave behind: nothing but the edit he was in. */
function expectNothingLeft(createdId: string): void {
  expect(useStore.getState().project.id).toBe(before.id)
  expect(useStore.getState().project).toEqual(before)
  expect(everywhere()).toEqual([before.id])
  expect(useEditTabs.getState().tabs.some((t) => t.id === createdId)).toBe(false)
  // Deleted outright, with its media: not the delete that offers an Undo.
  expect(deleteProject).toHaveBeenCalledTimes(1)
  expect(deleteProject).toHaveBeenCalledWith(createdId, { keepBytes: false })
  expect(toasts.some((t) => t.action !== undefined)).toBe(false)
  expect(toasts.some((t) => /deleted|undo/i.test(t.message))).toBe(false)
  expect(toasts.some((t) => t.kind === 'success')).toBe(false)
}

describe('a reel plan that cannot be finished leaves nothing behind', () => {
  it('a clip that did not come in: the open edit is untouched, no project is left, no Undo, no success toast', async () => {
    const api = shell()
    // One clip of the three does not come in (importFiles says which, in its own toast).
    bringIn(2)

    await importReelPlan()

    expect(api.reelPlanReadClip).toHaveBeenCalledTimes(3)
    const createdId = openWhenImporting.id
    expect(createdId).not.toBe('')
    expect(createdId).not.toBe(before.id)
    expectNothingLeft(createdId)
    expect(toasts.map((t) => t.message)).toEqual(['A clip of the reel plan could not be imported, so no project was made'])
    expect(toasts[0].kind).toBe('danger')
  })

  it('a clip that cannot be read from disk: the same, and the media import is never asked', async () => {
    const api = shell()
    let createdId = ''
    api.reelPlanReadClip.mockImplementation(async (id, _offset, length) => {
      createdId = useStore.getState().project.id
      if (id === 'c2') throw new Error('Refused: the clip changed on disk')
      return new ArrayBuffer(length)
    })

    await importReelPlan()

    expect(h.importFiles).not.toHaveBeenCalled()
    expect(createdId).not.toBe(before.id)
    expectNothingLeft(createdId)
    expect(toasts.map((t) => t.message)).toEqual(['The reel plan could not be imported, so no project was made'])
    expect(toasts[0].kind).toBe('danger')
    // The reading progress is not left on screen.
    expect(useImportProgress.getState().total).toBe(0)
  })

  it('does not delete the open edit when the way back is refused, and says it is still open', async () => {
    shell()
    let createdId = ''
    h.importFiles.mockImplementation(async () => {
      createdId = useStore.getState().project.id
      // Media still landing in this edit: a switch away is refused until it ends.
      useImportProgress.setState({ total: 1, done: 0, name: 'x', step: 'Reading', frac: 0 })
      return []
    })

    await importReelPlan()

    expect(useStore.getState().project.id).toBe(createdId)
    expect(deleteProject).not.toHaveBeenCalled()
    expect(toasts.at(-1)).toEqual({
      message: 'A clip of the reel plan could not be imported, and the half built project is still open',
      kind: 'danger',
      action: undefined,
    })
    expect(toasts.some((t) => t.kind === 'success')).toBe(false)
  })

  it('a project that will not delete: back in his edit, its tab gone, and says it may remain in Projects', async () => {
    shell()
    bringIn(2)
    vi.mocked(deleteProject).mockRejectedValueOnce(new Error('the disk said no'))

    await importReelPlan()

    const createdId = openWhenImporting.id
    expect(useStore.getState().project.id).toBe(before.id)
    expect(useEditTabs.getState().tabs.some((t) => t.id === createdId)).toBe(false)
    expect(deleteProject).toHaveBeenCalledWith(createdId, { keepBytes: false })
    expect(toasts.map((t) => t.message)).toEqual([
      'A clip of the reel plan could not be imported. A half built project may remain in Projects',
    ])
    expect(toasts[0].kind).toBe('danger')
  })

  it('a build that throws: the same as a clip that did not come in', async () => {
    shell()
    // The ids come back but no media lands in the edit, so the mapper finds none.
    h.importFiles.mockImplementation(async (files) => {
      openWhenImporting.id = useStore.getState().project.id
      useImportProgress.setState({ total: 0, done: 0, name: '', step: '', frac: 0 })
      return files.map((_f, i) => `missing${i}`)
    })

    await importReelPlan()

    expectNothingLeft(openWhenImporting.id)
    expect(toasts.map((t) => t.message)).toEqual(['The reel plan could not be imported, so no project was made'])
    expect(toasts[0].kind).toBe('danger')
  })
})

describe('a reel plan that finishes', () => {
  it('keeps the new project, and says it is built only after the build, once', async () => {
    shell()
    bringIn(3)

    await importReelPlan()

    const open = useStore.getState().project
    expect(open.id).not.toBe(before.id)
    expect(open.name).toBe('reel-plan')
    expect(saved.has(open.id)).toBe(true)
    expect(saved.has(before.id)).toBe(true)
    expect(deleteProject).not.toHaveBeenCalled()
    // The media import is asked to stay quiet: no success toast of its own.
    expect(h.importFiles).toHaveBeenCalledWith(expect.any(Array), { quiet: true })
    expect(toasts).toEqual([{ message: 'Built “reel-plan” from the reel plan: 4 shots', kind: 'success', action: undefined }])
  })

  it('the gym reel: reads and imports the cards with the clip, loops the picked clip, lays the cards above it', async () => {
    const api = shell(async () => gymAnswer())
    // The picked clip is 10 s long; the cards come in as the last two files.
    h.importFiles.mockImplementation(async (files) => {
      const live = useStore.getState().project
      const made = files.map(
        (f, i): MediaAsset => ({
          id: `a${i}`,
          name: f.name,
          kind: f.type.startsWith('image/') ? 'image' : 'video',
          blobKey: `blob/a${i}`,
          durationS: f.type.startsWith('image/') ? 0 : 10,
          width: 1080,
          height: 1920,
          hasAudio: !f.type.startsWith('image/'),
          hasVideo: true,
        }),
      )
      useStore.setState({ project: { ...live, assets: { ...live.assets, ...Object.fromEntries(made.map((a) => [a.id, a])) } } })
      return made.map((a) => a.id)
    })

    await importReelPlan()

    expect(api.reelPlanReadClip.mock.calls.map((c) => c[0])).toEqual(['clip', 'overlay-0', 'overlay-1'])
    const files = h.importFiles.mock.calls[0][0]
    expect(files.map((f) => f.type)).toEqual(['video/quicktime', 'image/png', 'image/png'])
    const p = useStore.getState().project
    const seq = p.sequences[p.activeSequenceId]
    const [v1, v2] = seq.tracks.filter((t) => t.kind === 'video')
    // 33 s from a 10 s clip: three whole plays and 3 s of a fourth, back to back.
    expect(v1.clips.map((c) => [c.startS, c.outS - c.inS])).toEqual([
      [0, 10],
      [10, 10],
      [20, 10],
      [30, 3],
    ])
    expect(v2.clips.map((c) => [c.assetId, c.startS, c.outS - c.inS])).toEqual([
      ['a1', 0, 4],
      ['a2', 4, 29],
    ])
    expect(seq.durationS).toBeCloseTo(33, 6)
    expect(toasts).toEqual([
      { message: 'Built “reel-plan” from the reel plan: 1 shot and 2 cards', kind: 'success', action: undefined },
    ])
  })

  it('several clips: a new one every two texts, cut on the text, and he is told he can change them', async () => {
    const answer = gymAnswer()
    if (answer.status !== 'plan') throw new Error('fixture')
    const at = [0, 4, 6.5, 15, 20.5]
    answer.plan.clips = ['clip', 'clip-2', 'clip-3'].map((id) => ({ id, path: `D:/${id}.MOV` }))
    answer.plan.overlays = at.map((t, i) => ({ path: `D:/cards/card${i + 1}.png`, at: t, dur: (at[i + 1] ?? 33) - t }))
    answer.files = answer.plan.clips.map((c) => ({ id: c.id, name: `${c.id}.MOV`, size: 10, mime: 'video/quicktime', chosen: true }))
    answer.overlays = at.map((_, i) => ({ id: `overlay-${i}`, name: `card${i + 1}.png`, size: 10, mime: 'image/png' }))
    shell(async () => answer)
    h.importFiles.mockImplementation(async (files) => {
      const live = useStore.getState().project
      const made = files.map((f, i): MediaAsset => {
        const still = f.type.startsWith('image/')
        const id = `a${Object.keys(live.assets).length + i}`
        return { id, name: f.name, kind: still ? 'image' : 'video', blobKey: `blob/${id}`, durationS: still ? 0 : 60, width: 1080, height: 1920, hasAudio: !still, hasVideo: true }
      })
      useStore.setState({ project: { ...live, assets: { ...live.assets, ...Object.fromEntries(made.map((a) => [a.id, a])) } } })
      return made.map((a) => a.id)
    })

    await importReelPlan()

    const p = useStore.getState().project
    const seq = p.sequences[p.activeSequenceId]
    const v1 = seq.tracks.filter((t) => t.kind === 'video')[0]
    const a1 = seq.tracks.filter((t) => t.kind === 'audio')[0]
    const laid = v1.clips.map((c) => [p.assets[c.assetId]!.name, +c.startS.toFixed(3), +(c.outS - c.inS).toFixed(3)])
    expect(laid).toEqual([
      ['clip.MOV', 0, 6.5],
      ['clip-2.MOV', 6.5, 14],
      ['clip-3.MOV', 20.5, 12.5],
    ])
    expect(a1.clips.map((c) => c.linkId)).toEqual(v1.clips.map((c) => c.linkId))
    expect(seq.durationS).toBeCloseTo(33, 6)
    expect(toasts.at(-1)).toMatchObject({
      kind: 'success',
      message: 'Built “reel-plan”: 3 clips, a new one every 2 texts. Click a text to change the clip behind it',
    })
  })

  it('more clips than the texts need: they come in too, and he is told which are behind no text', async () => {
    const answer = gymAnswer()
    if (answer.status !== 'plan') throw new Error('fixture')
    const at = [0, 4, 6.5, 15, 20.5]
    answer.plan.clips = ['clip', 'clip-2', 'clip-3', 'clip-4', 'clip-5'].map((id) => ({ id, path: `D:/${id}.MOV` }))
    answer.plan.overlays = at.map((t, i) => ({ path: `D:/cards/card${i + 1}.png`, at: t, dur: (at[i + 1] ?? 33) - t }))
    answer.files = answer.plan.clips.map((c) => ({ id: c.id, name: `${c.id}.MOV`, size: 10, mime: 'video/quicktime', chosen: true }))
    answer.overlays = at.map((_, i) => ({ id: `overlay-${i}`, name: `card${i + 1}.png`, size: 10, mime: 'image/png' }))
    shell(async () => answer)
    h.importFiles.mockImplementation(async (files) => {
      const live = useStore.getState().project
      const made = files.map((f, i): MediaAsset => {
        const still = f.type.startsWith('image/')
        const id = `a${Object.keys(live.assets).length + i}`
        return { id, name: f.name, kind: still ? 'image' : 'video', blobKey: `blob/${id}`, durationS: still ? 0 : 60, width: 1080, height: 1920, hasAudio: !still, hasVideo: true }
      })
      useStore.setState({ project: { ...live, assets: { ...live.assets, ...Object.fromEntries(made.map((a) => [a.id, a])) } } })
      return made.map((a) => a.id)
    })

    await importReelPlan()

    expect(Object.values(useStore.getState().project.assets).filter((x) => x.kind === 'video')).toHaveLength(5)
    expect(toasts.at(-1)).toMatchObject({
      kind: 'success',
      message:
        'Built “reel-plan”: 3 clips, a new one every 2 texts. Click a text to change the clip behind it. 2 more videos are behind no text yet: clip-4.MOV, clip-5.MOV',
    })
  })

  it('a spare video that will not come in costs only itself: the reel is built without it', async () => {
    const answer = gymAnswer()
    if (answer.status !== 'plan') throw new Error('fixture')
    const at = [0, 4, 6.5, 15, 20.5]
    answer.plan.clips = ['clip', 'clip-2', 'clip-3', 'clip-4', 'clip-5'].map((id) => ({ id, path: `D:/${id}.MOV` }))
    answer.plan.overlays = at.map((t, i) => ({ path: `D:/cards/card${i + 1}.png`, at: t, dur: (at[i + 1] ?? 33) - t }))
    answer.files = answer.plan.clips.map((c) => ({ id: c.id, name: `${c.id}.MOV`, size: 10, mime: 'video/quicktime', chosen: true }))
    answer.overlays = at.map((_, i) => ({ id: `overlay-${i}`, name: `card${i + 1}.png`, size: 10, mime: 'image/png' }))
    shell(async () => answer)
    h.importFiles.mockImplementation(async (files) => {
      const live = useStore.getState().project
      // clip-3 is damaged: importFiles says so itself and gives no id for it.
      const good = files.filter((f) => f.name !== 'clip-3.MOV')
      const made = good.map((f, i): MediaAsset => {
        const still = f.type.startsWith('image/')
        const id = `a${Object.keys(live.assets).length + i}`
        return { id, name: f.name, kind: still ? 'image' : 'video', blobKey: `blob/${id}`, durationS: still ? 0 : 60, width: 1080, height: 1920, hasAudio: !still, hasVideo: true }
      })
      useStore.setState({ project: { ...live, assets: { ...live.assets, ...Object.fromEntries(made.map((a) => [a.id, a])) } } })
      return made.map((a) => a.id)
    })

    await importReelPlan()

    const p = useStore.getState().project
    const v1 = p.sequences[p.activeSequenceId].tracks.filter((t) => t.kind === 'video')[0]
    expect(v1.clips.map((c) => p.assets[c.assetId]!.name)).toEqual(['clip.MOV', 'clip-2.MOV', 'clip-4.MOV'])
    expect(toasts.at(-1)?.message).toBe(
      'Built “reel-plan”: 3 clips, a new one every 2 texts. Click a text to change the clip behind it. 1 more video is behind no text yet: clip-5.MOV',
    )
  })

  it('a save that fails after the build: the built edit stays open, nothing deleted, no "built" toast', async () => {
    shell()
    h.importFiles.mockImplementation(async (files) => {
      const live = useStore.getState().project
      openWhenImporting.id = live.id
      const made = files.map(
        (f, i): MediaAsset => ({
          id: `a${i}`,
          name: f.name,
          kind: 'video',
          blobKey: `blob/a${i}`,
          durationS: 30,
          width: 1080,
          height: 1920,
          hasAudio: true,
          hasVideo: true,
        }),
      )
      useStore.setState({ project: { ...live, assets: { ...live.assets, ...Object.fromEntries(made.map((a) => [a.id, a])) } } })
      useImportProgress.setState({ total: 0, done: 0, name: '', step: '', frac: 0 })
      // The next save is the one after the build.
      vi.mocked(saveSettled).mockRejectedValueOnce(new Error('the disk is full'))
      return made.map((a) => a.id)
    })

    await importReelPlan()

    const open = useStore.getState().project
    expect(open.id).toBe(openWhenImporting.id)
    expect(Object.values(open.sequences).some((s) => s.tracks.some((t) => t.clips.length > 0))).toBe(true)
    expect(deleteProject).not.toHaveBeenCalled()
    expect(toasts.map((t) => t.message)).toEqual(['Could not save this project. Staying here so nothing is lost'])
  })
})

describe('one import at a time', () => {
  it('a second call while one runs does nothing, and the next one after it is let in', async () => {
    let release: (r: ReelPlanImportResult) => void = () => {}
    const api = shell(() => new Promise<ReelPlanImportResult>((resolve) => (release = resolve)))

    const first = importReelPlan()
    await importReelPlan()
    expect(api.reelPlanImport).toHaveBeenCalledTimes(1)

    release({ status: 'cancelled' })
    await first
    expect(toasts).toEqual([])

    api.reelPlanImport.mockImplementation(async () => ({ status: 'cancelled' }))
    await importReelPlan()
    expect(api.reelPlanImport).toHaveBeenCalledTimes(2)
  })

  it('files dropped while one runs are not taken, and he is told', async () => {
    let release: (r: ReelPlanImportResult) => void = () => {}
    const api = shell(() => new Promise<ReelPlanImportResult>((resolve) => (release = resolve)))
    const first = importReelPlanDropped([new File(['{}'], 'reel-plan.json')])
    await importReelPlanDropped([new File(['{}'], 'reel-plan.json')])
    await fillReelPlanDropped([new File(['v'], 'IMG_1.MOV')])
    expect(api.reelPlanImportDrop).toHaveBeenCalledTimes(1)
    expect(api.reelPlanFillDrop).not.toHaveBeenCalled()
    const busy = 'Another reel is still being built. Drop this one again when it is done'
    expect(toasts.map((t) => t.message)).toEqual([busy, busy])
    release({ status: 'cancelled' })
    await first
  })

  it('a refused plan makes no project and says every problem', async () => {
    const api = shell(async () => ({ status: 'refused', problems: ['clips[1]: the file is missing'] }))
    await importReelPlan()
    expect(api.reelPlanReadClip).not.toHaveBeenCalled()
    expect(everywhere()).toEqual([before.id])
    expect(toasts).toHaveLength(1)
    expect(toasts[0].kind).toBe('danger')
    expect(toasts[0].message).toContain('clips[1]')
  })
})

describe('a reel plan dragged onto the window', () => {
  const waiting: ReelPlanImportResult = { status: 'waiting', fileName: 'reel-plan.json', name: 'reel-plan', clips: 1 }
  const WAIT = 'reel-plan-waiting'
  const planFile = () => new File(['{}'], 'reel-plan.json')
  const clipFile = () => new File(['v'], 'IMG_1.MOV')

  it('a plan that waits for its clip says so, makes no project, and the next videos fill it', async () => {
    const api = shell(async () => waiting)
    const plan = new File(['{}'], 'reel-plan.json')
    await importReelPlanDropped([plan])
    expect(api.reelPlanImportDrop).toHaveBeenCalledWith([plan])
    expect(reelPlanIsWaiting()).toBe(true)
    expect(everywhere()).toEqual([before.id])
    expect(toasts).toHaveLength(1)
    expect(toasts[0].message).toBe('“reel-plan” is ready. Drag your clip or clips for it onto the window')
    expect(toasts[0].action).toMatchObject({ label: 'Cancel' })

    // The clip he drags in next builds the reel.
    api.reelPlanFillDrop.mockImplementation(async () => planAnswer())
    bringIn(3)
    const clip = new File(['v'], 'IMG_1.MOV')
    await fillReelPlanDropped([clip])
    expect(api.reelPlanFillDrop).toHaveBeenCalledWith([clip])
    expect(reelPlanIsWaiting()).toBe(false)
    expect(toasts.at(-1)).toMatchObject({ kind: 'success', message: 'Built “reel-plan” from the reel plan: 4 shots' })
    // The wait is over here, in main and on screen.
    expect(api.reelPlanCancelWait).toHaveBeenCalledTimes(1)
    expect(up.has(WAIT)).toBe(false)
  })

  it('in a collab room a dropped clip is footage again, and the reel goes on waiting', async () => {
    shell(async () => waiting)
    await importReelPlanDropped([])
    expect(reelWaitingForDrop()).toBe('reel-plan')
    room.session = {}
    expect(reelWaitingForDrop()).toBeNull()
    expect(reelPlanIsWaiting()).toBe(true)
    room.session = null
    expect(reelWaitingForDrop()).toBe('reel-plan')
  })

  it('the waiting toast stays for a day, and closing it without Cancel lets the plan go too', async () => {
    const api = shell(async () => waiting)
    await importReelPlanDropped([planFile()])
    const toast = up.get(WAIT)
    expect(toast?.opts.durationMs).toBe(24 * 60 * 60 * 1000)
    toast?.opts.onClose?.()
    expect(reelPlanIsWaiting()).toBe(false)
    expect(up.has(WAIT)).toBe(false)
    expect(api.reelPlanCancelWait).toHaveBeenCalledTimes(1)
  })

  it('a clip dropped while the open edit cannot be left: the plan goes on waiting, and the next drop fills it', async () => {
    const api = shell(async () => waiting)
    await importReelPlanDropped([planFile()])
    api.reelPlanFillDrop.mockImplementation(async () => planAnswer())
    useImportProgress.setState({ total: 1, done: 0, name: 'x', step: 'Reading', frac: 0 })

    await fillReelPlanDropped([clipFile()])

    expect(useStore.getState().project.id).toBe(before.id)
    expect(reelPlanIsWaiting()).toBe(true)
    expect(api.reelPlanCancelWait).not.toHaveBeenCalled()
    // Why it did not go, and that it still waits.
    expect(toasts.some((t) => /still coming into this edit/.test(t.message))).toBe(true)
    expect(up.get(WAIT)?.message).toBe('“reel-plan” is ready. Drag your clip or clips for it onto the window')

    useImportProgress.setState({ total: 0, done: 0, name: '', step: '', frac: 0 })
    bringIn(3)
    await fillReelPlanDropped([clipFile()])
    expect(toasts.at(-1)).toMatchObject({ kind: 'success' })
    expect(reelPlanIsWaiting()).toBe(false)
    expect(up.has(WAIT)).toBe(false)
  })

  it('a clip that will not import leaves the plan waiting, and says so again', async () => {
    const api = shell(async () => waiting)
    await importReelPlanDropped([planFile()])
    api.reelPlanFillDrop.mockImplementation(async () => planAnswer())
    bringIn(2)
    await fillReelPlanDropped([clipFile()])
    expect(useStore.getState().project.id).toBe(before.id)
    expect(toasts.map((t) => t.message)).toContain('A clip of the reel plan could not be imported, so no project was made')
    expect(reelPlanIsWaiting()).toBe(true)
    expect(up.has(WAIT)).toBe(true)
  })

  it('a refused fill follows main: still waiting when a clip was wrong, over when the plan was', async () => {
    const api = shell(async () => waiting)
    await importReelPlanDropped([planFile()])
    api.reelPlanFillDrop.mockImplementation(async () => ({ status: 'refused', problems: ['gone'], waiting: true }))
    await fillReelPlanDropped([clipFile()])
    expect(reelPlanIsWaiting()).toBe(true)
    expect(up.has(WAIT)).toBe(true)
    api.reelPlanFillDrop.mockImplementation(async () => ({ status: 'refused', problems: ['no plan'] }))
    await fillReelPlanDropped([clipFile()])
    expect(reelPlanIsWaiting()).toBe(false)
    expect(up.has(WAIT)).toBe(false)
  })

  it('a drop that brought no new clip says so instead of looking ignored', async () => {
    shell(async () => waiting)
    await importReelPlanDropped([planFile()])
    await fillReelPlanDropped([new File(['v'], 'preview.mp4')])
    expect(toasts.map((t) => t.message)).toContain('That drop held no new clip for “reel-plan”, so it still waits')
    expect(reelPlanIsWaiting()).toBe(true)
    expect(up.has(WAIT)).toBe(true)
  })

  it('the Import reel plan button lets a waiting plan go, and its toast with it', async () => {
    const api = shell(async () => waiting)
    await importReelPlanDropped([planFile()])
    api.reelPlanImport.mockImplementation(async () => ({ status: 'cancelled' }))
    await importReelPlan()
    expect(reelPlanIsWaiting()).toBe(false)
    expect(up.has(WAIT)).toBe(false)
  })

  it('names the videos the plan had no place for', async () => {
    shell(async () => ({ ...planAnswer(), unused: ['IMG_2.MOV'] }) as ReelPlanImportResult)
    bringIn(3)
    await importReelPlanDropped([planFile()])
    expect(toasts.at(-1)).toMatchObject({
      kind: 'success',
      message: 'Built “reel-plan” from the reel plan: 4 shots. 1 other video was not used: IMG_2.MOV',
    })
  })

  it('names a few unused videos and counts the rest', async () => {
    shell(async () => ({ ...planAnswer(), unused: ['a.mp4', 'b.mp4', 'c.mp4', 'd.mp4', 'e.mp4'] }) as ReelPlanImportResult)
    bringIn(3)
    await importReelPlanDropped([planFile()])
    expect(toasts.at(-1)?.message).toBe(
      'Built “reel-plan” from the reel plan: 4 shots. 5 other videos were not used: a.mp4, b.mp4, c.mp4 and 2 more',
    )
  })

  it('says when a drop held more reels than the one it used', async () => {
    shell(async () => ({ ...waiting, otherPlans: 1 }) as ReelPlanImportResult)
    await importReelPlanDropped([planFile()])
    expect(toasts.map((t) => t.message)).toEqual([
      'Only the first reel in that drop was read. The other one was not, so drop it on its own',
      '“reel-plan” is ready. Drag your clip or clips for it onto the window',
    ])
  })

  it('wears the name main gives, on the project and in the toast', async () => {
    shell(async () => ({ ...planAnswer(), name: '20261217-dirty-bulk' }) as ReelPlanImportResult)
    bringIn(3)
    await importReelPlanDropped([planFile()])
    expect(useStore.getState().project.name).toBe('20261217-dirty-bulk')
    expect(toasts.at(-1)?.message).toBe('Built “20261217-dirty-bulk” from the reel plan: 4 shots')
  })

  it('counts the clips still needed when a plan needs more than one', async () => {
    shell(async () => ({ status: 'waiting', fileName: 'squat-day.json', name: 'squat-day', clips: 2 }))
    await importReelPlanDropped([new File(['{}'], 'squat-day.json')])
    expect(toasts[0].message).toBe('“squat-day” is ready. Drag 2 clips for it onto the window')
  })

  it('Cancel lets the waiting plan go, here and in main', async () => {
    const api = shell(async () => waiting)
    await importReelPlanDropped([new File(['{}'], 'reel-plan.json')])
    ;(toasts[0].action as { onClick: () => void }).onClick()
    expect(reelPlanIsWaiting()).toBe(false)
    expect(api.reelPlanCancelWait).toHaveBeenCalledTimes(1)
  })

  it('a plan dropped with its clip builds straight away', async () => {
    const api = shell(async () => gymAnswer())
    h.importFiles.mockImplementation(async (files) => {
      const live = useStore.getState().project
      const made = files.map(
        (f, i): MediaAsset => ({
          id: `d${i}`,
          name: f.name,
          kind: f.type.startsWith('image/') ? 'image' : 'video',
          blobKey: `blob/d${i}`,
          durationS: f.type.startsWith('image/') ? 0 : 40,
          width: 1080,
          height: 1920,
          hasAudio: false,
          hasVideo: true,
        }),
      )
      useStore.setState({ project: { ...live, assets: { ...live.assets, ...Object.fromEntries(made.map((a) => [a.id, a])) } } })
      return made.map((a) => a.id)
    })
    await importReelPlanDropped([new File(['{}'], 'reel-plan.json'), new File(['v'], 'IMG_1.MOV')])
    expect(api.reelPlanImportDrop).toHaveBeenCalledTimes(1)
    expect(reelPlanIsWaiting()).toBe(false)
    expect(toasts.at(-1)).toMatchObject({ kind: 'success', message: 'Built “reel-plan” from the reel plan: 1 shot and 2 cards' })
  })
})
