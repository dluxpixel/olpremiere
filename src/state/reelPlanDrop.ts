// What a drop on the window means for a reel plan (the gym reel, 2026-12-18, his
// words: "the clips ill drag in the app later so preapre that too").
//
// PURE: it only sorts the dropped files. A drop that holds a file named
// reel-plan.json is a reel plan, with the videos beside it as its clips (a dragged reel
// folder arrives here already walked into its files, so its plan, its clips and its
// card PNGs come together). Videos dropped while a dropped plan waits for its clip fill
// that plan. Anything else, any other .json included (a project file, a camera's
// metadata), is not ours and goes on to the project and media import as before.
//
// ⛔ A MIXED DROP IS NOT A FILL. Videos with pictures, music or a project file are
// footage for the edit he is in. Read as a fill, everything but one video was lost
// without a word. The plan just goes on waiting.

/** The video files a plan clip may be: the same list main checks (electron/reelPlanFile.ts). */
const VIDEO_EXT = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi', '.mts', '.m2ts', '.3gp'])

const extOf = (name: string): string => {
  const dot = name.lastIndexOf('.')
  return dot < 0 ? '' : name.slice(dot).toLowerCase()
}

export const isVideoName = (name: string): boolean => VIDEO_EXT.has(extOf(name))
/** What a reel plan is named, as the gym reel maker writes it (main checks the same name). */
const PLAN_NAME = 'reel-plan.json'
export const isReelPlanName = (name: string): boolean => name.toLowerCase() === PLAN_NAME

/** Pictures and sound by name, for a file that comes with no type. */
const OTHER_MEDIA =
  /\.(png|jpe?g|jfif|gif|webp|avif|bmp|heic|heif|tiff?|svg|mp3|wav|m4a|aac|flac|ogg|oga|opus|wma|aiff?)$/i
/** A project file: the same names projectFile.ts opens (isProjectFileName). */
const PROJECT_FILE = /\.(olstudio(\.json)?|olpbak)$/i
/** A file with a place of its own in the edit he is in, so its drop is not for the reel. */
const isForTheEdit = (f: File): boolean =>
  !isVideoName(f.name) && (/^(image|audio)\//.test(f.type) || OTHER_MEDIA.test(f.name) || PROJECT_FILE.test(f.name.trim()))

export type ReelPlanDrop =
  | { kind: 'plan'; plan: File; clips: File[] }
  | { kind: 'fill'; clips: File[] }
  | null

/**
 * The reel plan reading of a drop, or null when the drop is not one. `waiting` is
 * whether a dropped plan is waiting for its clip. `top` is the files dropped themselves
 * or straight inside a dropped folder: only a plan among those makes the drop a reel,
 * the same rule main has (sortDrop in electron/reelPlanFile.ts).
 */
export function reelPlanDrop(files: readonly File[], waiting: boolean, top: readonly File[] = files): ReelPlanDrop {
  const plan = top.find((f) => isReelPlanName(f.name))
  const clips = files.filter((f) => isVideoName(f.name))
  if (plan) return { kind: 'plan', plan, clips }
  if (waiting && clips.length > 0 && !files.some(isForTheEdit)) return { kind: 'fill', clips }
  return null
}
