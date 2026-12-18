// What a drop on the window means for a reel plan (the gym reel, 2026-12-18, his
// words: "the clips ill drag in the app later so preapre that too").
//
// PURE: it only sorts the dropped files. A drop that holds a file named
// reel-plan.json is a reel plan, with the videos beside it as its clips (a dragged reel
// folder arrives here already walked into its files, so its plan, its clips and its
// card PNGs come together). Videos dropped while a dropped plan waits for its clip fill
// that plan. Anything else, any other .json included (a project file, a camera's
// metadata), is not ours and goes on to the project and media import as before.

/** The video files a plan clip may be: the same list main checks (electron/reelPlanFile.ts). */
const VIDEO_EXT = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi', '.mts', '.m2ts', '.3gp'])

const extOf = (name: string): string => {
  const dot = name.lastIndexOf('.')
  return dot < 0 ? '' : name.slice(dot).toLowerCase()
}

export const isVideoName = (name: string): boolean => VIDEO_EXT.has(extOf(name))
/** What a reel plan is named, as the gym reel maker writes it (main checks the same name). */
const PLAN_NAME = 'reel-plan.json'
const isPlanName = (name: string): boolean => name.toLowerCase() === PLAN_NAME

export type ReelPlanDrop =
  | { kind: 'plan'; plan: File; clips: File[] }
  | { kind: 'fill'; clips: File[] }
  | null

/**
 * The reel plan reading of a drop, or null when the drop is not one. `waiting` is
 * whether a dropped plan is waiting for its clip.
 */
export function reelPlanDrop(files: readonly File[], waiting: boolean): ReelPlanDrop {
  const plan = files.find((f) => isPlanName(f.name))
  const clips = files.filter((f) => isVideoName(f.name))
  if (plan) return { kind: 'plan', plan, clips }
  if (waiting && clips.length > 0) return { kind: 'fill', clips }
  return null
}
