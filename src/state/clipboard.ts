// Clip clipboard (session-lifetime, in-memory). Copy/cut/paste/duplicate act
// on the current selection through the pure engine ops.

import {
  canPlace,
  clipDurationS,
  clipEndS,
  clipGroupIds,
  deleteGroup,
  duplicateClips,
  linkGroupIndex,
  moveGroup,
  pasteClips,
  serializeClips,
  unlockedClipIds,
  type ClipPayload,
  type PasteResult,
} from '../engine/timeline'
import { quantizeToFrame } from '../engine/timecode'
import { plural } from '../engine/plural'
import { activeSequence, type Id, type MediaAsset, type Project, type Sequence, type Track } from '../engine/types'
import { withClipsBehindNewTexts } from './clipBehindText'
import { PAIR_LOCKED_MESSAGE } from './clipEdits'
import { useContextMenu } from './contextMenu'
import { clickedPasteTrack, selectPasted } from './pasteTarget'
import { clipMarker, pasteNote } from './pasteRules'
import { updateActiveSequence, useStore } from './store'
import { useToasts } from './toasts'

let clipboard: ClipPayload[] = []
/**
 * The media records the copied clips point at, taken WITH them.
 *
 * ⛔ A PASTE INTO ANOTHER PROJECT USED TO DROP EVERY VIDEO AND AUDIO CLIP
 * WITHOUT A WORD. Measured 2026-10-01: a GYM clip and a title copied, mc night
 * opened, Ctrl+V, and only the title arrived. The clip was refused because its
 * media was not in that project, yet the bytes were right there: media keys are
 * shared across projects and a key another project still uses is never deleted
 * (persistence.ts deleteProject, blobSweep.ts). The record is all that was
 * missing, so the copy carries it and the paste brings it along.
 */
let clipboardAssets: Record<Id, MediaAsset> = {}

/** The records `payload` needs, read off the project it was copied from. */
function assetsFor(project: Project, payload: readonly ClipPayload[]): Record<Id, MediaAsset> {
  const out: Record<Id, MediaAsset> = {}
  for (const p of payload) {
    const a = project.assets[p.assetId]
    if (a) out[p.assetId] = a
  }
  return out
}
/** What the last clip copy wrote to the SYSTEM clipboard. See pasteRules.clipMarker. */
let systemMarker: string | null = null

/**
 * Tell the system clipboard that clips are now the newest thing he copied.
 *
 * Without it, a picture he copied an hour ago would still be sitting on the
 * system clipboard and would hijack the next Ctrl+V meant for these clips. Fire
 * and forget: the copy itself never waits on it.
 *
 * ⛔ A WRITE THE BROWSER REFUSES MUST NOT HAND CTRL+V TO AN OLD PICTURE. Then the
 * picture still on the clipboard says nothing about which came last, and the
 * clips he just copied here are the one copy known to be recent, so the next
 * paste takes them (markerLost). The full gate caught this on 2026-09-28: a page
 * with no clipboard permission, a picture left over from an earlier paste, and
 * Ctrl+V offered the picture instead of his clips.
 */
function markSystemClipboard(count: number): void {
  const text = clipMarker(count)
  systemMarker = text
  markerLost = false
  const lost = (): void => {
    if (systemMarker === text) markerLost = true
  }
  // Only a REFUSED write counts. A page with no clipboard at all can never write
  // a marker, and counting that would mean no picture could ever be pasted after
  // one clip copy.
  try {
    void navigator.clipboard?.writeText(text).catch(lost)
  } catch {
    lost()
  }
}

/** The last clip copy could not write its marker, so its clips win the next paste. */
let markerLost = false
export const clipMarkerLost = (): boolean => markerLost

/** The text the last clip copy put on the system clipboard, or null before any. */
export function clipMarkerOnSystemClipboard(): string | null {
  return systemMarker
}

/**
 * The ids to copy or duplicate: the selection, plus the SOUND of every picture
 * half in it.
 *
 * ⛔ A PICTURE COPIED WITHOUT ITS SOUND STILL PLAYED SOUND, HIDDEN INSIDE IT. One
 * click selects one half, so Ctrl+C, Ctrl+V on his gameplay copied the picture
 * alone; a lone picture is unlinked, and an unlinked picture plays its file's own
 * sound at 0 dB: not the -18 dB, the fades or the muted line he set on the A1
 * half, and with no audio clip anywhere to see or change it. Cut already takes
 * the whole pair. A sound copied on its own has nothing hidden in it and stays
 * alone, so a voice take never brings its picture along. Delete is untouched:
 * it is selection scoped on purpose (deleteScoped).
 */
