// A reel plan, in main: pick the .json, read it, check it, and make sure every clip it
// names is really on disk. ANY problem refuses the whole plan and nothing is half
// imported. A missing clip is named by its path.
//
// The page cannot read a path itself, so a plan that passes also becomes the ONLY set
// of files the page may ask main to stream back (readReelClip). Same stance as
// backup:read and project:read: main serves what it checked, it is never a general
// file reader. That is why the list is replaced on every import, holds only the clips
// of the last plan that passed, and only video extensions. A clip leaves the list once
// its last piece has been read, so a plan is readable once through and no longer.
//
// ⛔ THE PAGE NEVER NAMES THE PLAN FILE. The IPC import takes no argument: main opens
// the dialog and reads what he picked. A plan path the page could hand over was a way
// for page code to make main read any .json on his PC and approve the video files it
// named. importReelPlanFromPath is for tests and has no channel.
//
// A clip whose path is "ask" is picked by him in a second dialog, a video file dialog
// main opens itself, so the page still never names a file. A gym reel (one "ask" clip
// behind the whole reel) takes several videos at once: they become its clips, in name
// order, and the page lays them behind its texts (src/engine/clipsByText.ts). Overlay PNGs the plan names
// are checked like clips (full path on a drive, really there, .png) and join the same
// read list, so the page can bring them in through the app's own import.
//
// This writes nothing. The project is built by the page and saved by the app's own
// save code.

import type { Dirent } from 'node:fs'
import { open, readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { dialog, type BrowserWindow } from 'electron'
import type { ReelPlanClipFile, ReelPlanImportResult } from './ipc-types'
import { readChunk } from './readChunk'
import { parseReelPlan, REEL_PLAN_ASK, type ReelPlan } from './reelPlan'

/** A plan is a few KB. Anything near this is not one, and is never read whole. */
const MAX_PLAN_BYTES = 2 * 1024 * 1024
/** The most one read may ask for. The page asks for 8 MB. */
const MAX_READ_BYTES = 16 * 1024 * 1024

/** The video containers a clip may be, with the type the page probes it by. */
const CLIP_TYPES: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.mts': 'video/mp2t',
  '.m2ts': 'video/mp2t',
  '.3gp': 'video/3gpp',
}

interface Approved {
  path: string
  size: number
}
/** Clip id (or overlay id) to file, for the last plan that passed. */
let approved = new Map<string, Approved>()

/** He dismissed a dialog: the import stops, nothing is approved. */
const CANCELLED = Symbol('cancelled')

/** The video files he picks in a dialog, one or `many`. Null when he dismissed it. */
async function clipPathsFromDialog(win: BrowserWindow | null, title: string, many: boolean): Promise<string[] | null> {
  const opts = {
    title,
    properties: many ? ['openFile' as const, 'multiSelections' as const] : ['openFile' as const],
    filters: [{ name: 'Video', extensions: Object.keys(CLIP_TYPES).map((e) => e.slice(1)) }],
  }
  const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
  if (res.canceled || !res.filePaths[0]) return null
  return many ? res.filePaths : res.filePaths.slice(0, 1)
}

const isAsk = (p: string): boolean => p.trim().toLowerCase() === REEL_PLAN_ASK

/**
 * Where the clips of "ask" come from: a dialog per clip (the Import reel plan
 * button), or the videos he dragged onto the window, in name order.
 */
type ClipSource = { kind: 'dialog'; win: BrowserWindow | null } | { kind: 'dropped'; paths: readonly string[] }

/** A dropped plan still needs `waiting` more videos: it waits for the next drop, and keeps `got`. */
interface Waiting {
  waiting: number
  got: string[]
}

/**
 * How many videos a plan with one open clip takes: one for every text on screen, because a
 * clip changes with a text. The page lays one behind every two texts and keeps the rest in
 * the bin, to put behind any text. A plan of any other shape takes exactly the clips it asks
 * for: 0 here.
 */
function openClips(plan: ReelPlan): number {
  const [clip] = plan.clips
  if (plan.clips.length !== 1 || !clip || !isAsk(clip.path) || plan.timeline.length !== 1) return 0
  return Math.max(1, (plan.overlays?.length ?? 0) + plan.titles.length)
}

/** One file however its path is written: full, and in one case, as Windows sees it. */
const pathKey = (p: string): string => path.resolve(p).toLowerCase()
const folderKey = (p: string): string => path.dirname(pathKey(p))

