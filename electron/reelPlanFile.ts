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
// main opens itself, so the page still never names a file. Overlay PNGs the plan names
// are checked like clips (full path on a drive, really there, .png) and join the same
// read list, so the page can bring them in through the app's own import.
//
// This writes nothing. The project is built by the page and saved by the app's own
// save code.

import { open, readFile, stat } from 'node:fs/promises'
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

/** A video file he picks for a clip the plan left as "ask". Null when he dismissed it. */
async function clipPathFromDialog(win: BrowserWindow | null, clipId: string, askedCount: number): Promise<string | null> {
  const opts = {
    title: askedCount > 1 ? `Pick the video for clip "${clipId}"` : 'Pick the video for this reel',
    properties: ['openFile' as const],
    filters: [{ name: 'Video', extensions: Object.keys(CLIP_TYPES).map((e) => e.slice(1)) }],
  }
  const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
  if (res.canceled || !res.filePaths[0]) return null
  return res.filePaths[0]
}

const isAsk = (p: string): boolean => p.trim().toLowerCase() === REEL_PLAN_ASK

/**
 * Every "ask" clip of a checked plan, picked by him, as a copy of the plan with the
 * picked paths in place. CANCELLED when he dismissed one of the dialogs.
 */
async function askForClips(
  plan: ReelPlan,
  win: BrowserWindow | null,
): Promise<{ plan: ReelPlan; chosen: Set<string> } | typeof CANCELLED> {
  const asked = plan.clips.filter((c) => isAsk(c.path)).length
  const chosen = new Set<string>()
  if (asked === 0) return { plan, chosen }
  const clips: ReelPlan['clips'] = []
  for (const c of plan.clips) {
    if (!isAsk(c.path)) {
      clips.push(c)
      continue
    }
    const picked = await clipPathFromDialog(win, c.id, asked)
    if (picked === null) return CANCELLED
    chosen.add(c.id)
    clips.push({ ...c, path: picked })
  }
  return { plan: { ...plan, clips }, chosen }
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
  // Whatever an earlier plan approved is let go first, a dismissed dialog included.
  approved = new Map()
  const picked = await planPathFromDialog(win)
  if (picked === null) return { status: 'cancelled' }
  return checkPlanFile(picked, win)
}

/** The same read and check for a path already in hand. Tests only: no channel reaches this. */
export async function importReelPlanFromPath(planPath: string): Promise<ReelPlanImportResult> {
  approved = new Map()
  return checkPlanFile(planPath, null)
}

async function checkPlanFile(planPath: string, win: BrowserWindow | null): Promise<ReelPlanImportResult> {
  const refuse = (problems: string[]): ReelPlanImportResult => {
    approved = new Map()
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
  // Only a sound plan asks him for anything.
  const withClips = await askForClips(checked.plan, win)
  if (withClips === CANCELLED) {
    approved = new Map()
    return { status: 'cancelled' }
  }
  const { plan, chosen } = withClips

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
  if (problems.length > 0) return refuse(problems)

  approved = found
  return { status: 'plan', plan, fileName: path.basename(planPath), files, overlays }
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
