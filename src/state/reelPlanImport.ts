// "Import reel plan...": the entry point of the gym auto edit (phase 1).
//
// The plan is checked in main (electron/reelPlanFile.ts); a plan with ANY problem comes
// back refused and nothing here runs. A good plan becomes a NEW project in a new tab,
// the way New project does it: the open edit autosaves and stays in its tab, it is never
// overwritten. Its clips come in through the app's own media import, so thumbnails, the
// disk mirror, HDR and remux handling are the ones every import gets. The layout is the
// mapper's (reelPlanProject.ts). It is saved by the app's own save, and this file writes
// no project format of its own.

import type { OlApi, ReelPlanClipFile, ReelPlanImportResult } from '../../electron/ipc-types'
import type { ReelPlan } from '../../electron/reelPlan'
import { clipsInUse, spreadClipsByText, TEXTS_PER_CLIP } from '../engine/clipsByText'
import { plural } from '../engine/plural'
import { nextFreeName } from '../engine/uniqueName'
import type { MediaAsset } from '../engine/types'
import { useCollab } from '../collab/collabControl'
import { flushOutgoing, guardRoom, switchTo } from './editTabs'
import { importFiles, useImportProgress } from './mediaActions'
import { listProjects } from './persistence'
import { discardProject } from './projectActions'
import { applyReelPlanToProject, newReelPlanProject, reelPlanRefusalMessage } from './reelPlanProject'
import { useStore } from './store'
import { useToasts } from './toasts'

/** How much of a clip main hands over per call; the same size the remux stream uses. */
const CHUNK = 8 * 1024 * 1024

/** A clip of the approved plan, read from main in pieces into one File. */
async function readClipFile(api: OlApi, f: ReelPlanClipFile): Promise<File> {
  const parts: Blob[] = []
  for (let offset = 0; offset < f.size; offset += CHUNK) {
    const length = Math.min(CHUNK, f.size - offset)
    // Each piece becomes a Blob at once, so the browser can keep it off the heap.
    parts.push(new Blob([await api.reelPlanReadClip(f.id, offset, length)]))
  }
  return new File(parts, f.name, { type: f.mime })
}

let running = false

/**
 * Throw away the project this import made, when the import cannot finish. Back to the
 * edit he was in first, then the half built one is deleted outright: no Undo toast, no
 * Projects row, no media left in the store. It is not one of his projects, so it does not
 * go through the delete he can take back. 'gone' when it is done; 'open' when the way back
 * was refused, so the half built project is still the open edit; 'left' when he is back
 * in his edit but the delete failed, so it may still be listed in Projects.
 */
async function discardHalfBuilt(createdId: string, previousId: string): Promise<'gone' | 'open' | 'left'> {
  try {
    if ((await switchTo(previousId)) !== 'ok') return 'open'
  } catch (err) {
    console.error('OL Premiere: could not go back from the half built reel project', err)
    return 'open'
  }
  try {
    await discardProject(createdId)
    return 'gone'
  } catch (err) {
    console.error('OL Premiere: the half built reel project could not be removed', err)
    return 'left'
  }
}

/** The toast after an import that could not finish, by what became of its project. */
function failedMessage(why: string, gone: 'gone' | 'open' | 'left'): string {
  if (gone === 'gone') return `${why}, so no project was made`
  if (gone === 'open') return `${why}, and the half built project is still open`
  return `${why}. A half built project may remain in Projects`
}

/** A dropped plan that waits for its clip: its name, and how many videos it still needs. */
interface WaitingPlan {
  name: string
  clips: number
}
/** The plan that waits, or null. Main holds the plan itself; this mirrors it. */
let waitingFor: WaitingPlan | null = null

/** The one toast that says a plan waits, so a new one takes the old one's place. */
const WAITING_KEY = 'reel-plan-waiting'
/** A day: long enough to go and film the clip. When it runs out the wait ends with it. */
const WAITING_MS = 24 * 60 * 60 * 1000
/** How long a toast that names files he still has to do something about stays up. */
const LONG_MS = 12_000
/** How many unused videos are named before the rest are counted. */
const UNUSED_SHOWN = 3

