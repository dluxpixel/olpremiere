// The clip behind a text, changed whenever he wants. His words, 2026-12-22: "switch it to
// another clip when I add another text and change this when I want to".
//
// A reel here is a standing frame with its video on V1 and its texts above it: titles, and
// the full frame picture cards the gym reel maker draws. The stretch of V1 behind a text is
// the text's own time, up to the text that takes over from it. Changing it lays another
// clip over exactly that stretch, with its sound, and touches nothing else he did.
//
// ⛔ THE SOUND FOLLOWS WHAT WAS THERE. He mutes a reel or turns the clip down to put a song
// on it. A new clip that came in at full volume would play over the song, so it comes in
// silent where the old one was silent, and as loud as the old one was. Sound he let run on
// past its picture, or start before it, is not behind this text and stays.

import { fillStretch, TEXTS_PER_CLIP } from '../engine/clipsByText'
import {
  addTrack,
  canPlace,
  canSplitClipAt,
  clipGroupIds,
  fitNewClipToFrame,
  framesShown,
  freeTrackFor,
  groupLocked,
  recomputeDuration,
  splitClip,
  trimClipTo,
} from '../engine/timeline'
import {
  activeSequence,
  clipEndS,
  isTitleClip,
  newClipFromAsset,
  newId,
  videoTracks,
  type Clip,
  type Id,
  type MediaAsset,
  type Sequence,
  type Track,
} from '../engine/types'
import { isCaptionTrack } from './captionActions'
import { updateActiveSequence, useStore } from './store'
import { useToasts } from './toasts'

type Assets = Readonly<Record<Id, MediaAsset>>

/** Times closer than this are the same time. */
const EPS = 1e-6

/** Texts closer than this follow on from each other: the picture does not change in between. */
const FOLLOWS_ON_S = 1
/** A card's picture has the frame's own shape, to within this share. */
const SHAPE_SLACK = 0.01

/** A picture as big as the frame: a reel card, not a sticker or a photo. */
function isCard(clip: Clip, seq: Sequence, assets: Assets): boolean {
  const a = assets[clip.assetId]
  if (a?.kind !== 'image' || !a.width || !a.height) return false
  return Math.abs((a.width / a.height) * (seq.height / seq.width) - 1) <= SHAPE_SLACK
}

/** The texts of a reel in the order they come up. Empty when the sequence is not a standing one. */
export function reelTexts(seq: Sequence, assets: Assets): Clip[] {
  if (seq.height <= seq.width) return []
  return videoTracks(seq)
    .slice(1)
    .filter((t) => !isCaptionTrack(t))
    .flatMap((t) => t.clips.filter((c) => isTitleClip(c) || isCard(c, seq, assets)))
    .sort((a, b) => a.startS - b.startS)
}

/** A reel whose texts are full frame cards: one the gym reel maker's plan built. */
export const isCardReel = (seq: Sequence, assets: Assets): boolean => reelTexts(seq, assets).some((t) => isCard(t, seq, assets))

/** A stretch of the timeline in whole frames, [startF, endF). */
interface Stretch {
  startF: number
  endF: number
}

/** The frame V1's last picture ends on. */
const pictureEndF = (seq: Sequence): number =>
  Math.max(0, ...videoTracks(seq)[0]!.clips.map((c) => Math.round(clipEndS(c) * seq.fps)))

/** The stretch of V1 a text decides, or null when the clip is not a text of a reel. */
function stretchOf(seq: Sequence, assets: Assets, textId: Id): Stretch | null {
  const texts = reelTexts(seq, assets)
  const text = texts.find((t) => t.id === textId)
  if (!text) return null
  const f = (s: number): number => Math.round(s * seq.fps)
  const slackF = f(FOLLOWS_ON_S)
  const own = { startF: f(text.startS), endF: f(clipEndS(text)) }
  // The text that takes over from this one: it comes up about when this one goes, and stays
  // longer. A text laid over a card, in its middle or at its end, does not end the card.
  const laterF = texts.filter((t) => f(t.startS) > own.startF && f(clipEndS(t)) > own.endF).map((t) => f(t.startS))
  const nextF = laterF
    .filter((at) => Math.abs(at - own.endF) <= slackF)
    .sort((a, b) => Math.abs(a - own.endF) - Math.abs(b - own.endF))[0]
  const reelEndF = pictureEndF(seq)
  let { startF, endF } = own
  // The last text takes the tail of the reel with it, and the first the moment before it.
  if (nextF !== undefined) endF = nextF
  else if (laterF.length === 0 && reelEndF - own.endF <= slackF) endF = Math.max(own.endF, reelEndF)
  if (texts[0] && f(texts[0].startS) === own.startF && own.startF <= slackF) startF = 0
  return endF > startF ? { startF, endF } : null
}