function withPictureSound(seq: Sequence, ids: readonly Id[]): { ids: Id[]; sounds: number; brought: Set<Id> } {
  const out = [...ids]
  const have = new Set(ids)
  const brought = new Set<Id>()
  let sounds = 0
  // One pass over the clips and one link index. A group looked up per picture
  // (clipGroupIds, a findClip plus a scan of every clip) made Ctrl+A, Ctrl+C on
  // a long edit O(selection x clips).
  const kindOf = new Map<Id, Track['kind']>()
  const linkOf = new Map<Id, Id>()
  for (const t of seq.tracks) {
    for (const c of t.clips) {
      kindOf.set(c.id, t.kind)
      if (c.linkId) linkOf.set(c.id, c.linkId)
    }
  }
  const byLink = linkGroupIndex(seq)
  for (const id of ids) {
    if (kindOf.get(id) !== 'video') continue
    const link = linkOf.get(id)
    if (!link) continue
    let added = false
    for (const g of byLink.get(link) ?? []) {
      if (have.has(g) || kindOf.get(g) !== 'audio') continue
      have.add(g)
      out.push(g)
      brought.add(g)
      added = true
    }
    if (added) sounds += 1
  }
  return { ids: out, sounds, brought }
}

export function copySelection(): boolean {
  const s = useStore.getState()
  const seq = activeSequence(s.project)
  // Copy is the one verb with NO visible effect of its own, so it has to say so.
  // Otherwise the only way to find out whether it worked is to paste.
  if (s.ui.selection.length === 0) {
    useToasts.getState().show('Select a clip to copy', 'info')
    return false
  }
  const { ids, sounds, brought } = withPictureSound(seq, s.ui.selection)
  // The sounds it brought are marked, so a locked line of theirs never costs him
  // the picture he picked (pasteClips).
  const payload = serializeClips(seq, ids, brought)
  if (payload.length === 0) return false
  clipboard = payload
  clipboardAssets = assetsFor(s.project, payload)
  markSystemClipboard(payload.length)
  const n = payload.length - (ids.length - s.ui.selection.length)
  const tail = sounds === 0 ? '' : n === 1 ? ' and its sound' : ' and their sound'
  useToasts.getState().show(`Copied ${plural(n, 'clip')}${tail}`, 'info')
  return true
}

export function cutSelection(): void {
  const s = useStore.getState()
  const seq = activeSequence(s.project)
  // Expand each selected clip to its full link group and cut a group ONLY if
  // EVERY member is unlocked. deleteGroup removes the whole linked pair, so (a)
  // both halves must land on the clipboard or a cut+paste would lose the partner,
  // and (b) a group with any locked member is protected entirely: you can't cut
  // half a linked pair, and a lock must not be bypassed via the partner.
  const isLocked = (id: string): boolean =>
    seq.tracks.find((t) => t.clips.some((c) => c.id === id))?.locked ?? false
  // A Cut that quietly does nothing reads as a broken key, so it says why, the
  // way Copy and Delete do.
  if (s.ui.selection.length === 0) {
    useToasts.getState().show('Select a clip to cut', 'info')
    return
  }
  const ids: string[] = []
  const seen = new Set<string>()
  let heldByPartner = false
  for (const sel of s.ui.selection) {
    const group = clipGroupIds(seq, sel)
    if (group.some((id) => seen.has(id))) continue
    group.forEach((id) => seen.add(id))
    if (group.every((id) => !isLocked(id))) ids.push(...group)
    else if (!isLocked(sel)) heldByPartner = true
  }
  // The same words Shift+Delete and the drag use for a pair held by its partner.
  if (heldByPartner) useToasts.getState().show(PAIR_LOCKED_MESSAGE, 'info')
  if (ids.length === 0) {
    if (!heldByPartner) useToasts.getState().show('Those clips are on a locked track', 'danger')
    return
  }
  const payload = serializeClips(seq, ids)
  if (payload.length === 0) return
  clipboard = payload
  clipboardAssets = assetsFor(s.project, payload)
  markSystemClipboard(payload.length)
  updateActiveSequence('Cut clip(s)', (sq) => {
    let next = sq
    for (const id of ids) next = deleteGroup(next, id)
    return next
  })
  s.setUI({ selection: [] })
}