/** Whether a dropped plan is waiting for its clip: the next drop of videos fills it. */
export function reelPlanIsWaiting(): boolean {
  return waitingFor !== null
}

/**
 * The name of the reel the next dropped clip goes into, or null. A reel opens as a new
 * project, which a collab room refuses, so in a room a dropped clip is footage for the
 * edit he is in: read as a fill, it was refused and never imported.
 */
export function reelWaitingForDrop(): string | null {
  return waitingFor !== null && useCollab.getState().session === null ? waitingFor.name : null
}

/** For tests: forget a waiting plan without asking main. */
export function resetReelPlanWaitingForTests(): void {
  waitingFor = null
}

/** Nothing waits any more on the page: the plan is forgotten and its toast goes. */
function forgetWaiting(): void {
  waitingFor = null
  useToasts.getState().dismissKey(WAITING_KEY)
}

/** The waiting plan is let go, here and in main: he cancelled it, or its reel is built. */
export function cancelReelPlanWaiting(): void {
  forgetWaiting()
  void window.api?.reelPlanCancelWait()
}

/**
 * Ask for a reel plan, check it, and open it as a new project. Says what happened in
 * a toast either way; resolves when it is done.
 */
export function importReelPlan(): Promise<void> {
  return runImport('button', (api) => api.reelPlanImport())
}

/**
 * A reel plan dragged onto the window, with the videos dragged with it (a dragged reel
 * folder brings both). The videos fill the plan's "ask" clips; when there are too few,
 * the plan waits and says so, and the next videos he drops fill it.
 */
export function importReelPlanDropped(files: File[]): Promise<void> {
  return runImport('drop', (api) => api.reelPlanImportDrop(files))
}

/** Videos dropped while a dropped plan waits for its clip. */
export function fillReelPlanDropped(files: File[]): Promise<void> {
  return runImport('fill', (api) => api.reelPlanFillDrop(files))
}

/**
 * The toast while a dropped plan waits for its clip, with a way to let it go.
 *
 * ⛔ IT STAYS UP AS LONG AS THE PLAN WAITS. It used to go after 7 seconds while the plan
 * went on waiting, and a video dropped an hour later for another edit went into the
 * forgotten reel. Closing it without Cancel ends the wait too, for the same reason.
 */
function sayWaiting({ name, clips }: WaitingPlan): void {
  // One is enough to build it, and a gym reel takes more: they change with its texts.
  const what = clips === 1 ? 'your clip or clips' : `${clips} clips`
  useToasts.getState().show(
    `“${name}” is ready. Drag ${what} for it onto the window`,
    'info',
    { label: 'Cancel', onClick: cancelReelPlanWaiting },
    { durationMs: WAITING_MS, replaceKey: WAITING_KEY, onClose: cancelReelPlanWaiting },
  )
}