/** How many frames of the stretch a clip is seen on. */
const seenF = (c: Clip, s: Stretch, fps: number): number =>
  framesShown(Math.max(c.startS, s.startF / fps), Math.min(clipEndS(c), s.endF / fps), fps)

/** The asset seen longest behind a text, or null when nothing is there. */
export function assetBehindText(seq: Sequence, assets: Assets, textId: Id): Id | null {
  const s = stretchOf(seq, assets, textId)
  if (!s) return null
  const seen = new Map<Id, number>()
  for (const c of videoTracks(seq)[0]!.clips) {
    const n = seenF(c, s, seq.fps)
    if (n > 0) seen.set(c.assetId, (seen.get(c.assetId) ?? 0) + n)
  }
  return [...seen].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
}

/** The videos he can put behind a text: the ones in his bin, first imported first. */
export function videosToPick(assets: Assets): MediaAsset[] {
  return Object.values(assets).filter((a) => a.kind === 'video' && a.durationS > 0)
}

/** How the clip that goes sounded, so the one that comes sounds the same. */
type Sound = { kind: 'linked'; trackId: Id; gainDb: number; enabled: boolean } | { kind: 'own'; gainDb: number } | { kind: 'silent' }

/** How loud a clip is set. Where he drew its volume, the loudest it gets: drawn down to nothing stays nothing. */
const levelOf = (c: Clip): number => {
  const drawn = c.keyframes?.volume
  return drawn?.length ? Math.max(...drawn.map((k) => k.value)) : c.audioGainDb
}

/** The clips on the sound lines that belong to a picture. */
const soundsOf = (seq: Sequence, picture: Clip): Clip[] =>
  picture.linkId === undefined ? [] : seq.tracks.flatMap((t) => (t.kind === 'audio' ? t.clips.filter((c) => c.linkId === picture.linkId) : []))

function soundOf(seq: Sequence, clip: Clip): Sound {
  if (clip.linkId === undefined) return clip.ownAudioOff ? { kind: 'silent' } : { kind: 'own', gainDb: levelOf(clip) }
  const [a] = soundsOf(seq, clip)
  const line = a && seq.tracks.find((t) => t.clips.includes(a))
  return line ? { kind: 'linked', trackId: line.id, gainDb: levelOf(a), enabled: a.enabled } : { kind: 'silent' }
}

const plainRun = (c: Clip): boolean => c.speed === 1 && c.freezeAtS === undefined

/**
 * Put `asset` behind the text: the sequence with it in place, the same sequence when it is
 * already there or the clip is no text of a reel, or 'locked' when a line it needs is locked.
 */
export function putClipBehindText(seq: Sequence, assets: Assets, textId: Id, asset: MediaAsset): Sequence | 'locked' {
  const s = stretchOf(seq, assets, textId)
  return s ? layOver(seq, assets, s, asset) : seq
}