/**
 * Every "ask" clip of a checked plan, filled from `source`, as a copy of the plan with
 * the paths in place. CANCELLED when he dismissed a dialog; Waiting when the drop
 * did not bring enough videos. `unused` is the videos left over. A video the
 * plan already names by its path is spoken for: it never fills an "ask" clip.
 *
 * A gym reel (openClips) takes every video he gave it, up to one for each text: the first
 * keeps the plan's clip id, the others are added behind it as clips of their own.
 */
async function askForClips(
  plan: ReelPlan,
  source: ClipSource,
): Promise<{ plan: ReelPlan; chosen: Set<string>; unused: string[] } | typeof CANCELLED | Waiting> {
  const asked = plan.clips.filter((c) => isAsk(c.path)).length
  const chosen = new Set<string>()
  const named = new Set(plan.clips.filter((c) => !isAsk(c.path)).map((c) => pathKey(c.path)))
  const free = source.kind === 'dropped' ? source.paths.filter((p) => !named.has(pathKey(p))) : []
  if (asked === 0) return { plan, chosen, unused: free }
  if (source.kind === 'dropped' && free.length < asked) return { waiting: asked - free.length, got: free }
  const room = openClips(plan)
  if (room > 0) {
    const title = room > 1 ? 'Pick the videos for this reel, one or more' : 'Pick the video for this reel'
    const picked = source.kind === 'dialog' ? await clipPathsFromDialog(source.win, title, room > 1) : free
    if (picked === null) return CANCELLED
    const his = source.kind === 'dialog' ? [...picked].sort(byName) : picked
    const { id } = plan.clips[0]
    const clips = his.slice(0, room).map((p, i) => ({ id: i === 0 ? id : `${id}-${i + 1}`, path: p }))
    return { plan: { ...plan, clips }, chosen: new Set(clips.map((c) => c.id)), unused: his.slice(room) }
  }
  const clips: ReelPlan['clips'] = []
  let next = 0
  for (const c of plan.clips) {
    if (!isAsk(c.path)) {
      clips.push(c)
      continue
    }
    let picked = free[next]
    if (source.kind === 'dialog') {
      const title = asked > 1 ? `Pick the video for clip "${c.id}"` : 'Pick the video for this reel'
      const answer = await clipPathsFromDialog(source.win, title, false)
      if (answer === null) return CANCELLED
      picked = answer[0]!
    } else next++
    chosen.add(c.id)
    clips.push({ ...c, path: picked })
  }
  return { plan: { ...plan, clips }, chosen, unused: free.slice(asked) }
}

/** Name order as Explorer shows it: clip2 before clip10. */
const byName = (a: string, b: string): number =>
  path.basename(a).localeCompare(path.basename(b), undefined, { numeric: true, sensitivity: 'base' })
const isVideoPath = (p: string): boolean => CLIP_TYPES[path.extname(p).toLowerCase()] !== undefined
/** What a reel folder names its plan, as the gym reel maker writes it. */
const PLAN_NAME = 'reel-plan.json'
/**
 * The videos the gym reel maker writes beside its plan: reel.* and preview.*. They are
 * pictures of the reel, never the clip for it (the maker skips the same two names).
 */
const isMakerVideo = (p: string): boolean => /^(reel|preview)$/i.test(path.basename(p, path.extname(p)))

/** What a reel is called: the maker's own name for it, else the folder of its reel-plan.json, else the file. */
function planName(plan: ReelPlan, planPath: string): string {
  // The check lets a plan leave source out.
  const reel = plan.source?.reel
  const own = typeof reel === 'string' ? reel.replace(/\s+/g, ' ').trim().slice(0, 80).trim() : ''
  if (own !== '') return own
  // A plan at the top of a drive has no folder to be called by.
  const folder = path.basename(path.dirname(path.resolve(planPath)))
  if (path.basename(planPath).toLowerCase() === PLAN_NAME && folder !== '') return folder
  return path.basename(planPath).replace(/\.json$/i, '').trim() || 'Reel plan'
}

