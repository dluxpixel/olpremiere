// The clips of a gym reel follow its texts. His words, 2026-12-22: "I think the clips
// should always be selected by text ... for the first and second cuts, I want it to be the
// normal clip and then switch it to another clip when I add another text ... most ... would
// be just two texts per clip".
//
// PURE, and in whole frames: which clip plays behind which texts when a reel is built
// (spreadClipsByText), and which part of a clip fills a stretch (fillStretch, also used
// when he changes the clip behind one text, state/clipBehindText.ts).

import type { ReelPlan, ReelPlanShot } from '../../electron/reelPlan'

/** How many texts share one clip before the next clip takes over. */
export const TEXTS_PER_CLIP = 2

/** Two measurements of one file's length can disagree by a frame or two. */
const LENGTH_SLACK_F = 2

/** One run of a clip: `n` frames of it from its frame `fromF`. */
export interface Piece {
  fromF: number
  n: number
}

/**
 * The part of a clip `lengthF` frames long that fills `needF` frames. It goes on from
 * `usedF`, where the clip last stopped, so a clip that comes back shows something new; with
 * too little left it takes the clip's last `needF` frames. A clip shorter than the stretch
 * plays again from its start until the stretch is full.
 */
export function fillStretch(lengthF: number, needF: number, usedF = 0): Piece[] {
  if (lengthF < 1 || needF < 1) return []
  if (lengthF >= needF) {
    if (usedF >= lengthF) return [{ fromF: 0, n: needF }]
    return [{ fromF: Math.min(Math.max(0, usedF), lengthF - needF), n: needF }]
  }
  const out: Piece[] = []
  for (let f = 0; f < needF; f += lengthF) out.push({ fromF: 0, n: Math.min(lengthF, needF - f) })
  return out
}

/**
 * The frames where the clip changes: 0, then the start of every `TEXTS_PER_CLIP`th text,
 * then the end of the reel. Two texts that come up on the same frame count as one.
 */
export function clipCuts(textStartsF: readonly number[], endF: number): number[] {
  const starts = [...new Set(textStartsF)].filter((f) => f >= 0 && f < endF).sort((a, b) => a - b)
  const cuts = [0]
  for (let i = TEXTS_PER_CLIP; i < starts.length; i += TEXTS_PER_CLIP) {
    if (starts[i]! > cuts[cuts.length - 1]!) cuts.push(starts[i]!)
  }
  return [...cuts, endF]
}

/**
 * Whether a plan's shots are only there to fill the reel, so the clips may follow the texts:
 * one shot over the whole reel (the clip he picks), or whole clips one after another,
 * starting over (his clips in the reel folder, as the gym reel maker lays them). A plan that
 * cuts its clips anywhere else is an edit of its own and is never touched.
 */
function onlyFills(plan: ReelPlan, lengthsF: ReadonlyMap<string, number>): boolean {
  const f = (s: number): number => Math.round(s * plan.fps)
  const near = (a: number, b: number): boolean => Math.abs(a - b) <= LENGTH_SLACK_F
  const shots = plan.timeline
  let at = 0
  for (const [i, s] of shots.entries()) {
    if (s.src_in !== 0 || !near(f(s.at), at)) return false
    if (s.clip !== plan.clips[i % plan.clips.length]?.id) return false
    if (i < shots.length - 1 && !near(f(s.src_out), lengthsF.get(s.clip) ?? -1)) return false
    at = f(s.at + s.src_out)
  }
  return shots.length > 0 && near(at, f(plan.duration))
}

/**
 * The plan with its clips laid behind its texts: a new clip every two texts, cut on the
 * frame the text comes up, the clips starting over when there are more texts than clips.
 * `lengthsS` is how long each plan clip really is. The same plan comes back when there is
 * nothing to change: one clip, no texts, or shots that are an edit of their own.
 */
export function spreadClipsByText(plan: ReelPlan, lengthsS: Readonly<Record<string, number>>): ReelPlan {
  const fps = plan.fps
  const lengthsF = new Map(plan.clips.map((c) => [c.id, Math.floor((lengthsS[c.id] ?? 0) * fps + 1e-6)]))
  const texts = [...(plan.overlays ?? []), ...plan.titles].map((t) => Math.round(t.at * fps))
  const clips = plan.clips.filter((c) => lengthsF.get(c.id)! >= 1)
  if (clips.length < 2 || texts.length === 0 || !onlyFills(plan, lengthsF)) return plan
  const cuts = clipCuts(texts, Math.round(plan.duration * fps))
  const usedF = new Map<string, number>()
  const timeline: ReelPlanShot[] = []
  for (let i = 0; i + 1 < cuts.length; i++) {
    const id = clips[i % clips.length]!.id
    let at = cuts[i]!
    for (const p of fillStretch(lengthsF.get(id)!, cuts[i + 1]! - at, usedF.get(id))) {
      timeline.push({ clip: id, src_in: p.fromF / fps, src_out: (p.fromF + p.n) / fps, at: at / fps })
      at += p.n
      usedF.set(id, p.fromF + p.n)
    }
  }
  return { ...plan, timeline }
}

/** How many different clips a plan's shots use. */
export const clipsInUse = (plan: ReelPlan): number => new Set(plan.timeline.map((s) => s.clip)).size
