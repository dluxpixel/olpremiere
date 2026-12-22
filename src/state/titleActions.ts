// Title clip creation + editing. A title lives entirely on the clip (no bin
// asset) and rasterizes to a texture at render time.

import { isEmptyAppearance } from '../engine/anim/appearance'
import { computeQuad, subQuad } from '../engine/render/mat'
import { titleInkBoxUV } from '../engine/render/titleRaster'
import type { ResolvedTransform } from '../engine/render/types'
import { reelTextRetyped, reelTextStyle } from '../engine/reelText'
import { alignShiftX, safeRect } from '../engine/safeSnap'
import { boxFromQuad } from '../engine/snapTransform'
import { lastFrameS } from '../engine/timecode'
import { clipDurationS, recomputeDuration, resolveStart } from '../engine/timeline'
import {
  activeSequence,
  clipEndS,
  defaultTitleDef,
  newAdjustmentClip,
  newTitleClip,
  videoTracks,
  withTitleFontSize,
  type AppearanceSpec,
  type Clip,
  type Project,
  type TitleDef,
  type Track,
} from '../engine/types'
import { startTextEdit } from '../components/MonitorTextEdit'
import { applyAppearanceToClip, getDefaultTextAppearance } from './appearanceActions'
import { isCardReel, lineForNewText, turnForNewText, withClipBehindNewText } from './clipBehindText'
import { pausePlayback } from './playbackControl'
import { useSettings } from './settings'
import { updateActiveSequence, useStore } from './store'
import { titleLookById } from './titleShelf'
import { useToasts } from './toasts'

const DEFAULT_TITLE_S = 5

/** Topmost unlocked video track (titles overlay footage below them). */
function titleTargetTrack(tracks: Track[]): Track | undefined {
  const vids = videoTracks({ tracks } as never)
  return [...vids].reverse().find((t) => !t.locked)
}

/**
 * A new title at the playhead (the T key and the toolbar button). In a gym reel it is a text like
 * the reel's own cards: TikTok's font with a black edge, at the size the cards give that many words. In TikTok text mode it is the
 * tiktok-plain look, in the middle of the frame like every other text ("the text will always be
 * centered", 2026-12-22), empty, and straight into typing on the video. Out of the mode it is the
 * plain default title, exactly as before.
 */
export function addTitleClip(text?: string): void {
  const { tiktokMode } = useSettings.getState()
  const { project } = useStore.getState()
  const reel = titleLookById('tiktok-outline')
  if (reel && isCardReel(activeSequence(project), project.assets)) {
    const words = text ?? (tiktokMode ? '' : 'Title')
    const def = { ...defaultTitleDef(words), ...reel.style, ...reelTextStyle(words) }
    // The field to type in only shows on a paused picture, and an empty text must not take a card's place.
    if (tiktokMode) pausePlayback()
    // The cards come and go on the frame, so this does too.
    addTitle(def, undefined, reel.durationS, 'Add title', undefined, tiktokMode)
    return
  }
  if (!tiktokMode) {
    addTitle(defaultTitleDef(text ?? 'Title'), getDefaultTextAppearance() ?? undefined, DEFAULT_TITLE_S, 'Add title')
    return
  }
  const look = titleLookById('tiktok-plain')
  if (!look) return
  addTitle(
    { ...defaultTitleDef(text ?? ''), ...look.style },
    look.appearance,
    look.durationS,
    'Add title',
    undefined,
    true,
  )
}

/**
 * A ready made title off the shelf (titleShelf.ts): its own style, entrance,
 * exit and starting text, at the playhead or at `atS` when it was dropped.
 */
export function addTitleFromShelf(lookId: string, atS?: number): void {
  const look = titleLookById(lookId)
  if (!look) return
  addTitle({ ...defaultTitleDef(look.text), ...look.style }, look.appearance, look.durationS, `Add ${look.name}`, atS)
}

