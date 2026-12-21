// A reel plan, turned into an ordinary project (the gym auto edit, phase 1).
//
// PURE: no store, no disk, no toasts. Given a checked plan and the media assets its
// clips became, it lays out the sequence the plan describes: shots on V1, their sound
// beside them on A1, titles on the tracks above, and one word caption per plan word
// on a Captions track. Nothing here is special to the plan: every clip, title and
// caption is the app's own, so David watches, tweaks and exports it like any project.
//
// What a plan does NOT change
// - `rotation` on a clip is what ffprobe reported. The app's decoders already honor
//   the file's own rotation flag, so turning the picture again would double rotate it.
//   It is read and left alone.
// - `audio.music` and `audio.beats` are checked by the validator and not placed yet.
//
// What a plan adds on top (the gym reel, 2026-12-17)
// - `overlays`: full frame transparent PNG cards, each on the tracks just above V1 for
//   its own time; titles go above them.
// - A clip he picked himself ("ask") loops back to back to fill its shot when it is
//   shorter, and is trimmed to the out point when it is longer.

import { REEL_FRAME, type ReelPlan, type ReelPlanTitle } from '../../electron/reelPlan'
import { applyAppearanceToClip } from '../engine/anim/appearance'
import { captionClips, type CaptionChunk } from '../engine/captions/captions'
import { BUILTIN_CAPTION_STYLES, dressCaption } from '../engine/captions/captionStyle'
import { wrapLinesWith } from '../engine/render/titleRaster'
import { addTrack, fitNewClipToFrame, recomputeDuration } from '../engine/timeline'
import {
  activeSequence,
  audioTracks,
  clipEndS,
  defaultTitleDef,
  newClipFromAsset,
  newId,
  newProject,
  newTitleClip,
  videoTracks,
  type Clip,
  type MediaAsset,
  type Project,
  type Sequence,
  type TitleDef,
  type Track,
} from '../engine/types'
import { CAPTION_TRACK_NAME } from './captionActions'
import { titleLookById, type TitleLook } from './titleShelf'

/** The look a plan title wears when its style is one we do not know: a sentence on a dark bar. */
const FALLBACK_LOOK_ID = 'caption-bar'

/**
 * A plan title's `style`, as one of the ready made looks on the title shelf. "hook" is
 * the big headline; the rest are the other voices a reel uses. Anything else wears the
 * fallback, so a style the writer invents later still lands as a readable title.
 */
export const REEL_TITLE_LOOKS: Readonly<Record<string, string>> = {
  hook: 'headline-pop',
  punch: 'yellow-punch',
  cta: 'yellow-punch',
  body: 'caption-bar',
  note: 'quiet-subtitle',
  chapter: 'chapter-card',
}

export function reelTitleLook(style: string): TitleLook {
  const wanted = REEL_TITLE_LOOKS[style.trim().toLowerCase()] ?? FALLBACK_LOOK_ID
  return titleLookById(wanted) ?? titleLookById(FALLBACK_LOOK_ID)!
}

/** The smallest a title is shrunk to in order to fit its box. */
const MIN_TITLE_PX = 28
/** How much narrower each step down is. */
const SHRINK_STEP = 0.92
/**
 * Average glyph width as a share of the font size, deliberately on the wide side so a
 * title is shrunk a step too early rather than run past its box. Capitals are wider.
 */
const EM_LOWER = 0.62
const EM_UPPER = 0.74

/**
 * Two measurements of one file's length (the gym reel maker's and the editor's) can
 * disagree by a frame or two. A shot that ends that little early is not called cut
 * short, and the next shot that follows straight on starts where it really ended.
 */
const SHORT_SLACK_F = 2

/**
 * The most frames the shots may run behind the plan, added up over shots that each end
 * a hair early. Past it the next shot no longer starts early to cover: a short gap
 * opens and he is told, so the cuts never drift far from the plan without a word.
 */
const MAX_DEBT_F = 3 * SHORT_SLACK_F