/** `from` is how it was asked for: the menu button, a dropped plan, or videos for a waiting plan. */
async function runImport(
  from: 'button' | 'drop' | 'fill',
  ask: (api: OlApi) => Promise<ReelPlanImportResult>,
): Promise<void> {
  const show = useToasts.getState().show
  const api = window.api
  if (!api) {
    show('Importing a reel plan needs the desktop app', 'info')
    return
  }
  // A second click while the first is still reading clips would open a second project.
  // Files he dropped are never let go in silence, though.
  if (running) {
    if (from !== 'button') show('Another reel is still being built. Drop this one again when it is done', 'info')
    return
  }
  if (!guardRoom()) return
  running = true
  let createdId: string | null = null
  let previousId = ''
  try {
    // Main lets a waiting plan go when another import starts, so this mirrors it.
    if (from !== 'fill') forgetWaiting()
    const answer = await ask(api)
    if (answer.status === 'cancelled') return
    if (answer.otherPlans) sayOtherPlans(answer.otherPlans)
    if (answer.status === 'waiting') {
      // The maker's own preview, or a clip it already has: say so, or the drop looks ignored.
      if (from === 'fill' && waitingFor?.clips === answer.clips) {
        show(`That drop held no new clip for “${answer.name}”, so it still waits`, 'info')
      }
      // Its toast goes up at the end, below.
      waitingFor = { name: answer.name, clips: answer.clips }
      return
    }
    if (answer.status === 'refused') {
      if (!answer.waiting) forgetWaiting()
      console.error('OL Premiere: the reel plan was refused', answer.problems)
      show(reelPlanRefusalMessage(answer.problems), 'danger')
      return
    }
    const { plan: asked, files: clipList, overlays: overlayList = [], name, unused = [] } = answer
    // It has its clip, so nothing is asked of him while the reel is built. The plan itself
    // is kept until it is: whatever stops the build puts the toast back up, below.
    useToasts.getState().dismissKey(WAITING_KEY)
    // What the reel cannot be built without comes first: the clips its shots name, then the
    // overlay cards, one import, the ids in this order. The other videos he gave it come after.
    const named = new Set(asked.timeline.map((s) => s.clip))
    const needed = clipList.filter((f) => named.has(f.id))
    const extra = clipList.filter((f) => !named.has(f.id))
    const files = [...needed, ...overlayList, ...extra]

    // The new project first: if the open edit cannot be put away (a collab room, a save
    // that failed, media still coming in) this says so BEFORE any clip is read.
    let taken = new Set<string>()
    try {
      taken = new Set((await listProjects()).map((s) => s.name))
    } catch {
      // Unknown names only cost the plain name, never the import.
    }
    taken.add(useStore.getState().project.name)
    const project = newReelPlanProject(asked, nextFreeName(name, taken))
    previousId = useStore.getState().project.id
    if ((await switchTo(project)) !== 'ok') return
    createdId = project.id

    // Reading holds the import flag, so the edit cannot be left while its clips arrive.
    const clipFiles: File[] = []
    const extraFiles: { id: string; file: File }[] = []
    try {
      for (const [i, f] of files.entries()) {
        useImportProgress.setState({ total: files.length, done: i, name: f.name, step: 'Reading', frac: 0 })
        if (i < files.length - extra.length) clipFiles.push(await readClipFile(api, f))
        else {
          try {
            extraFiles.push({ id: f.id, file: await readClipFile(api, f) })
          } catch (err) {
            console.error('OL Premiere: an extra video of the reel plan could not be read', err)
            show(`“${f.name}” could not be read, so the reel is built without it`, 'danger')
          }
        }
      }
    } catch (err) {
      useImportProgress.setState({ total: 0, done: 0, name: '', step: '', frac: 0 })
      throw err
    }

    // Quiet: "done" is said once, after the build, never before it.
    const ids = await importFiles(clipFiles, { quiet: true })
    // The whole plan or nothing: a clip that did not come in (importFiles has said which)
    // would leave a hole in the edit, so the half built project goes.
    if (ids.length !== clipFiles.length) {
      const gone = await discardHalfBuilt(project.id, previousId)
      createdId = null
      show(failedMessage('A clip of the reel plan could not be imported', gone), 'danger')
      return
    }

    // One by one, so one that will not come in (importFiles says which) costs only itself.
    const extraIds: [string, string | undefined][] = []
    for (const e of extraFiles) extraIds.push([e.id, (await importFiles([e.file], { quiet: true }))[0]])

    const live = useStore.getState().project
    if (live.id !== project.id) throw new Error('the new project is no longer the open edit')
    const assets: Record<string, MediaAsset> = {}
    needed.forEach((f, i) => {
      assets[f.id] = live.assets[ids[i]]
    })
    for (const [clipId, assetId] of extraIds) if (assetId !== undefined) assets[clipId] = live.assets[assetId]
    const overlays = overlayList.map((_, i) => live.assets[ids[needed.length + i]])
    const loopClips = new Set(clipList.filter((f) => f.chosen).map((f) => f.id))
    // Several clips follow the texts, a new one every two texts. Only now: how long each one
    // is shows what is left of it when it comes back.
    const plan = spreadClipsByText(asked, Object.fromEntries(clipList.map((f) => [f.id, assets[f.id]?.durationS ?? 0])))
    const warnings: string[] = []
    useStore.getState().dispatch('Import reel plan', (p) => {
      const built = applyReelPlanToProject(p, plan, assets, { overlays, loopClips })
      warnings.push(...built.warnings)
      return built.project
    })
    // The reel is built, so its plan waits for nothing more. Not a moment before: a plan
    // forgotten when the clip was dropped was lost when the open edit could not be left.
    if (waitingFor !== null) cancelReelPlanWaiting()
    // Written the app's normal way (the database and the project file), now.
    if (!(await flushOutgoing(true))) return
    createdId = null
    const onIt = new Set(plan.timeline.map((s) => s.clip))
    const spare = clipList.filter((f) => assets[f.id] && !onIt.has(f.id)).map((f) => f.name)
    describeResult(plan, plan !== asked, project.name, warnings, unused, spare)
  } catch (err) {
    console.error('OL Premiere: the reel plan could not be imported', err)
    const gone = createdId === null ? 'gone' : await discardHalfBuilt(createdId, previousId)
    show(failedMessage('The reel plan could not be imported', gone), 'danger')
  } finally {
    running = false
    // Still waiting, however it got here: a new plan, too few videos, or a reel that
    // could not be built.
    if (waitingFor !== null) sayWaiting(waitingFor)
  }
}

