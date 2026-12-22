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
import { evalChannel } from '../engine/keyframes'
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

/** How much of a clip says how loud the reel is just before or after it. Longer than a fade out. */
const NEARBY_S = 2

/**
 * How loud a clip is set between two times. Where he drew its volume, the loudest it gets just
 * there (turned down under a song stays down), or in its nearest bit when it does not play
 * there at all: a clip added after the end is as loud as the reel was, not as its last fade.
 */
function levelOf(c: Clip, fromS: number, toS: number): number {
  const drawn = c.keyframes?.volume
  if (!drawn?.length) return c.audioGainDb
  const lengthS = clipEndS(c) - c.startS
  let a = Math.max(0, fromS - c.startS)
  let b = Math.min(clipEndS(c), toS) - c.startS
  if (b <= a) [a, b] = b <= 0 ? [0, Math.min(NEARBY_S, lengthS)] : [Math.max(0, lengthS - NEARBY_S), lengthS]
  const at = (t: number): number => evalChannel(drawn, t, c.audioGainDb)
  return Math.max(at(a), at(b), ...drawn.filter((k) => k.t > a && k.t < b).map((k) => k.value))
}

/** The clips on the sound lines that belong to a picture. */
const soundsOf = (seq: Sequence, picture: Clip): Clip[] =>
  picture.linkId === undefined ? [] : seq.tracks.flatMap((t) => (t.kind === 'audio' ? t.clips.filter((c) => c.linkId === picture.linkId) : []))

function soundOf(seq: Sequence, clip: Clip, fromS: number, toS: number): Sound {
  if (clip.linkId === undefined) return clip.ownAudioOff ? { kind: 'silent' } : { kind: 'own', gainDb: levelOf(clip, fromS, toS) }
  const [a] = soundsOf(seq, clip)
  const line = a && seq.tracks.find((t) => t.clips.includes(a))
  return line ? { kind: 'linked', trackId: line.id, gainDb: levelOf(a, fromS, toS), enabled: a.enabled } : { kind: 'silent' }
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

  // The sound to copy: of the clip that goes (the one seen longest that still has its sound),
  // else of the nearest one filmed with any. A clip filmed without sound says nothing about
  // how loud the next one is.
  const heard = (c: Clip): boolean => assets[c.assetId]?.hasAudio === true
  const voicesOf = (c: Clip): Clip[] => (!heard(c) ? [] : c.linkId !== undefined ? soundsOf(seq, c).filter(reaches) : c.ownAudioOff ? [] : [c])
  const longest = [...behind].sort((a, b) => seenF(b, s, fps) - seenF(a, s, fps))
  const near = [...v1.clips].sort((a, b) => Math.abs(a.startS - startS) - Math.abs(b.startS - startS))
  // A picture that plays its own sound cannot say where the new sound stops (heardS, below), so
  // a short bit of one never speaks for the longer muted clip beside it.
  const usual = [...longest, ...near].find(heard)
  const model = longest.find((c) => voicesOf(c).length > 0 && (c === usual || c.linkId !== undefined)) ?? usual
  const a1 = seq.tracks.find((t) => t.kind === 'audio')
  // The clip was here and its sound was not: he took it out, or cut it off before this text.
  const silent = model !== undefined && behind.includes(model) && voicesOf(model).length === 0
  const sound: Sound = silent
    ? { kind: 'silent' }
    : model
      ? soundOf(seq, model, startS, endS)
      : a1
        ? { kind: 'linked', trackId: a1.id, gainDb: 0, enabled: true }
        : { kind: 'own', gainDb: 0 }
  // Where he cut the old sound shorter than its picture, the new one is quiet there too.
  const [first, last] = [behind[0], behind[behind.length - 1]]
  const voices = behind.flatMap(voicesOf)
  const quietIn = voices.length && heard(first!) ? Math.max(0, Math.min(...voices.map((c) => c.startS)) - Math.max(startS, first!.startS)) : 0
  const quietOut = voices.length && heard(last!) ? Math.max(0, Math.min(endS, clipEndS(last!)) - Math.max(...voices.map(clipEndS))) : 0
  const heardS = { from: startS + quietIn, to: endS - quietOut }
  // A fade that began or ended in this stretch, picture and sound each their own, stays.
  const fades = (clips: readonly Clip[]): { inS: number; outS: number } => {
    const from = clips.length ? clips.reduce((a, b) => (b.startS < a.startS ? b : a)) : undefined
    const to = clips.length ? clips.reduce((a, b) => (clipEndS(b) > clipEndS(a) ? b : a)) : undefined
    return { inS: from && from.startS >= startS - EPS ? from.fadeInS : 0, outS: to && clipEndS(to) <= endS + EPS ? to.fadeOutS : 0 }
  }
  const pictureFades = fades(behind)
  const voiceFades = fades(voices)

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
  const pictures: Id[] = []
  const sounds: Id[] = []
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
        sounds.push(voice.id)
      }
    }
    pictures.push(picture.id)
    next = { ...next, tracks: next.tracks.map((t) => (t.id === v1.id ? { ...t, clips: inOrder([...t.clips, picture]) } : t)) }
    atF += p.n
  }
  const faded = (c: Clip): Clip => {
    const [made, f] = pictures.includes(c.id) ? [pictures, pictureFades] : [sounds, voiceFades]
    const i = made.indexOf(c.id)
    if (i < 0 || (f.inS === 0 && f.outS === 0)) return c
    const lengthS = clipEndS(c) - c.startS
    return { ...c, fadeInS: i === 0 ? Math.min(f.inS, lengthS) : 0, fadeOutS: i === made.length - 1 ? Math.min(f.outS, lengthS) : 0 }
  }
  return recomputeDuration({ ...next, tracks: next.tracks.map((t) => (cuttable(t) ? { ...t, clips: t.clips.map(faded) } : t)) })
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