/**
 * Ctrl+V: the clipboard at the playhead, on the line he clicked last when he
 * clicked one (pasteTarget.ts), else each clip back on the line it came from.
 */
export function pasteAtPlayhead(): void {
  const { project, ui } = useStore.getState()
  const seq = activeSequence(project)
  const clicked = clickedPasteTrack(seq)
  // On the frame grid, like C and Q: a playhead paused by Space rests between
  // two frames, and a clip pasted THERE carried the fraction into every edit
  // after it (and C then refused the frames beside it).
  pasteClipboard(quantizeToFrame(ui.playheadS, seq.fps), clicked ? { trackIndex: seq.tracks.indexOf(clicked) } : undefined)
}

/** True when there is something to paste. */
export function hasClipboard(): boolean {
  return clipboard.length > 0
}

/**
 * Every asset id on the clip clipboard: the clips' own, and the media records
 * carried with them. A paste brings each one back, into any edit, so the spare
 * copy cleanup counts them as in use (spareCopySweep.ts).
 */
export function clipboardAssetIds(): Id[] {
  const ids = new Set<Id>()
  for (const p of clipboard) ids.add(p.assetId)
  for (const [key, a] of Object.entries(clipboardAssets)) {
    ids.add(key)
    ids.add(a.id)
  }
  return [...ids]
}

/**
 * Paste onto the track he right clicked, at the time he clicked. His words,
 * 2026-09-28: *"it pastes it where I clicked it. It doesn't just paste it
 * randomly."*
 */
export function pasteAt(trackIndex: number, atS: number): void {
  pasteClipboard(atS, { trackIndex })
}

function pasteClipboard(atS: number, target?: { trackIndex: number }): void {
  const s = useStore.getState()
  if (clipboard.length === 0) {
    useToasts.getState().show('Nothing to paste. Copy a clip first', 'info')
    return
  }
  // A clip whose media this project does not have brings the record it was
  // copied with (see `clipboardAssets`). Only a clip whose record is nowhere,
  // its media deleted before the copy, stays behind, and he is told how many.
  // pasteClips itself refuses locked destination tracks and reports how many it
  // turned away, so no lock guard here. A sound Copy brought along for its
  // picture goes on the next free line instead, and the note says so.
  // Title and adjustment clips carry no asset (assetId===''), keep them regardless.
  const brought: Record<Id, MediaAsset> = {}
  const payload = clipboard.filter((p) => {
    if (p.clip.title !== undefined || p.clip.adjustment === true || s.project.assets[p.assetId]) return true
    const record = clipboardAssets[p.assetId]
    if (record) brought[p.assetId] = record
    return !!record
  })
  const stranded = clipboard.length - payload.length
  const sayStranded = (): void =>
    useToasts
      .getState()
      .show(
        stranded === 1
          ? '1 clip needs media that is not on this computer, so it was left out'
          : `${stranded} clips need media that is not on this computer, so they were left out`,
        'danger',
      )
  if (payload.length === 0) {
    sayStranded()
    return
  }
  let pastedIds: string[] = []
  let blocked = 0
  // Written by the edit below. Typed by assertion so the read after it is not
  // narrowed to the null it started as.
  let result = null as PasteResult | null
  const aimed = target ? activeSequence(s.project).tracks[target.trackIndex] : undefined
  // ONE undo step for the clips and the records they brought, so undoing the
  // paste takes both back out together.
  useStore.getState().dispatch('Paste clip(s)', (p) => {
    const seq = activeSequence(p)
    // The records come first: a pasted picture fills this edit's frame from its
    // size (pasteClips), and the media it brought is not in p.assets yet.
    const assets = Object.keys(brought).length > 0 ? { ...brought, ...p.assets } : p.assets
    const r = pasteClips(seq, payload, atS, target, assets)
    pastedIds = r.newIds
    blocked = r.blockedByLock
    result = r
    if (r.seq === seq) return p
    return { ...p, assets, sequences: { ...p.sequences, [seq.id]: withClipsBehindNewTexts(seq, r.seq, assets, r.newIds) } }
  })
  if (pastedIds.length > 0) selectPasted(pastedIds)
  if (stranded > 0) sayStranded()
  // ⛔ NOTHING LANDS ON ANOTHER LINE WITHOUT A WORD. A clip whose spot was taken
  // goes to the next free line, which is right, and which he used to find out by
  // looking for it.
  const note =
    result && pastedIds.length > 0 ? pasteNote(activeSequence(useStore.getState().project), aimed, result) : null
  if (note) useToasts.getState().show(note, 'info')
  // A locked track refusing the paste is a decision he made, but a paste that
  // quietly does nothing reads as a broken keyboard shortcut.
  if (blocked > 0) {
    useToasts
      .getState()
      .show(blocked === 1 ? 'That clip belongs on a locked track' : `${blocked} clips belong on locked tracks`, 'danger')
  }
}