/** How many problems a refusal names before it says how many more there are. */
const PROBLEMS_SHOWN = 3

/**
 * One line for a toast from every problem a refused plan had: the first few in full
 * and a count of the rest. The whole list goes to the console, so nothing is lost.
 */
export function reelPlanRefusalMessage(problems: readonly string[]): string {
  const shown = problems.slice(0, PROBLEMS_SHOWN).join(' ')
  const more = problems.length - PROBLEMS_SHOWN
  const tail = more > 0 ? ` And ${more} more.` : ''
  return `This reel plan was not imported. ${shown}${tail}`
}

/** The empty project a plan is built into: the 9:16 frame at the plan's frame rate. */
export function newReelPlanProject(plan: ReelPlan, name: string): Project {
  const p = newProject(name, { w: REEL_FRAME.w, h: REEL_FRAME.h })
  const id = p.activeSequenceId
  return {
    ...p,
    sequences: { ...p.sequences, [id]: { ...p.sequences[id], fps: plan.fps } },
    settings: { ...p.settings, fps: plan.fps },
  }
}

// ---- time on the frame grid -------------------------------------------------

interface Span {
  startF: number
  endF: number
}
/** A span on the frame grid that also keeps the plan's own times it was rounded from. */
interface TimedSpan extends Span {
  atS: number
  endS: number
}
const toFrame = (s: number, fps: number): number => Math.round(s * fps)
/** A span on the frame grid, at least one frame long. */
function spanOf(at: number, dur: number, fps: number): TimedSpan {
  const startF = toFrame(at, fps)
  return { startF, endF: Math.max(startF + 1, toFrame(at + dur, fps)), atS: at, endS: at + dur }
}
/**
 * Spans sorted by start, each ended where the next begins when rounding made them touch.
 * Two pieces the plan made contiguous (within a millisecond) can round one frame apart,
 * which would leave a black frame between two cuts; the later one then starts where the
 * earlier ends. A gap the plan really has is kept.
 */
function noOverlap(spans: TimedSpan[]): Span[] {
  return spans.map((s, i) => {
    const prev = spans[i - 1]
    const next = spans[i + 1]
    const meets = prev !== undefined && s.startF - prev.endF === 1 && Math.abs(s.atS - prev.endS) <= 1e-3
    return {
      startF: meets ? prev.endF : s.startF,
      endF: next && s.endF > next.startF ? next.startF : s.endF,
    }
  })
}

// ---- titles -----------------------------------------------------------------

/**
 * Put a title's words inside the plan's box. The title raster wraps at a fixed width
 * for the whole frame and centres the block on the frame plus the offsets, so the
 * offsets move the block to the middle of the box, and the lines are broken here, and
 * the type shrunk in steps, until the block fits the box. Never below MIN_TITLE_PX.
 */
function fitTitleToBox(def: TitleDef, box: ReelPlanTitle['box']): TitleDef {
  const [, , boxW, boxH] = box
  const pad = def.box?.paddingPx ?? 0
  const stroke = def.outline?.widthPx ?? 0
  const availW = Math.max(40, boxW - 2 * pad - stroke)
  const availH = Math.max(20, boxH - 2 * pad - stroke)
  const em = def.textCase === 'upper' ? EM_UPPER : EM_LOWER
  for (let size = def.fontSizePx; ; size = Math.floor(size * SHRINK_STEP)) {
    const px = Math.max(size, MIN_TITLE_PX)
    const measure = (s: string): number => s.length * px * em
    const lines = wrapLinesWith(measure, def.text, availW)
    const widest = Math.max(...lines.map(measure))
    const height = lines.length * px * def.lineHeight
    if (px === MIN_TITLE_PX || (widest <= availW && height <= availH)) {
      return { ...def, fontSizePx: px, text: lines.join('\n') }
    }
  }
}