/** Put `asset` on V1 over exactly the stretch `s`. Answers like putClipBehindText. */
function layOver(seq: Sequence, assets: Assets, s: Stretch, asset: MediaAsset): Sequence | 'locked' {
  const v1 = videoTracks(seq)[0]
  if (!v1) return seq
  const { fps } = seq
  const needF = s.endF - s.startF
  const lengthF = Math.floor(asset.durationS * fps + 1e-6)
  if (lengthF < 1) return seq
  const startS = s.startF / fps
  const endS = s.endF / fps
  const reaches = (c: Clip): boolean => c.startS < endS - EPS && clipEndS(c) > startS + EPS
  const behind = v1.clips.filter((c) => seenF(c, s, fps) > 0)
  if (behind.length > 0 && behind.every((c) => c.assetId === asset.id) && behind.reduce((n, c) => n + seenF(c, s, fps), 0) >= needF) return seq
  const touched = v1.clips.filter(reaches)
  if (v1.locked || touched.some((c) => groupLocked(seq, c.id))) return 'locked'

  // The sound to copy: of the clip that goes (the one seen longest), else of the nearest one
  // that has any. A clip filmed without sound says nothing about how loud the next one is.
  const heard = (c: Clip): boolean => assets[c.assetId]?.hasAudio === true
  const longest = [...behind].sort((a, b) => seenF(b, s, fps) - seenF(a, s, fps))
  const near = [...v1.clips].sort((a, b) => Math.abs(a.startS - startS) - Math.abs(b.startS - startS))
  const model = [...longest, ...near].find(heard)
  const a1 = seq.tracks.find((t) => t.kind === 'audio')
  const sound: Sound = model
    ? soundOf(seq, model)
    : a1
      ? { kind: 'linked', trackId: a1.id, gainDb: 0, enabled: true }
      : { kind: 'own', gainDb: 0 }
  // Where he cut the old sound shorter than its picture, the new one is quiet there too.
  const [first, last] = [behind[0], behind[behind.length - 1]]
  const lead = first && heard(first) ? soundsOf(seq, first) : []
  const tail = last && heard(last) ? soundsOf(seq, last) : []
  const quietIn = lead.length ? Math.max(0, Math.min(...lead.map((c) => c.startS)) - Math.max(startS, first!.startS)) : 0
  const quietOut = tail.length ? Math.max(0, Math.min(endS, clipEndS(last!)) - Math.max(...tail.map(clipEndS))) : 0
  const heardS = { from: startS + quietIn, to: endS - quietOut }

  // Cut at both ends of the stretch (the far end first: the near cut gives the right half a
  // new id), then take out what lies inside, each clip with its own sound.
  const group = new Set(touched.flatMap((c) => clipGroupIds(seq, c.id)))
  const others = new Set(seq.tracks.flatMap((t) => t.clips.filter((c) => !group.has(c.id)).map((c) => c.id)))
  const cuttable = (t: Track): boolean => t.id === v1.id || t.kind === 'audio'
  const ids = touched.map((c) => c.id)
  let next = cutThrough(cutThrough(seq, assets, ids, endS, cuttable), assets, ids, startS, cuttable)
  next = {
    ...next,
    tracks: next.tracks.map((t) => (cuttable(t) ? { ...t, clips: t.clips.filter((c) => others.has(c.id) || !reaches(c)) } : t)),
  }
  // A picture whose sound was all inside is left without any, and says so, or the next
  // time the project opens it would be given its own sound back.
  const paired = new Set(next.tracks.flatMap((t) => (t.kind === 'audio' ? t.clips.map((c) => c.linkId) : [])))
  const alone = (c: Clip): boolean => !others.has(c.id) && c.linkId !== undefined && !paired.has(c.linkId)
  next = {
    ...next,
    tracks: next.tracks.map((t) => (t.id === v1.id ? { ...t, clips: t.clips.map((c) => (alone(c) ? { ...c, ownAudioOff: true as const } : c)) } : t)),
  }
  const home = (): Clip[] => next.tracks.find((t) => t.id === v1.id)!.clips

  // Go on from the same clip before, or run into the same clip after, so one clip behind two
  // texts plays as one shot. Otherwise from where this clip was last seen.
  const same = home().filter((c) => c.assetId === asset.id && plainRun(c))
  const prev = same.find((c) => Math.round(clipEndS(c) * fps) === s.startF)
  const after = same.find((c) => Math.round(c.startS * fps) === s.endF)
  const prevOutF = prev ? Math.round(prev.outS * fps) : -1
  const afterInF = after ? Math.round(after.inS * fps) : -1
  let fromF = Math.max(0, ...same.map((c) => Math.round(c.outS * fps)))
  if (prev && prevOutF + needF <= lengthF) fromF = prevOutF
  else if (after && afterInF - needF >= 0) fromF = afterInF - needF

  let atF = s.startF
  for (const p of fillStretch(lengthF, needF, fromF)) {
    const placed: Clip = { ...newClipFromAsset(asset, atF / fps), inS: p.fromF / fps, outS: (p.fromF + p.n) / fps }
    let picture = fitNewClipToFrame(placed, asset, next)
    if (sound.kind === 'own') picture = { ...picture, audioGainDb: sound.gainDb }
    else if (sound.kind === 'silent') picture = { ...picture, ownAudioOff: true }
    else if (asset.hasAudio) {
      const from = Math.max(placed.startS, heardS.from)
      const to = Math.min(clipEndS(placed), heardS.to)
      if (to - from < 1 / fps - EPS) picture = { ...picture, ownAudioOff: true }
      else {
        const linkId = newId()
        const line = freeTrackFor(next, 'audio', next.tracks.findIndex((t) => t.id === sound.trackId), from, to - from)
        const inS = placed.inS + from - placed.startS
        const voice: Clip = { ...placed, id: newId(), linkId, startS: from, inS, outS: inS + to - from, audioGainDb: sound.gainDb, enabled: sound.enabled }
        next = { ...line.seq, tracks: line.seq.tracks.map((t, i) => (i === line.trackIndex ? { ...t, clips: inOrder([...t.clips, voice]) } : t)) }
        picture = { ...picture, linkId }
      }
    }
    next = { ...next, tracks: next.tracks.map((t) => (t.id === v1.id ? { ...t, clips: inOrder([...t.clips, picture]) } : t)) }
    atF += p.n
  }
  return recomputeDuration(next)
}