/** The files of a folder and of the folders in it, one level down: what a reel folder holds. */
async function filesIn(dir: string): Promise<string[]> {
  const out: string[] = []
  const list = async (d: string, depth: number): Promise<void> => {
    let names: Dirent[]
    try {
      names = await readdir(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const n of names) {
      const full = path.join(d, n.name)
      if (n.isFile()) out.push(full)
      else if (n.isDirectory() && depth < 1) await list(full, depth + 1)
    }
  }
  await list(dir, 0)
  return out
}

/**
 * Sort what he dropped: the plans (a file named reel-plan.json, dropped or at the top
 * of a dropped reel folder; any other .json is not a reel plan) and the videos (dropped ones, and the ones in a dropped reel folder) in
 * name order. Only paths on a drive are looked at; anything else is left out unseen.
 *
 * ⛔ THE MAKER'S OWN VIDEO IS NEVER HIS CLIP. Every reel folder holds the maker's
 * preview.mp4, which filled the "ask" clip, so the reel was built from its own preview.
 * It is left out at the end, so it goes however its path arrived: from the folder,
 * dropped by itself, or dropped later on a plan that waits (`waitingPlanPath`).
 */
async function sortDrop(paths: unknown, waitingPlanPath?: string): Promise<{ plans: string[]; videos: string[] }> {
  const plans: string[] = []
  const videos: string[] = []
  // Plans one folder down are never used, but the maker's preview sits beside them too.
  const nested: string[] = []
  const seen = new Set<string>()
  const add = (list: string[], p: string): void => {
    const key = pathKey(p)
    if (seen.has(key)) return
    seen.add(key)
    list.push(p)
  }
  if (!Array.isArray(paths)) return { plans, videos }
  for (const p of paths) {
    if (typeof p !== 'string' || !isLocalFullPath(p)) continue
    let isDir = false
    try {
      isDir = (await stat(p)).isDirectory()
    } catch {
      // Gone: a missing plan or clip is named by the check that follows.
    }
    if (isDir) {
      const inside = await filesIn(p)
      const plan = inside.find((f) => path.dirname(f) === path.resolve(p) && path.basename(f).toLowerCase() === PLAN_NAME)
      if (plan) add(plans, plan)
      nested.push(...inside.filter((f) => path.basename(f).toLowerCase() === PLAN_NAME))
      for (const f of inside.filter(isVideoPath)) add(videos, f)
    } else if (path.basename(p).toLowerCase() === PLAN_NAME) {
      add(plans, p)
    } else if (isVideoPath(p)) {
      add(videos, p)
    }
  }
  const reelFolders = new Set([...plans, ...nested, ...(waitingPlanPath === undefined ? [] : [waitingPlanPath])].map(folderKey))
  const his = videos.filter((v) => !(isMakerVideo(v) && reelFolders.has(folderKey(v))))
  return { plans, videos: his.sort(byName) }
}

/**
 * The videos for the first plan of a drop that held several: the ones in its own folder,
 * then the ones that are in no plan's folder. Another reel's clip is never used.
 */
function videosOfFirst(plans: readonly string[], videos: readonly string[]): string[] {
  const folders = plans.map(folderKey)
  const own: string[] = []
  const loose: string[] = []
  for (const v of videos) {
    const at = folderKey(v) + path.sep
    // The nearest reel folder around it, when one reel folder sits inside another.
    const around = folders
      .filter((f) => at.startsWith(f.endsWith(path.sep) ? f : f + path.sep))
      .sort((a, b) => b.length - a.length)[0]
    if (around === undefined) loose.push(v)
    else if (around === folders[0]) own.push(v)
  }
  return [...own, ...loose]
}

/**
 * The plan a drop brought that is still waiting for its clips, by its path, with the
 * videos earlier drops already gave it (in the order they came).
 *
 * ⛔ A FILL THAT PASSES DOES NOT END THE WAIT. The page can still fail to build the reel
 * (captions running in the open edit, a clip that will not import), and a plan let go
 * here sent the next drop of the clip into the open edit instead. The page ends the
 * wait itself, with cancelReelPlanWaiting, once the reel is built.
 */
let waitingPlan: { planPath: string; got: string[] } | null = null

/** Whether a dropped plan is waiting for its clip (the page mirrors it in a toast). */
export function reelPlanWaiting(): boolean {
  return waitingPlan !== null
}

/** An id for overlay `i` that no clip of the plan uses, so one read list holds both. */
function overlayId(i: number, clipIds: ReadonlySet<string>): string {
  let id = `overlay-${i}`
  while (clipIds.has(id)) id = `_${id}`
  return id
}

async function planPathFromDialog(win: BrowserWindow | null): Promise<string | null> {
  const opts = {
    title: 'Import reel plan',
    properties: ['openFile' as const],
    filters: [{ name: 'Reel plan', extensions: ['json'] }],
  }
  const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
  if (res.canceled || !res.filePaths[0]) return null
  return res.filePaths[0]
}

/**
 * A full path on a drive: `C:\clips\a.mp4` or `C:/clips/a.mp4`. Never a share or a
 * device path (`\\host\share\a.mp4`, `\\?\C:\a.mp4`, `\\.\C:\a.mp4`). path.isAbsolute
 * takes all of those, and a stat on a share makes Windows send his sign-in hash to
 * that host. Nothing in a plan is touched until its path passes this.
 */
export function isLocalFullPath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) && !/^[\\/]{2}/.test(p)
}