export function duplicateSelection(): void {
  const s = useStore.getState()
  // A duplicate lands on the clip's own track: a mutation, so locked filters out.
  const seq = activeSequence(s.project)
  const picked = unlockedClipIds(seq, s.ui.selection)
  if (picked.length === 0) return
  // The picture brings its sound, exactly as Copy does (withPictureSound). The
  // copy of what he picked butts against it; a J or L cut sound keeps its place
  // beside its picture, on the next free line when its own is taken.
  const { ids } = withPictureSound(seq, picked)
  let newIds: string[] = []
  let blocked = 0
  let result = null as PasteResult | null
  updateActiveSequence('Duplicate clip(s)', (sq) => {
    const r = duplicateClips(sq, ids, picked)
    newIds = r.newIds
    blocked = r.blockedByLock
    result = r
    return withClipsBehindNewTexts(sq, r.seq, s.project.assets, r.newIds)
  })
  if (newIds.length > 0) s.setUI({ selection: newIds })
  // Nothing lands on another line without a word, as for a paste.
  const note = result && newIds.length > 0 ? pasteNote(activeSequence(useStore.getState().project), undefined, result) : null
  if (note) useToasts.getState().show(note, 'info')
  // The picked clips are all on unlocked lines, so a held pair is one whose
  // sound would land on a locked line. A Ctrl+D that quietly does nothing reads
  // as a broken key, the same as a refused paste.
  if (blocked > 0) {
    useToasts
      .getState()
      .show(
        blocked === 1
          ? 'Its sound is on a locked track, so it was not duplicated'
          : `${blocked} clips have their sound on a locked track, so they were not duplicated`,
        'danger',
      )
  }
}

/** Ctrl/Cmd+A: select every clip on unlocked tracks of the active sequence. */
export function selectAllClips(): void {
  const s = useStore.getState()
  const seq = activeSequence(s.project)
  const ids = seq.tracks.filter((t) => !t.locked).flatMap((t) => t.clips.map((c) => c.id))
  if (ids.length > 0) s.setUI({ selection: ids })
}

/**
 * Escape: clear the selection, but ONLY when no overlay owns Escape first. The
 * context menu and help sheet have their own Escape handlers; deselecting behind
 * them would silently drop the user's selection when they only meant to close a
 * menu. Those handlers still fire (this is additive); we just don't ALSO
 * deselect while one is open.
 */
export function deselectAll(): void {
  if (useContextMenu.getState().open) return
  const s = useStore.getState()
  if (s.ui.selection.length > 0) s.setUI({ selection: [] })
}

/**
 * Nudge the selected clips by `deltaFrames` along their own tracks. moveGroup
 * carries linked audio; a clip that cannot move (would collide or go negative)
 * stays put, so the rest of the selection still nudges.
 */