/** `typeNow`: straight into typing on the video (TikTok text mode). */
function addTitle(
  def: TitleDef,
  appearance: AppearanceSpec | undefined,
  durationS: number,
  label: string,
  atS?: number,
  typeNow = false,
): void {
  const s = useStore.getState()
  const seq = activeSequence(s.project)
  const reel = isCardReel(seq, s.project.assets)
  const target = titleTargetTrack(seq.tracks)
  if (!target && !reel) {
    useToasts.getState().show('No unlocked video track for the title', 'danger')
    return
  }
  // End, and a reel played out, leave the playhead on the reel's last frame. A text he adds there
  // comes after the reel, so it starts at its end, not one frame over the last card.
  const { playheadS } = s.ui
  const atEnd = reel && atS === undefined && playheadS < seq.durationS && playheadS >= lastFrameS(seq.durationS, seq.fps) - 1e-6
  const wantS = atEnd ? lastFrameS(seq.durationS, seq.fps) + 1 / seq.fps : (atS ?? playheadS)
  let clip = newTitleClip(def, wantS, durationS)
  // New titles inherit the saved default entrance/exit, so a chosen "how it
  // appears" applies every time (compiled to keyframes up front).
  if (appearance && !isEmptyAppearance(appearance)) clip = applyAppearanceToClip(clip, appearance, seq.width, seq.height)
  updateActiveSequence(label, (from) => {
    // The cards of a gym reel fill their line from end to end. A text he adds takes its turn with
    // them; one off the shelf, with a place of its own on the picture, gets a line above.
    const turn = reel && def.reelFit ? turnForNewText(from, s.project.assets, wantS, clipDurationS(clip)) : null
    const line = turn ?? (reel ? lineForNewText(from, s.project.assets, wantS, clipDurationS(clip)) : { seq: from, trackId: target!.id })
    const sq = line.seq
    const track = sq.tracks.find((t) => t.id === line.trackId)
    if (!track) return from
    const startS = reel ? Math.max(0, wantS) : resolveStart(track, wantS, clipDurationS(clip))
    const placed: Clip = turn ? { ...clip, startS: turn.startS, outS: clip.inS + turn.durationS } : { ...clip, startS }
    const tracks = sq.tracks.map((t) =>
      t.id === track.id
        ? { ...t, clips: [...t.clips, placed].sort((a, b) => a.startS - b.startS) }
        : t,
    )
    return withClipBehindNewText(recomputeDuration({ ...sq, tracks }), s.project.assets, clip.id)
  })
  // He sees the text he just added: one that had to come in before or after the playhead takes it along.
  const added = findClip(clip.id)
  const unseen = reel && added && (wantS < added.startS - 1e-6 || wantS >= clipEndS(added) - 1e-6)
  const headS = unseen ? added.startS : atEnd ? wantS : null
  s.setUI({ selection: [clip.id], ...(headS !== null && !s.ui.playing ? { playheadS: headS } : {}) })
  // Not while the video plays: the field only shows on a paused picture.
  // Marked FRESH: typing that ends with it still empty takes it away again (dropEmptyFreshTitle).
  if (typeNow && !s.ui.playing) startTextEdit(clip.id, true)
}

function findClip(clipId: string): Clip | undefined {
  return activeSequence(useStore.getState().project)
    .tracks.flatMap((t) => t.clips)
    .find((c) => c.id === clipId)
}

/**
 * A title the TikTok text mode just made, whose typing has ended with nothing in it (or only
 * spaces and new lines): take it off the timeline, so no invisible title is left behind. Called by
 * endTextEdit for a FRESH typing session only, never for a title that was already there.
 *
 * If nothing has been done since the title was added, the add itself is taken back out of the
 * history (undo, then the redo it leaves is dropped), so no pointless step remains. If he typed
 * and deleted, or styled it, that work is real history, so the removal is one 'Delete clip' step
 * that undo brings back. What the add laid with the title (the clip behind it in a gym reel, its
 * sound, a line of its own) goes with it, or the reel would end on footage with no text.
 */
export function dropEmptyFreshTitle(clipId: string): void {
  dropIfEmpty(clipId)
  // It was the last thing on the timeline: back to the last picture, not the black after it.
  const { ui, project, setUI } = useStore.getState()
  const seq = activeSequence(project)
  const pastF = (ui.playheadS - seq.durationS) * seq.fps
  if (!ui.playing && isCardReel(seq, project.assets) && pastF > -0.5 && pastF < 1) setUI({ playheadS: lastFrameS(seq.durationS, seq.fps) })
}