/**
 * Open the dialog for a plan, then read and check what he picked. There is no way to
 * hand this a path: the page cannot name the plan file.
 */
export async function importReelPlan(win: BrowserWindow | null): Promise<ReelPlanImportResult> {
  // Whatever an earlier plan approved is let go first, a dismissed dialog included,
  // and so is a dropped plan that was waiting for its clip.
  approved = new Map()
  waitingPlan = null
  const picked = await planPathFromDialog(win)
  if (picked === null) return { status: 'cancelled' }
  return checkPlanFile(picked, { kind: 'dialog', win })
}

/** The same read and check for a path already in hand. Tests only: no channel reaches this. */
export async function importReelPlanFromPath(planPath: string): Promise<ReelPlanImportResult> {
  approved = new Map()
  waitingPlan = null
  return checkPlanFile(planPath, { kind: 'dialog', win: null })
}

/**
 * A plan he dragged onto the window, with any videos he dragged with it. A dragged
 * reel folder counts as its reel-plan.json and the videos in it (and in the folders
 * in it).
 *
 * ⛔ The paths come from the preload, which takes them from the dropped File objects
 * themselves (webUtils.getPathForFile). Page code cannot name a path here: a File it
 * makes up has no path, and the page has no other way to this channel. So the stance
 * above holds: main reads only a file HE picked, by dialog or by drag.
 *
 * The videos fill the plan's "ask" clips in name order (a gym reel takes them all, one for
 * each text at most). A plan that needs more than the drop brought waits: the next drop of videos fills it (fillReelPlanDropped). A drop
 * of several plans uses the first, and says how many it left.
 */
export async function importReelPlanDropped(paths: unknown): Promise<ReelPlanImportResult> {
  approved = new Map()
  waitingPlan = null
  const { plans, videos } = await sortDrop(paths)
  if (plans.length === 0) return { status: 'refused', problems: ['That drop held no reel plan.'] }
  if (plans.length === 1) return checkPlanFile(plans[0], { kind: 'dropped', paths: videos })
  const answer = await checkPlanFile(plans[0], { kind: 'dropped', paths: videosOfFirst(plans, videos) })
  return answer.status === 'cancelled' ? answer : { ...answer, otherPlans: plans.length - 1 }
}

/**
 * Videos dropped while a dropped plan waits for its clip: the plan is checked again with
 * them. A video an earlier drop already gave it does not count twice.
 */
export async function fillReelPlanDropped(paths: unknown): Promise<ReelPlanImportResult> {
  const waiting = waitingPlan
  if (waiting === null) return { status: 'refused', problems: ['No reel plan is waiting for a clip.'] }
  approved = new Map()
  const { videos } = await sortDrop(paths, waiting.planPath)
  const have = new Set(waiting.got.map(pathKey))
  return checkPlanFile(waiting.planPath, {
    kind: 'dropped',
    paths: [...waiting.got, ...videos.filter((v) => !have.has(pathKey(v)))],
  })
}

/** The waiting plan is let go: he cancelled it, or its reel is built. */
export function cancelReelPlanWaiting(): void {
  waitingPlan = null
}

