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
import { nextFreeName } from '../engine/uniqueName'
import type { MediaAsset } from '../engine/types'
import { flushOutgoing, guardRoom, switchTo } from './editTabs'
import { importFiles, useImportProgress } from './mediaActions'
import { listProjects } from './persistence'
import { discardProject } from './projectActions'
import {
  applyReelPlanToProject,
  newReelPlanProject,
  reelPlanProjectName,
  reelPlanRefusalMessage,
} from './reelPlanProject'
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

/** The file name of a dropped plan that waits for its clip, or null. Main holds the plan itself. */
let waitingFor: string | null = null

/** Whether a dropped plan is waiting for its clip: the next drop of videos fills it. */
export function reelPlanIsWaiting(): boolean {
  return waitingFor !== null
}

/** For tests: forget a waiting plan without asking main. */
export function resetReelPlanWaitingForTests(): void {
  waitingFor = null
}

/** He let the waiting plan go. */
export function cancelReelPlanWaiting(): void {
  waitingFor = null
  void window.api?.reelPlanCancelWait()
}

/**
 * Ask for a reel plan, check it, and open it as a new project. Says what happened in
 * a toast either way; resolves when it is done.
 */
export function importReelPlan(): Promise<void> {
  return runImport((api) => api.reelPlanImport())
}

/**
 * A reel plan dragged onto the window, with the videos dragged with it (a dragged reel
 * folder brings both). The videos fill the plan's "ask" clips; when there are too few,
 * the plan waits and says so, and the next videos he drops fill it.
 */
export function importReelPlanDropped(files: File[]): Promise<void> {
  return runImport((api) => api.reelPlanImportDrop(files))
}

/** Videos dropped while a dropped plan waits for its clip. */
export function fillReelPlanDropped(files: File[]): Promise<void> {
  return runImport((api) => api.reelPlanFillDrop(files))
}

/** The toast while a dropped plan waits for its clip, with a way to let it go. */
function sayWaiting(fileName: string, clips: number): void {
  const name = reelPlanProjectName(fileName)
  const what = clips === 1 ? 'the clip' : `${clips} clips`
  useToasts.getState().show(`“${name}” is ready. Drag ${what} for it onto the window`, 'info', {
    label: 'Cancel',
    onClick: cancelReelPlanWaiting,
  })
}

async function runImport(ask: (api: OlApi) => Promise<ReelPlanImportResult>): Promise<void> {
  const show = useToasts.getState().show
  const api = window.api
  if (!api) {
    show('Importing a reel plan needs the desktop app', 'info')
    return
  }
  // A second click while the first is still reading clips would open a second project.
  if (running) return
  if (!guardRoom()) return
  running = true
  let createdId: string | null = null
  let previousId = ''
  try {
    const answer = await ask(api)
    // Main lets a waiting plan go on every answer but "waiting", so this mirrors it.
    waitingFor = answer.status === 'waiting' ? answer.fileName : null
    if (answer.status === 'waiting') {
      sayWaiting(answer.fileName, answer.clips)
      return
    }
    if (answer.status === 'cancelled') return
    if (answer.status === 'refused') {
      console.error('OL Premiere: the reel plan was refused', answer.problems)
      show(reelPlanRefusalMessage(answer.problems), 'danger')
      return
    }
    const { plan, files: clipList, overlays: overlayList = [], fileName } = answer
    // The clips first, then the overlay cards: one read, one import, the ids in this order.
    const files = [...clipList, ...overlayList]

    // The new project first: if the open edit cannot be put away (a collab room, a save
    // that failed, media still coming in) this says so BEFORE any clip is read.
    let taken = new Set<string>()
    try {
      taken = new Set((await listProjects()).map((s) => s.name))
    } catch {
      // Unknown names only cost the plain name, never the import.
    }
    taken.add(useStore.getState().project.name)
    const project = newReelPlanProject(plan, nextFreeName(reelPlanProjectName(fileName), taken))
    previousId = useStore.getState().project.id
    if ((await switchTo(project)) !== 'ok') return
    createdId = project.id

    // Reading holds the import flag, so the edit cannot be left while its clips arrive.
    const clipFiles: File[] = []
    try {
      for (const [i, f] of files.entries()) {
        useImportProgress.setState({ total: files.length, done: i, name: f.name, step: 'Reading', frac: 0 })
        clipFiles.push(await readClipFile(api, f))
      }
    } catch (err) {
      useImportProgress.setState({ total: 0, done: 0, name: '', step: '', frac: 0 })
      throw err
    }

    // Quiet: "done" is said once, after the build, never before it.
    const ids = await importFiles(clipFiles, { quiet: true })
    // The whole plan or nothing: a clip that did not come in (importFiles has said which)
    // would leave a hole in the edit, so the half built project goes.
    if (ids.length !== files.length) {
      const gone = await discardHalfBuilt(project.id, previousId)
      createdId = null
      show(failedMessage('A clip of the reel plan could not be imported', gone), 'danger')
      return
    }

    const live = useStore.getState().project
    if (live.id !== project.id) throw new Error('the new project is no longer the open edit')
    const assets: Record<string, MediaAsset> = {}
    clipList.forEach((f, i) => {
      assets[f.id] = live.assets[ids[i]]
    })
    const overlays = overlayList.map((_, i) => live.assets[ids[clipList.length + i]])
    const loopClips = new Set(clipList.filter((f) => f.chosen).map((f) => f.id))
    const warnings: string[] = []
    useStore.getState().dispatch('Import reel plan', (p) => {
      const built = applyReelPlanToProject(p, plan, assets, { overlays, loopClips })
      warnings.push(...built.warnings)
      return built.project
    })
    // Written the app's normal way (the database and the project file), now.
    if (!(await flushOutgoing(true))) return
    createdId = null
    describeResult(plan, project.name, warnings)
  } catch (err) {
    console.error('OL Premiere: the reel plan could not be imported', err)
    const gone = createdId === null ? 'gone' : await discardHalfBuilt(createdId, previousId)
    show(failedMessage('The reel plan could not be imported', gone), 'danger')
  } finally {
    running = false
  }
}

function describeResult(plan: ReelPlan, name: string, warnings: string[]): void {
  const show = useToasts.getState().show
  for (const w of warnings) console.warn('OL Premiere: reel plan:', w)
  const shots = plan.timeline.length
  const cards = plan.overlays?.length ?? 0
  const cardWords = cards > 0 ? ` and ${cards} ${cards === 1 ? 'card' : 'cards'}` : ''
  show(
    warnings.length > 0
      ? `Built “${name}” from the reel plan. ${warnings[0]}${warnings.length > 1 ? ` And ${warnings.length - 1} more.` : ''}`
      : `Built “${name}” from the reel plan: ${shots} ${shots === 1 ? 'shot' : 'shots'}${cardWords}`,
    warnings.length > 0 ? 'info' : 'success',
  )
}