/**
 * Let the reel's last picture run on to `toS`, with the sound that ends with it, as far as its
 * video goes. Sound on a line he locked holds the pair as it is.
 */
function runOn(seq: Sequence, assets: Assets, last: Clip, toS: number): Sequence {
  if (groupLocked(seq, last.id)) return seq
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
  // Not for one frame: End, and a reel played out, leave the playhead on its last frame, and a
  // text pasted there comes after the reel.
  const midText = endF - s.startF > 1
  const bin = videosToPick(assets)
  const at = bin.findIndex((a) => a.id === last.assetId)
  const asset = midText || run < TEXTS_PER_CLIP ? lastAsset : bin[(at + 1) % bin.length]
  if (lastAsset?.kind !== 'video' || !asset || v1.locked) return seq
  // Where his own video on a line above is the picture already, nothing goes under it: only
  // the time it leaves open is filled.
  const freeF = Math.max(endF, s.startF)
  const openF = Math.round(coveredTo(seq, assets, freeF / seq.fps) * seq.fps)
  if (openF >= s.endF) return seq
  if (openF > freeF) {
    const put = layOver(seq, assets, { startF: openF, endF: s.endF }, asset)
    return put === 'locked' ? seq : put
  }
  // Half over the picture already: the same shot runs on under it, never a cut mid text. A
  // moment after the end: it runs on up to the text, so nothing goes black in between.
  const onF = midText ? s.endF : s.startF - endF <= Math.round(FOLLOWS_ON_S * seq.fps) ? Math.max(s.startF, endF) : endF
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

/** The videos he sees on a line above V1. */
const shownVideos = (t: Track, assets: Assets): Clip[] => (t.muted ? [] : t.clips.filter((c) => c.enabled && assets[c.assetId]?.kind === 'video'))

/** Up to when his own videos on the lines above V1 fill the picture, from `fromS` on without a break. */
function coveredTo(seq: Sequence, assets: Assets, fromS: number): number {
  return inOrder(
    videoTracks(seq)
      .slice(1)
      .flatMap((t) => shownVideos(t, assets)),
  ).reduce((toS, c) => (c.startS <= toS + EPS ? Math.max(toS, clipEndS(c)) : toS), fromS)
}

/** The highest line above V1 with a video on it that shows between two times: its place among the video lines, or 0. */
function videoAbove(seq: Sequence, assets: Assets, fromS: number, toS: number): number {
  const shows = (c: Clip): boolean => c.startS < toS - EPS && clipEndS(c) > fromS + EPS
  return videoTracks(seq).reduce((top, t, i) => (i > 0 && shownVideos(t, assets).some(shows) ? i : top), 0)
}

/**
 * Where a new text goes in a reel of cards: the first line above the clips that is free just
 * then, else a new one. Never a hidden line, and never under a video, where he would not see
 * it. It never moves along to where the cards leave room: his text belongs at the time he put it.
 */
export function lineForNewText(seq: Sequence, assets: Assets, startS: number, durationS: number): { seq: Sequence; trackId: Id } {
  const free = videoTracks(seq)
    .slice(videoAbove(seq, assets, startS, startS + durationS) + 1)
    .find((t) => !t.locked && !t.muted && !isCaptionTrack(t) && canPlace(t, startS, durationS))
  if (free) return { seq, trackId: free.id }
  const grown = addTrack(seq, 'video')
  return { seq: grown, trackId: grown.tracks.find((t) => !seq.tracks.includes(t))!.id }
}

/** A text on screen for less than this has not been read: a new one there comes before it, not after it. */
const BEGUN_S = 1
/** A new text on screen for at least this long does not need any time of the text after it. */
const ENOUGH_S = 1.5
/** A card he made smaller than this share of the frame is a picture in a corner, not a text. */
const CARD_SCALE = 0.5

/**
 * Room for a text he adds while the reel is showing one of its own: they take turns, never two at
 * once. His words, 2026-12-22: "Automatically, when the text disappears, a new one comes in." The
 * text that is up goes when his comes, and his stays until the next one comes in. One that has only
 * just come up waits for his instead. Where that leaves his too short, the next one starts a little
 * later, and keeps at least half its time. The reel stays as long as it is, clips and all.
 *
 * Null where there is nothing to make room on: no text up or coming, the cards' line locked or
 * hidden, or something else on that line. Then he gets a line of its own (lineForNewText). One
 * full frame picture alone is a logo or a border over the whole video, and is never cut.
 */
export function turnForNewText(
  seq: Sequence,
  assets: Assets,
  startS: number,
  durationS: number,
): { seq: Sequence; trackId: Id; startS: number; durationS: number } | null {
  const lines = videoTracks(seq)
  const card = (c: Clip): boolean => c.enabled && c.transform.scale >= CARD_SCALE && isCard(c, seq, assets)
  const i = lines.findIndex((t, k) => k > 0 && t.clips.filter(card).length > 1)
  const line = lines[i]
  if (!line || line.locked || line.muted) return null
  const f = (s: number): number => Math.round(s * seq.fps)
  const texts = inOrder(line.clips.filter((c) => card(c) || (c.enabled && isTitleClip(c))))
  // The frame he is looking at, also when the playhead stands between two.
  const wantF = Math.floor(startS * seq.fps + EPS)
  const up = texts.find((t) => f(t.startS) <= wantF && wantF < f(clipEndS(t)))
  const read = up !== undefined && wantF - f(up.startS) >= f(BEGUN_S)
  const startF = up && !read ? f(up.startS) : wantF
  const next = texts.find((t) => f(t.startS) >= startF)
  let endF = Math.max(startF + f(durationS), read ? f(clipEndS(up)) : 0)
  if (next && f(next.startS) < endF) {
    const nextF = f(next.startS)
    endF = nextF - startF >= f(ENOUGH_S) ? nextF : Math.min(endF, nextF + Math.floor((f(clipEndS(next)) - nextF) / 2))
  } else if (!up) return null
  if (endF <= startF || videoAbove(seq, assets, startF / seq.fps, endF / seq.fps) > i) return null
  let out = read ? trimClipTo(seq, assets, up.id, 'out', startF / seq.fps) : seq
  if (next && f(next.startS) < endF) out = trimClipTo(out, assets, next.id, 'in', endF / seq.fps)
  const at = { startS: startF / seq.fps, durationS: (endF - startF) / seq.fps }
  const free = videoTracks(out)[i]!
  return canPlace(free, at.startS, at.durationS) ? { seq: out, trackId: free.id, ...at } : null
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