async function checkPlanFile(planPath: string, source: ClipSource): Promise<ReelPlanImportResult> {
  // A plan that cannot be read, or is not sound, waits for nothing.
  const refuse = (problems: string[]): ReelPlanImportResult => {
    approved = new Map()
    waitingPlan = null
    return { status: 'refused', problems }
  }

  if (path.extname(planPath).toLowerCase() !== '.json' || !isLocalFullPath(planPath)) {
    return refuse(['A reel plan is a .json file, given by its full path on a drive.'])
  }
  let text: string
  try {
    const info = await stat(planPath)
    if (!info.isFile()) return refuse([`The reel plan is not a file: ${planPath}`])
    if (info.size > MAX_PLAN_BYTES) return refuse(['That file is too big to be a reel plan.'])
    text = await readFile(planPath, 'utf8')
  } catch {
    return refuse([`The reel plan could not be read: ${planPath}`])
  }

  const checked = parseReelPlan(text)
  if (!checked.ok) return refuse(checked.problems)
  const name = planName(checked.plan, planPath)
  // Only a sound plan asks him for anything.
  const withClips = await askForClips(checked.plan, source)
  if (withClips === CANCELLED) {
    approved = new Map()
    return { status: 'cancelled' }
  }
  if ('waiting' in withClips) {
    approved = new Map()
    waitingPlan = { planPath, got: withClips.got }
    return { status: 'waiting', fileName: path.basename(planPath), name, clips: withClips.waiting }
  }
  const { plan, chosen, unused } = withClips

  // Every clip must be a video file that is really there. All of them are checked, so
  // one pass names every missing file.
  const problems: string[] = []
  const found = new Map<string, Approved>()
  const files: ReelPlanClipFile[] = []
  for (let i = 0; i < plan.clips.length; i++) {
    const clip = plan.clips[i]
    const at = `clips[${i}]`
    if (!isLocalFullPath(clip.path)) {
      problems.push(`${at}: the path must be a full path on a drive, not ${clip.path}`)
      continue
    }
    const mime = CLIP_TYPES[path.extname(clip.path).toLowerCase()]
    if (mime === undefined) {
      problems.push(`${at}: not a video file the editor takes: ${clip.path}`)
      continue
    }
    try {
      const info = await stat(clip.path)
      if (!info.isFile()) {
        problems.push(`${at}: not a file: ${clip.path}`)
        continue
      }
      found.set(clip.id, { path: clip.path, size: info.size })
      files.push({
        id: clip.id,
        name: path.basename(clip.path),
        size: info.size,
        mime,
        ...(chosen.has(clip.id) ? { chosen: true } : {}),
      })
    } catch {
      problems.push(`${at}: the clip is missing: ${clip.path}`)
    }
  }

  // Every overlay must be a .png that is really there, checked the same way.
  const clipIds = new Set(plan.clips.map((c) => c.id))
  const overlays: ReelPlanClipFile[] = []
  for (const [i, o] of (plan.overlays ?? []).entries()) {
    const at = `overlays[${i}]`
    if (!isLocalFullPath(o.path)) {
      problems.push(`${at}: the path must be a full path on a drive, not ${o.path}`)
      continue
    }
    if (path.extname(o.path).toLowerCase() !== '.png') {
      problems.push(`${at}: an overlay must be a .png file: ${o.path}`)
      continue
    }
    try {
      const info = await stat(o.path)
      if (!info.isFile()) {
        problems.push(`${at}: not a file: ${o.path}`)
        continue
      }
      const id = overlayId(i, clipIds)
      found.set(id, { path: o.path, size: info.size })
      overlays.push({ id, name: path.basename(o.path), size: info.size, mime: 'image/png' })
    } catch {
      problems.push(`${at}: the overlay is missing: ${o.path}`)
    }
  }
  if (problems.length > 0) {
    // A plan these videos were to fill goes on waiting: a file is wrong, not the plan.
    return waitingPlan === null ? refuse(problems) : { status: 'refused', problems, waiting: true }
  }

  approved = found
  return {
    status: 'plan',
    plan,
    fileName: path.basename(planPath),
    name,
    files,
    overlays,
    ...(unused.length > 0 ? { unused: unused.map((p) => path.basename(p)) } : {}),
  }
}

/**
 * One slice of a clip of the plan that passed. Throws for anything else: an id the last
 * plan did not name, or a range that is not inside the file.
 */
export async function readReelClip(clipId: unknown, offset: unknown, length: unknown): Promise<ArrayBuffer> {
  // Plan clip ids are never empty, so '' finds nothing.
  const id = typeof clipId === 'string' ? clipId : ''
  const clip = approved.get(id)
  if (!clip) throw new Error('Refused: not a clip of the reel plan')
  if (
    typeof offset !== 'number' ||
    typeof length !== 'number' ||
    !Number.isInteger(offset) ||
    !Number.isInteger(length) ||
    offset < 0 ||
    length <= 0 ||
    length > MAX_READ_BYTES ||
    offset + length > clip.size
  ) {
    throw new Error('Refused: that range is not inside the clip')
  }
  const handle = await open(clip.path, 'r')
  try {
    const piece = await readChunk(handle, offset, length)
    // A clip that shrank since the plan was checked comes back short, and a short piece
    // would be taken for the clip. The clip is let go too: a changed file is not read again.
    if (piece.byteLength !== length) {
      if (approved.get(id) === clip) approved.delete(id)
      throw new Error('Refused: the clip changed on disk')
    }
    // The last piece is the clip's last read. Only the entry this call found goes, never
    // one a newer plan put under the same id while the read was on its way.
    if (offset + length === clip.size && approved.get(id) === clip) approved.delete(id)
    return piece
  } finally {
    await handle.close().catch(() => undefined)
  }
}