/** A drop held more than one reel plan: only the first is used, and he is told. */
function sayOtherPlans(n: number): void {
  const rest = n === 1 ? 'The other one was not, so drop it on its own' : `The other ${n} were not, so drop them one at a time`
  useToasts.getState().show(`Only the first reel in that drop was read. ${rest}`, 'info', undefined, { durationMs: LONG_MS })
}

/** The first few names, and how many more there are. */
function fewNames(names: readonly string[]): string {
  const more = names.length - UNUSED_SHOWN
  return names.slice(0, UNUSED_SHOWN).join(', ') + (more > 0 ? ` and ${more} more` : '')
}

/** The dropped videos the plan had no place for, in words. Empty when there are none. */
function unusedWords(unused: readonly string[]): string {
  if (unused.length === 0) return ''
  return `${plural(unused.length, 'other video')} ${unused.length === 1 ? 'was' : 'were'} not used: ${fewNames(unused)}`
}

/** The videos that came in and are behind no text yet, in words. Empty when there are none. */
function spareWords(spare: readonly string[]): string {
  if (spare.length === 0) return ''
  return `${plural(spare.length, 'more video')} ${spare.length === 1 ? 'is' : 'are'} behind no text yet: ${fewNames(spare)}`
}

function describeResult(
  plan: ReelPlan,
  byText: boolean,
  name: string,
  warnings: string[],
  unused: readonly string[],
  spare: readonly string[],
): void {
  const show = useToasts.getState().show
  for (const w of warnings) console.warn('OL Premiere: reel plan:', w)
  const shots = plan.timeline.length
  const cards = plan.overlays?.length ?? 0
  const cardWords = cards > 0 ? ` and ${cards} ${cards === 1 ? 'card' : 'cards'}` : ''
  const built =
    warnings.length > 0
      ? `Built “${name}” from the reel plan. ${warnings[0]}${warnings.length > 1 ? ` And ${warnings.length - 1} more.` : ''}`
      : byText
        ? `Built “${name}”: ${plural(clipsInUse(plan), 'clip')}, a new one every ${TEXTS_PER_CLIP} texts. Click a text to change the clip behind it`
        : `Built “${name}” from the reel plan: ${shots} ${shots === 1 ? 'shot' : 'shots'}${cardWords}`
  const left = [spareWords(spare), unusedWords(unused)].filter((w) => w !== '').join('. ')
  show(
    left === '' ? built : `${built}${built.endsWith('.') ? '' : '.'} ${left}`,
    warnings.length > 0 ? 'info' : 'success',
    undefined,
    left === '' && !byText ? undefined : { durationMs: LONG_MS },
  )
}