function dropIfEmpty(clipId: string): void {
  const s = useStore.getState()
  const clip = findClip(clipId)
  if (!clip?.title || clip.title.text.trim() !== '') return
  const top = s.history.undo[s.history.undo.length - 1]
  if (top && top.label === 'Add title' && top.after === s.project) {
    s.undo()
    // Adding a command emptied the redo list, so it was empty before the undo made it hold the add.
    useStore.setState((st) => ({ history: { ...st.history, redo: [] } }))
    return
  }
  const clipsOf = (p: Project): Map<string, Clip> => new Map(activeSequence(p).tracks.flatMap((t) => t.clips.map((c) => [c.id, c])))
  const add = [...s.history.undo].reverse().find((c) => c.label === 'Add title' && clipsOf(c.after).has(clipId) && !clipsOf(c.before).has(clipId))
  const was = add ? clipsOf(add.before) : null
  const made = add ? clipsOf(add.after) : new Map<string, Clip>()
  const lines = add ? new Set(activeSequence(add.before).tracks.map((t) => t.id)) : null
  updateActiveSequence('Delete clip', (sq) => {
    const back = (c: Clip): Clip[] => {
      if (c.id === clipId || (was && made.has(c.id) && !was.has(c.id))) return []
      // The last clip, run on under the title and not touched since: back to its own end.
      return was && made.get(c.id) === c ? [was.get(c.id)!] : [c]
    }
    const tracks = sq.tracks.map((t) => ({ ...t, clips: t.clips.flatMap(back) }))
    return recomputeDuration({ ...sq, tracks: tracks.filter((t) => t.clips.length > 0 || !lines || lines.has(t.id)) })
  })
  const sel = useStore.getState().ui.selection
  if (sel.includes(clipId)) useStore.getState().setUI({ selection: sel.filter((id) => id !== clipId) })
}

/**
 * How far, in sequence px, a title must move sideways for its drawn box (highlight padding
 * included) to sit where `align` puts it in TikTok's safe area. Measured at the title's framing
 * as it stands, with the NEW alignment, because the alignment is what moves the box.
 * 0 where nothing is drawn yet (an empty title has no box to place).
 */
function alignShiftFor(clip: Clip, align: TitleDef['align'], seq: { width: number; height: number }): number {
  const uv = titleInkBoxUV({ ...clip.title!, align }, seq.width, seq.height)
  if (!uv) return 0
  const t = clip.transform
  const rt: ResolvedTransform = {
    x: t.x,
    y: t.y,
    scale: t.scale,
    rotationDeg: t.rotationDeg,
    anchorX: t.anchorX,
    anchorY: t.anchorY,
    cropT: t.crop.t,
    cropR: t.crop.r,
    cropB: t.crop.b,
    cropL: t.crop.l,
    ...(t.fit === 'stretch' ? { fit: 'stretch' as const } : {}),
  }
  const { corners } = computeQuad({ frameW: seq.width, frameH: seq.height, texW: seq.width, texH: seq.height, transform: rt })
  const box = boxFromQuad(subQuad(corners, uv))
  return alignShiftX(box, safeRect(seq.width, seq.height, 'tiktok'), align, seq.width)
}

/**
 * The TikTok bar's align button. In TikTok text mode the title is also moved sideways, in the
 * SAME edit (one undo step), so its drawn box stays inside the safe area with a side margin: left
 * at the safe left, right at the safe right (clear of TikTok's Buttons column), centre on the
 * frame's middle. Its height is not changed. With the mode off it is just the alignment.
 */
export function setTitleAlign(clipId: string, align: TitleDef['align']): void {
  const clip = findClip(clipId)
  if (!clip?.title) return
  const seq = activeSequence(useStore.getState().project)
  const dx = useSettings.getState().tiktokMode ? alignShiftFor(clip, align, seq) : 0
  updateActiveSequence('Edit title', (sq) => ({
    ...sq,
    tracks: sq.tracks.map((t) =>
      t.clips.some((c) => c.id === clipId)
        ? {
            ...t,
            clips: t.clips.map((c) => {
              if (c.id !== clipId || !c.title) return c
              const moved: Clip = { ...c, title: { ...c.title, align }, transform: { ...c.transform, x: c.transform.x + dx } }
              // An entrance/exit is compiled from the base framing, so it follows the new base (as setClipTransform does).
              return dx !== 0 && moved.appearance ? applyAppearanceToClip(moved, moved.appearance, sq.width, sq.height) : moved
            }),
          }
        : t,
    ),
  }))
}

/**
 * Add an ADJUSTMENT layer at the playhead on the topmost unlocked video track
 * (same placement rule as titles, since it must sit ABOVE the footage it grades).
 * Effects added to it in the Inspector apply to everything below its span.
 */