export function nudgeSelection(deltaFrames: number): void {
  const s = useStore.getState()
  const seq = activeSequence(s.project)
  const ids = unlockedClipIds(seq, s.ui.selection)
  if (ids.length === 0) return
  const deltaS = deltaFrames / seq.fps
  // Alt+arrow repeats while held and commits per press, so a ten press nudge used
  // to cost ten presses of Ctrl+Z. Scoped to THIS selection the way mapClips does
  // it, so nudging one clip can never fold into a run on another. The field is
  // 'nudge' and not 'position' on purpose: 'position' belongs to the preview
  // gizmo (setClipsPosition), which moves transform x/y inside the frame, and a
  // slide along the track must never fold into a move across the frame.
  const mergeKey = `nudge:${[...ids].sort().join(',')}`
  // Direction-ordered so clips never transiently collide with their own group:
  // moving right, shift the rightmost first; moving left, the leftmost first.
  const withStart = ids
    .map((id) => {
      const clip = seq.tracks.flatMap((t) => t.clips).find((c) => c.id === id)
      return clip ? { id, startS: clip.startS } : null
    })
    .filter((x): x is { id: string; startS: number } => x !== null)
  withStart.sort((a, b) => (deltaFrames > 0 ? b.startS - a.startS : a.startS - b.startS))

  updateActiveSequence(deltaFrames > 0 ? 'Nudge right' : 'Nudge left', (sq) => {
    let next = sq
    // De-dupe link-group members: moveGroup already carries the linked partner,
    // so nudging both selected members would shift the pair twice.
    const done = new Set<string>()
    for (const { id } of withStart) {
      if (done.has(id)) continue
      const clip = next.tracks.flatMap((t) => t.clips).find((c) => c.id === id)
      const track = next.tracks.find((t) => t.clips.some((c) => c.id === id))
      if (!clip || !track) continue
      for (const gid of clipGroupIds(next, id)) done.add(gid)
      next = moveGroup(next, id, track.id, Math.max(0, clip.startS + deltaS))
    }
    return next
  }, mergeKey)
}

/**
 * Alt+↑/↓: move the selected clip to the adjacent same-kind unlocked track,
 * keeping its start time. Visual order matches selectClipOnAdjacentTrack.
 */
export function moveSelectionToAdjacentTrack(dir: -1 | 1): void {
  const s = useStore.getState()
  const seq = activeSequence(s.project)
  const id = s.ui.selection[0]
  if (!id || unlockedClipIds(seq, [id]).length === 0) return
  const clip = seq.tracks.flatMap((t) => t.clips).find((c) => c.id === id)
  if (!clip) return

  const visual = [
    ...seq.tracks.filter((t) => t.kind === 'video').reverse(),
    ...seq.tracks.filter((t) => t.kind === 'audio'),
  ]
  const fromIdx = visual.findIndex((t) => t.clips.some((c) => c.id === id))
  const kind = visual[fromIdx]?.kind
  // Walk in the requested direction to the next unlocked track of the SAME kind.
  for (let i = fromIdx + dir; i >= 0 && i < visual.length; i += dir) {
    const t = visual[i]
    if (t.kind !== kind) break
    if (t.locked) continue
    // ⛔ AT ITS OWN TIME OR NOT AT ALL. moveGroup hunts for the nearest gap that
    // fits, which is right for a drag and wrong here: on his GYM, Alt+Down sent a
    // title 13.5 s along to the end of the edit and another 16.2 s, with nothing
    // on screen to say so (measured 2026-10-01). This key promises a different
    // line, never a different moment, so a busy line keeps the clip where it is.
    if (!canPlace(t, clip.startS, clipDurationS(clip), id)) {
      useToasts.getState().show(`${t.name} is busy at this time, so the clip stayed where it is`, 'info')
      return
    }
    updateActiveSequence(dir < 0 ? 'Move clip up' : 'Move clip down', (sq) =>
      moveGroup(sq, id, t.id, clip.startS),
    )
    return
  }
}

/** ↑/↓: move the selection to the clip at the playhead on the adjacent track (visual order). */
export function selectClipOnAdjacentTrack(dir: -1 | 1): void {
  const s = useStore.getState()
  const seq = activeSequence(s.project)
  // Visual order: video tracks top→bottom (V2, V1), then audio (A1, A2).
  const visual = [
    ...seq.tracks.filter((t) => t.kind === 'video').reverse(),
    ...seq.tracks.filter((t) => t.kind === 'audio'),
  ]
  const t = s.ui.playheadS
  const clipAt = (trackIdx: number) =>
    visual[trackIdx]?.clips.find((c) => t >= c.startS && t < clipEndS(c) + 1e-9)

  const selectedId = s.ui.selection[0]
  let from = visual.findIndex((tr) => tr.clips.some((c) => c.id === selectedId))
  if (from === -1) from = dir === 1 ? -1 : visual.length
  for (let i = from + dir; i >= 0 && i < visual.length; i += dir) {
    const hit = clipAt(i)
    if (hit) {
      s.setUI({ selection: [hit.id] })
      return
    }
  }
}