/**
 * Cut clips and their sound at `atS`: every one that runs across it, each on its own terms (a
 * sound he trimmed may end before the cut). The pieces after the cut become pairs of their
 * own. A piece before it too short to show a frame goes: nothing of it was ever seen.
 */
function cutThrough(seq: Sequence, assets: Assets, ids: readonly Id[], atS: number, on: (t: Track) => boolean): Sequence {
  const group = new Set(ids.flatMap((id) => clipGroupIds(seq, id)))
  const members = seq.tracks.flatMap((t) => (on(t) ? t.clips.filter((c) => group.has(c.id)) : []))
  const relink = new Map<Id, Id>()
  let next = seq
  for (const c of members) {
    if (c.linkId !== undefined && !relink.has(c.linkId)) relink.set(c.linkId, newId())
    if (c.startS >= atS - EPS || clipEndS(c) <= atS + EPS) continue
    next = canSplitClipAt(c, seq.fps, atS) ? splitClip(next, c.id, atS) : trimClipTo(next, assets, c.id, 'in', atS)
  }
  const linkOf = (c: Clip): Id | undefined => (c.linkId !== undefined && c.startS >= atS - EPS ? relink.get(c.linkId) : undefined)
  return {
    ...next,
    tracks: next.tracks.map((t) =>
      on(t) && t.clips.some((c) => linkOf(c) !== undefined)
        ? { ...t, clips: t.clips.map((c) => (linkOf(c) === undefined ? c : { ...c, linkId: linkOf(c)! })) }
        : t,
    ),
  }
}

/** Let the reel's last picture run on to `toS`, with the sound that ends with it, as far as its video goes. */
function runOn(seq: Sequence, assets: Assets, last: Clip, toS: number): Sequence {
  const group = clipGroupIds(seq, last.id)
  const ends = seq.tracks.flatMap((t) => t.clips.filter((c) => group.includes(c.id) && Math.abs(clipEndS(c) - clipEndS(last)) < 1 / seq.fps))
  return ends.reduce((out, c) => trimClipTo(out, assets, c.id, 'out', toS), seq)
}

const inOrder = (clips: Clip[]): Clip[] => clips.sort((a, b) => a.startS - b.startS)

/**
 * A text he adds after the end of the reel gets a clip behind it, by the reel's own rule:
 * two texts to a clip, then the next video of his bin, starting over after the last. His
 * words: "switch it to another clip when I add another text". Only where there is no
 * picture yet, so it never covers anything, and only in a reel of cards: a text on black at
 * the end of another edit stays on black.
 */