function titleClipFor(t: ReelPlanTitle, span: Span, fps: number): Clip {
  const look = reelTitleLook(t.style)
  const [x, y, w, h] = t.box
  const placed: TitleDef = {
    ...defaultTitleDef(t.text),
    ...look.style,
    // The plan's box decides where it sits, centred in it.
    align: 'center',
    vAlign: 'middle',
    offsetXPx: x + w / 2 - REEL_FRAME.w / 2,
    offsetYPx: y + h / 2 - REEL_FRAME.h / 2,
  }
  const clip = newTitleClip(fitTitleToBox(placed, t.box), span.startF / fps, (span.endF - span.startF) / fps)
  return applyAppearanceToClip(clip, look.appearance, REEL_FRAME.w, REEL_FRAME.h)
}

// ---- the sequence -----------------------------------------------------------

export interface ReelPlanBuild {
  seq: Sequence
  /** Things the plan asked for that the media could not give, in plain words. */
  warnings: string[]
}

const withTrackClips = (seq: Sequence, trackId: string, clips: Clip[]): Sequence => ({
  ...seq,
  tracks: seq.tracks.map((t) => (t.id === trackId ? { ...t, clips } : t)),
})

const overlaps = (track: Track, clip: Clip): boolean =>
  track.clips.some((c) => c.startS < clipEndS(clip) - 1e-6 && clipEndS(c) > clip.startS + 1e-6)

export interface ReelPlanExtras {
  /** The media of each plan overlay, in plan order. Needed when the plan has overlays. */
  overlays?: readonly MediaAsset[]
  /**
   * Clip ids he picked himself (the plan said "ask"). A shot of one of these that is
   * longer than the file plays the file again, back to back, until the shot is full.
   */
  loopClips?: ReadonlySet<string>
}

/**
 * Put clips on the video tracks above V1 from `fromIndex` up: each on the lowest one it
 * does not overlap, a new track on top when none is free. Returns the track ids used.
 */
function placeAbove(seq: Sequence, clips: Clip[], fromIndex: number): { seq: Sequence; used: string[] } {
  const ids = videoTracks(seq).slice(fromIndex).map((t) => t.id)
  const used = new Set<string>()
  for (const clip of [...clips].sort((a, b) => a.startS - b.startS)) {
    let trackId = ids.find((id) => !overlaps(seq.tracks.find((t) => t.id === id)!, clip))
    if (trackId === undefined) {
      seq = addTrack(seq, 'video')
      const vts = videoTracks(seq)
      trackId = vts[vts.length - 1].id
      ids.push(trackId)
    }
    used.add(trackId)
    const track = seq.tracks.find((t) => t.id === trackId)!
    seq = withTrackClips(seq, trackId, [...track.clips, clip].sort((a, b) => a.startS - b.startS))
  }
  return { seq, used: [...used] }
}

/**
 * Lay a checked plan out on `base` (an empty 9:16 sequence). `assets` is the media of
 * each plan clip, by the plan's clip id. Throws when a clip or an overlay has no media:
 * the caller imports every file first and does not get here otherwise.
 */