export function addAdjustmentClip(): void {
  const s = useStore.getState()
  const seq = activeSequence(s.project)
  const target = titleTargetTrack(seq.tracks)
  if (!target) {
    useToasts.getState().show('No unlocked video track for the adjustment layer', 'danger')
    return
  }
  const clip = newAdjustmentClip(s.ui.playheadS, DEFAULT_TITLE_S)
  updateActiveSequence('Add adjustment layer', (sq) => {
    const track = sq.tracks.find((t) => t.id === target.id)
    if (!track) return sq
    const startS = resolveStart(track, s.ui.playheadS, clipDurationS(clip))
    const placed: Clip = { ...clip, startS }
    const tracks = sq.tracks.map((t) =>
      t.id === track.id
        ? { ...t, clips: [...t.clips, placed].sort((a, b) => a.startS - b.startS) }
        : t,
    )
    return recomputeDuration({ ...sq, tracks })
  })
  s.setUI({ selection: [clip.id] })
}

/**
 * Patch the selected title clip's definition (one undo step per change).
 *
 * `mergeField` names a field being edited CONTINUOUSLY (typing into the text
 * box, dragging a slider) so the run folds into a single undo step instead of
 * one step per keystroke. Without it a typed sentence cost thirty undo steps and
 * a couple of paragraphs pushed the whole session off the end of the history.
 *
 * New words in a gym reel's text bring the size the cards give that many words (reelTextRetyped).
 */
export function updateTitle(
  clipId: string,
  patch: Partial<TitleDef>,
  mergeField?: keyof TitleDef,
): void {
  updateActiveSequence(
    'Edit title',
    (seq) => ({
      ...seq,
      tracks: seq.tracks.map((t) =>
        t.clips.some((c) => c.id === clipId)
          ? {
              ...t,
              clips: t.clips.map((c) =>
                c.id === clipId && c.title
                  ? { ...c, title: { ...c.title, ...(patch.text === undefined ? {} : reelTextRetyped(c.title, patch.text)), ...patch } }
                  : c,
              ),
            }
          : t,
      ),
    }),
    mergeField === undefined ? undefined : `title:${mergeField}:${clipId}`,
  )
}

/**
 * The key that folds a run of edits to ONE field across the SAME selection into
 * a single undo step. Sorted, so a selection built by shift-clicking backwards
 * is still the same gesture and not a second step.
 */
function titlesMergeKey(idSet: Set<string>, mergeField: keyof TitleDef | undefined): string | undefined {
  return mergeField === undefined
    ? undefined
    : `titles:${mergeField}:${[...idSet].sort().join(',')}`
}

/**
 * Resize the type on every selected title, bringing each one's outline, shadow
 * and box padding with it. Not expressible as a patch: the scale factor depends
 * on the clip's CURRENT size, which differs across a selection.
 *
 * `mergeField` marks a CONTINUOUS run (holding an arrow key on the size field)
 * so it costs one undo step, exactly as in updateTitle. The size presets in the
 * clip menu pass nothing and stay one step each.
 */
export function setTitlesFontSize(
  ids: Iterable<string>,
  fontSizePx: number,
  mergeField?: keyof TitleDef,
): void {
  const idSet = new Set(ids)
  if (idSet.size === 0) return
  updateActiveSequence('Set text size', (seq) => {
    let changed = false
    const tracks = seq.tracks.map((t) => {
      if (t.locked || !t.clips.some((c) => idSet.has(c.id) && c.title)) return t
      const clips = t.clips.map((c) => {
        if (!idSet.has(c.id) || !c.title) return c
        const title = withTitleFontSize(c.title, fontSizePx)
        if (title === c.title) return c
        changed = true
        return { ...c, title }
      })
      return changed ? { ...t, clips } : t
    })
    return changed ? { ...seq, tracks } : seq
  }, titlesMergeKey(idSet, mergeField))
}

/**
 * Patch the SAME field(s) on every selected title clip in ONE undo step:
 * bold/italic, family, size, colour across a whole multi-selection. Non-title
 * clips and locked tracks are skipped; nothing changing records no undo step.
 */
export function updateTitles(
  ids: Iterable<string>,
  patch: Partial<TitleDef>,
  mergeField?: keyof TitleDef,
): void {
  const idSet = new Set(ids)
  if (idSet.size === 0) return
  updateActiveSequence('Edit titles', (seq) => {
    let changed = false
    const tracks = seq.tracks.map((t) => {
      if (t.locked || !t.clips.some((c) => idSet.has(c.id) && c.title)) return t
      const clips = t.clips.map((c) => {
        if (!idSet.has(c.id) || !c.title) return c
        changed = true
        return { ...c, title: { ...c.title, ...patch } }
      })
      return changed ? { ...t, clips } : t
    })
    return changed ? { ...seq, tracks } : seq
  }, titlesMergeKey(idSet, mergeField))
}