export function withClipBehindNewText(seq: Sequence, assets: Assets, textId: Id): Sequence {
  const texts = reelTexts(seq, assets)
  const i = texts.findIndex((t) => t.id === textId)
  const s = stretchOf(seq, assets, textId)
  const endF = pictureEndF(seq)
  if (i < 1 || !s || endF === 0 || endF >= s.endF || !isCardReel(seq, assets)) return seq
  const v1 = videoTracks(seq)[0]!
  const last = v1.clips.reduce((a, b) => (clipEndS(b) > clipEndS(a) ? b : a))
  const lastAsset = assets[last.assetId]
  // How many texts in a row the last clip already has, this one not counted.
  let run = 0
  for (let k = i - 1; k >= 0 && assetBehindText(seq, assets, texts[k]!.id) === last.assetId; k--) run++
  const midText = endF > s.startF
  const bin = videosToPick(assets)
  const at = bin.findIndex((a) => a.id === last.assetId)
  const asset = midText || run < TEXTS_PER_CLIP ? lastAsset : bin[(at + 1) % bin.length]
  if (lastAsset?.kind !== 'video' || !asset || v1.locked || groupLocked(seq, last.id)) return seq
  // Half over the picture already: the same shot runs on under it, never a cut mid text. A
  // moment after the end: it runs on up to the text, so nothing goes black in between.
  const onF = midText ? s.endF : s.startF - endF <= Math.round(FOLLOWS_ON_S * seq.fps) ? s.startF : endF
  let out = onF > endF ? runOn(seq, assets, last, onF / seq.fps) : seq
  for (const [startF, stopF, a] of [
    [pictureEndF(out), onF, lastAsset],
    [Math.max(s.startF, onF), s.endF, asset],
  ] as const) {
    const put = stopF > startF ? layOver(out, assets, { startF, endF: stopF }, a) : out
    if (put === 'locked') return seq
    out = put
  }
  return out === seq ? seq : recomputeDuration(out)
}

/** The same for texts that came in together, pasted or duplicated: `before` is the reel without them. */
export function withClipsBehindNewTexts(before: Sequence, after: Sequence, assets: Assets, ids: readonly Id[]): Sequence {
  if (after === before || !isCardReel(before, assets)) return after
  return textsAmong(after, assets, ids).reduce((out, id) => withClipBehindNewText(out, assets, id), after)
}

/**
 * Where a new text goes in a reel of cards: the first line above the clips that is free just
 * then, else a new one. It never moves along to where the cards leave room: his text belongs
 * at the time he put it.
 */
export function lineForNewText(seq: Sequence, startS: number, durationS: number): { seq: Sequence; trackId: Id } {
  const free = videoTracks(seq)
    .slice(1)
    .find((t) => !t.locked && !isCaptionTrack(t) && canPlace(t, startS, durationS))
  if (free) return { seq, trackId: free.id }
  const grown = addTrack(seq, 'video')
  return { seq: grown, trackId: grown.tracks.find((t) => !seq.tracks.includes(t))!.id }
}

/** The texts of a reel among `ids`, in the order they come up. */
export function textsAmong(seq: Sequence, assets: Assets, ids: readonly Id[]): Id[] {
  return reelTexts(seq, assets)
    .filter((t) => ids.includes(t.id))
    .map((t) => t.id)
}

/**
 * Change the clip behind one text or several, in one undo step. The playhead goes to the
 * first of them when it stands somewhere else, so he sees what he picked.
 */
export function setClipBehindTexts(ids: readonly Id[], assetId: Id): void {
  const { project, ui, setUI } = useStore.getState()
  const asset = project.assets[assetId]
  const seq = activeSequence(project)
  const texts = textsAmong(seq, project.assets, ids)
  if (!asset || texts.length === 0) return
  let out = seq
  for (const id of texts) {
    const put = putClipBehindText(out, project.assets, id, asset)
    if (put === 'locked') {
      useToasts.getState().show('Track is locked', 'danger')
      return
    }
    out = put
  }
  if (out !== seq) updateActiveSequence('Change clip behind text', (sq) => (sq === seq ? out : sq))
  if (ui.playing) return
  const spans = texts.map((id) => stretchOf(out, project.assets, id)).filter((s): s is Stretch => s !== null)
  const headF = Math.floor(ui.playheadS * seq.fps + 1e-6)
  if (spans[0] && !spans.some((s) => headF >= s.startF && headF < s.endF)) setUI({ playheadS: spans[0].startF / seq.fps })
}