export function applyReelPlan(
  base: Sequence,
  plan: ReelPlan,
  assets: Readonly<Record<string, MediaAsset>>,
  extras: ReelPlanExtras = {},
): ReelPlanBuild {
  const fps = plan.fps
  const warnings: string[] = []
  // Where the reel ends. A last shot that runs a hair short pulls it in, below.
  let limitF = toFrame(plan.duration, fps)
  const loopClips = extras.loopClips ?? new Set<string>()
  let seq: Sequence = { ...base, fps, width: REEL_FRAME.w, height: REEL_FRAME.h }

  // ---- the shots: V1, with their sound on A1 ----
  const v1 = videoTracks(seq)[0]
  const a1 = audioTracks(seq)[0]
  const rawSpans = plan.timeline.map((s) => spanOf(s.at, s.src_out - s.src_in, fps))
  const shotSpans = noOverlap(rawSpans)
  const videoClips: Clip[] = []
  const audioClips: Clip[] = []
  // Frames the shot before ended early by a hair (see SHORT_SLACK_F), owed by the next
  // shot when it follows straight on, so no black frame opens between the two.
  let debtF = 0
  plan.timeline.forEach((shot, i) => {
    const asset = assets[shot.clip]
    if (!asset) throw new Error(`reel plan: no media for clip ${shot.clip}`)
    const owed = i > 0 && shotSpans[i - 1].endF === shotSpans[i].startF ? debtF : 0
    debtF = 0
    const span = { startF: shotSpans[i].startF - owed, endF: shotSpans[i].endF }
    let frames = span.endF - span.startF
    if (frames < 1) {
      warnings.push(`Shot ${i + 1} is shorter than one frame, so it was left out.`)
      return
    }
    const pushPiece = (startF: number, pieceF: number): void => {
      const placed: Clip = {
        ...newClipFromAsset(asset, startF / fps),
        inS: shot.src_in,
        outS: shot.src_in + pieceF / fps,
      }
      const video = fitNewClipToFrame(placed, asset, seq)
      if (plan.audio.keep_clip_audio && asset.hasAudio) {
        // The app's own pair: the picture is video only, its sound sits on A1 linked to it.
        const linkId = newId()
        videoClips.push({ ...video, linkId })
        audioClips.push({ ...placed, id: newId(), linkId })
      } else if (!plan.audio.keep_clip_audio) {
        videoClips.push({ ...video, ownAudioOff: true })
      } else {
        videoClips.push(video)
      }
    }
    // A clip he picked for the reel that is shorter than its shot plays again, back to
    // back, from the same in point, until the shot is full. A longer one is trimmed.
    if (loopClips.has(shot.clip) && asset.durationS > 0) {
      const room = Math.floor((asset.durationS - shot.src_in) * fps + 1e-6)
      if (room < 1) {
        warnings.push(`Shot ${i + 1} starts past the end of ${asset.name}, so it was left out.`)
        return
      }
      for (let f = span.startF; f < span.endF; f += room) pushPiece(f, Math.min(room, span.endF - f))
      return
    }
    // Never ask a file for more than it has. A shot cut short leaves a gap, not a shift.
    if (asset.durationS > 0) {
      const room = Math.floor((asset.durationS - shot.src_in) * fps + 1e-6)
      if (room < frames) {
        if (room < 1) {
          warnings.push(`Shot ${i + 1} starts past the end of ${asset.name}, so it was left out.`)
          return
        }
        // The frames that closed a rounding gap, or paid a debt, are ours, not the plan's:
        // losing them is no news. Nor is a frame or two the file's own length disagrees on.
        // frames - room is how far behind the plan's own end this shot stops, debts
        // carried in from the shots before included.
        const planFrames = rawSpans[i].endF - rawSpans[i].startF
        if (room < planFrames - SHORT_SLACK_F) {
          warnings.push(`Shot ${i + 1} was cut short: ${asset.name} ends before the plan's out point.`)
        } else if (frames - room > MAX_DEBT_F) {
          warnings.push(
            `Shot ${i + 1} ends ${frames - room} frames early: the clips before it ran a little short each time, so a short gap opens here.`,
          )
        } else {
          debtF = frames - room
        }
        frames = room
      }
    }
    pushPiece(span.startF, frames)
  })
  // The last shot has no next one to cover the frames it ran short, so a card over it
  // held the reel open on a few black frames. The reel ends where the picture ends.
  const lastEndF = shotSpans.length > 0 ? shotSpans[shotSpans.length - 1].endF : 0
  if (debtF > 0 && lastEndF >= limitF) limitF = Math.min(limitF, lastEndF - debtF)
  seq = withTrackClips(seq, v1.id, videoClips)
  if (a1) seq = withTrackClips(seq, a1.id, audioClips)

  // ---- the overlays: full frame pictures on the tracks just above V1 ----
  const planOverlays = plan.overlays ?? []
  const overlayClips: Clip[] = []
  planOverlays.forEach((o, i) => {
    const asset = extras.overlays?.[i]
    if (!asset) throw new Error(`reel plan: no media for overlay ${i}`)
    const span = spanOf(o.at, o.dur, fps)
    const endF = Math.min(span.endF, limitF)
    if (endF <= span.startF) {
      warnings.push(`Overlay ${i + 1} starts after the end of the reel, so it was left out.`)
      return
    }
    const placed: Clip = { ...newClipFromAsset(asset, span.startF / fps), inS: 0, outS: (endF - span.startF) / fps }
    overlayClips.push(fitNewClipToFrame(placed, asset, seq))
  })
  let titlesFrom = 1
  if (overlayClips.length > 0) {
    const placed = placeAbove(seq, overlayClips, 1)
    seq = placed.seq
    // The titles go above the highest overlay track, never under a card.
    const vts = videoTracks(seq)
    titlesFrom = Math.max(...placed.used.map((id) => vts.findIndex((t) => t.id === id))) + 1
  }

  // ---- the titles: the tracks above the overlays, a new one when two are on screen at once ----
  const titleLimit = (t: ReelPlanTitle, i: number): Clip | null => {
    const span = spanOf(t.at, t.dur, fps)
    const endF = Math.min(span.endF, limitF)
    if (endF <= span.startF) {
      warnings.push(`Title ${i + 1} starts after the end of the reel, so it was left out.`)
      return null
    }
    return titleClipFor(t, { startF: span.startF, endF }, fps)
  }
  const titles = plan.titles.map((t, i) => titleLimit(t, i)).filter((c): c is Clip => c !== null)
  seq = placeAbove(seq, titles, titlesFrom).seq

  // ---- the captions: one per plan word, on the app's Captions track ----
  if (plan.captions.length > 0) {
    const style = BUILTIN_CAPTION_STYLES[0]!
    const sorted = [...plan.captions].sort((a, b) => a.at - b.at)
    const spans = noOverlap(sorted.map((w) => spanOf(w.at, w.dur, fps)))
    const chunks: CaptionChunk[] = []
    sorted.forEach((w, i) => {
      const text = w.word.trim()
      const shown = text.length > 24 ? `${text.slice(0, 21)}...` : text
      if (spans[i].startF >= limitF) {
        warnings.push(`Caption “${shown}” starts after the end of the reel, so it was left out.`)
        return
      }
      if (spans[i].endF <= spans[i].startF) {
        warnings.push(`Caption “${shown}” falls on the same frame as the next one, so it was left out.`)
        return
      }
      const span = { startF: spans[i].startF, endF: Math.min(spans[i].endF, limitF) }
      const startS = span.startF / fps
      const endS = span.endF / fps
      chunks.push({ text, startS, endS, emphasis: false, words: [{ text, startS, endS }] })
    })
    if (chunks.length > 0) {
      const clips = captionClips(chunks, {
        seqWidth: REEL_FRAME.w,
        seqHeight: REEL_FRAME.h,
        caseRule: style.caseRule ?? 'house',
      }).map((c) => dressCaption(c, style, REEL_FRAME.w, REEL_FRAME.h))
      const grown = addTrack(seq, 'video')
      const target = videoTracks(grown).at(-1)!
      seq = {
        ...grown,
        tracks: grown.tracks.map((t) =>
          t.id === target.id ? { ...t, clips, name: CAPTION_TRACK_NAME, captionShape: style.shape } : t,
        ),
      }
    }
  }

  return { seq: recomputeDuration(seq), warnings }
}

/** The sequence a project is being edited in, for callers that hold only the project. */
export function applyReelPlanToProject(
  project: Project,
  plan: ReelPlan,
  assets: Readonly<Record<string, MediaAsset>>,
  extras: ReelPlanExtras = {},
): { project: Project; warnings: string[] } {
  const base = activeSequence(project)
  const { seq, warnings } = applyReelPlan(base, plan, assets, extras)
  return { project: { ...project, sequences: { ...project.sequences, [base.id]: seq } }, warnings }
}
