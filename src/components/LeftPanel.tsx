import { Captions, Film, FolderOpen, Image as ImageIcon, Music, Plus, Sparkles, Trash2, Upload, Wand2 } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { LOOK_EFFECTS, TOOL_EFFECTS } from '../engine/effects/registry'
import { filterEffects, matchesQuery } from '../engine/effects/search'
import { TRANSITION_KINDS, TRANSITION_LABELS } from '../engine/render/types'
import { formatTimecode } from '../engine/timecode'
import { activeSequence, type MediaAsset } from '../engine/types'
import { useBlobUrl } from '../state/blobUrls'
import { addTitleFromShelf } from '../state/titleActions'
import { TITLE_SHELF } from '../state/titleShelf'
import { entriesOf, filesOf } from './dropWalk'
import { useHoverScrub } from './useHoverScrub'
import { WordsTab } from './WordsTab'
import { createArmedDelete, type ArmedDelete } from './armedDelete'
import { CaptionsTab } from './CaptionsTab'
import { applyEffectToAllClips } from '../state/bulkEdits'
import { applyEffectToClips, applyTransitionToSelection, transitionPictureCount } from '../state/bulkEdits'
import { openContextMenu, type MenuItem } from '../state/contextMenu'
import { ASSET_MIME, EFFECT_MIME, TITLE_MIME, TRANSITION_MIME, setDragRecord } from '../state/dnd'
import { isInLibrary, saveAssetToLibrary, useLibrary } from '../state/library'
import { oneClickSaveHint, saveToCategoryItems } from '../state/libraryMenus'
import { LibraryTab } from './LibraryTab'
import { healArrivedBlob, useMediaSync } from '../collab/mediaSync'
import { useCollab } from '../collab/collabControl'
import { deleteAsset, importFiles, insertAssetAtPlayhead, removeUnusedAssets, unusedAssetCount, useImportProgress } from '../state/mediaActions'
import { showPhoneTab } from './PhoneShell'
import { importProjectFromFile, routeDroppedFiles } from '../state/projectFile'
import { isReelPlanName, reelPlanDrop } from '../state/reelPlanDrop'
import { fillReelPlanDropped, importReelPlanDropped, reelWaitingForDrop } from '../state/reelPlanImport'
import { matchFilesToMissing, missingMedia, relink, relinkSummary, type MissingAsset } from '../state/relinkMedia'
import { healProjectMedia, useMediaHeal } from '../state/mediaMirror'
import { mediaPutBack, putBackHealed } from '../state/mediaPutBack'
import { useToasts } from '../state/toasts'
import { applyJettismLook, applyPunchyGradeToClips } from '../state/lookActions'
import { useStore, type LeftTab } from '../state/store'
import { putBlob } from '../state/persistence'
import { Button } from '../ui/Button'
import { plural } from '../engine/plural'

/**
 * Room media status: live transfers plus assets nobody in the room has bytes
 * for - each with a Locate button that heals the asset in place (same blob
 * key, so every clip using it lights up immediately and then uploads for the
 * rest of the room).
 */
function MediaSyncBanner() {
  const inRelayRoom = useCollab((s) => s.mode === 'relay')
  // Select the RAW arrays (stable identities) - deriving inside the selector
  // returns a new array per call and useSyncExternalStore loops forever on it.
  const rawTransfers = useMediaSync((s) => s.transfers)
  const missing = useMediaSync((s) => s.missing)
  const transfers = rawTransfers.map((t) => t.split('|')[1])
  const locateRef = useRef<HTMLInputElement>(null)
  const [locating, setLocating] = useState<{ blobKey: string; assetId: string } | null>(null)

  if (!inRelayRoom || (transfers.length === 0 && missing.length === 0)) return null
  return (
    <div
      data-testid="media-sync-banner"
      className="mx-2 mb-1 flex flex-col gap-1 rounded-overlay border border-border bg-bg-elevated px-2 py-1.5 text-[11px]"
    >
      {transfers.map((t) => (
        <div key={t} className="text-text-secondary">
          ⏳ {t}
        </div>
      ))}
      {missing.map((m) => (
        <div key={m.assetId} className="flex items-center justify-between gap-2">
          <span className="truncate text-text-secondary" title={m.name}>
            ⚠ {m.name}: no one in the room has this file
          </span>
          <button
            data-testid={`locate-${m.assetId}`}
            className="shrink-0 rounded-field border border-border px-1.5 py-0.5 text-accent hover:border-accent"
            onClick={() => {
              setLocating({ blobKey: m.blobKey, assetId: m.assetId })
              locateRef.current?.click()
            }}
          >
            Locate
          </button>
        </div>
      ))}
      <input
        ref={locateRef}
        type="file"
        accept="video/*,audio/*,image/*"
        className="hidden"
        onChange={(e) => {
          const file = e.currentTarget.files?.[0]
          e.currentTarget.value = ''
          if (!file || !locating) return
          const { blobKey, assetId } = locating
          setLocating(null)
          void putBlob(blobKey, file).then(() => healArrivedBlob(blobKey, assetId))
        }}
      />
    </div>
  )
}

function Tab({ tab, label }: { tab: LeftTab; label: string }) {
  const active = useStore((s) => s.ui.leftTab === tab)
  const setUI = useStore((s) => s.setUI)
  return (
    <button
      role="tab"
      aria-selected={active}
      onClick={() => setUI({ leftTab: tab })}
      data-testid={`tab-${tab}`}
      className={`h-6 shrink-0 rounded-field px-1.5 text-[12px] font-medium transition-colors duration-[120ms] ${
        active ? 'bg-accent-quiet text-accent' : 'text-text-secondary hover:text-text-primary'
      }`}
    >
      {label}
    </button>
  )
}

/** Pictures or sound in the drag: those go to the edit he is in, never to a waiting reel. */
const dragHoldsOtherMedia = (e: DragEvent): boolean =>
  Array.from(e.dataTransfer?.items ?? []).some((i) => /^(image|audio)\//.test(i.type))

/**
 * Window-level OS file drag: what a drop would do, in words, while a Files drag hovers
 * the app, else null. Drop anywhere imports.
 */
function useOsFileDrop(): string | null {
  const [dragging, setDragging] = useState<string | null>(null)
  useEffect(() => {
    // dragenter/dragleave fire per nested element, so track depth.
    let depth = 0
    const hasFiles = (e: DragEvent): boolean => e.dataTransfer?.types.includes('Files') ?? false
    const onEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      depth += 1
      const reel = dragHoldsOtherMedia(e) ? null : reelWaitingForDrop()
      setDragging(reel === null ? 'Drop to import' : `Drop the clip for “${reel}”`)
    }
    const onOver = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    }
    const onLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return
      depth = Math.max(0, depth - 1)
      if (depth === 0) setDragging(null)
    }
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      depth = 0
      setDragging(null)
      // Folders open: a dropped folder used to arrive as one typeless File and
      // be called unsupported. The entries are grabbed now, while the drop is
      // still readable, and walked after (dropWalk.ts).
      const dropped = entriesOf(e.dataTransfer)
      // The files as dropped, a folder as the folder itself: a reel folder reaches the
      // reel plan import by its own path, whatever its walked files say.
      const topLevel = Array.from(e.dataTransfer?.files ?? [])
      void (async () => {
        const files = dropped.entries.length > 0 ? await filesOf(dropped.entries) : dropped.files
        if (files.length === 0) return
        // A reel plan (a .json, or a reel folder holding one) builds the reel, its
        // videos filling the plan's clip; videos dropped while a plan waits for its
        // clip fill it (reelPlanDrop.ts). A plan deeper down does not count: a footage
        // folder that happens to hold a reel somewhere is still footage.
        const top =
          dropped.entries.length > 0 && files.some((f) => isReelPlanName(f.name)) ? await filesOf(dropped.entries, 1) : files
        const reel = reelPlanDrop(files, reelWaitingForDrop() !== null, top)
        if (reel !== null) {
          // Only what he dropped itself: main opens the folders, and a walked file would
          // reach it looking like one he dropped by hand.
          void (reel.kind === 'plan' ? importReelPlanDropped(topLevel) : fillReelPlanDropped(topLevel))
          return
        }
        // A project file dropped on the window OPENS the project. It used to be
        // handed to the media importer, which called his own backup unsupported.
        const { project, ignored, media } = routeDroppedFiles(files)
        if (project) {
          if (ignored > 0) {
            useToasts
              .getState()
              .show(`Opening the project file. The other ${plural(ignored, 'file')} ${ignored === 1 ? 'was' : 'were'} not imported`, 'info')
          }
          void importProjectFromFile(project)
          return
        }
        void importFiles(media)
      })()
    }
    window.addEventListener('dragenter', onEnter)
    window.addEventListener('dragover', onOver)
    window.addEventListener('dragleave', onLeave)
    window.addEventListener('drop', onDrop)
    return () => {
      window.removeEventListener('dragenter', onEnter)
      window.removeEventListener('dragover', onOver)
      window.removeEventListener('dragleave', onLeave)
      window.removeEventListener('drop', onDrop)
    }
  }, [])
  return dragging
}

const KIND_ICONS = { video: Film, audio: Music, image: ImageIcon } as const

/** Both halves of the action box: one shape, so neither can drift from the other. */
const ACTION_BUTTON =
  'min-w-0 flex-1 cursor-default truncate px-1 py-1 text-center text-[10px] transition-colors duration-[120ms] disabled:opacity-40'

/**
 * The permanent action box under every bin item. His call, 2026-08-09: "These
 * items on the left, I think they should all have a little box under them
 * permanently. I know this will make the space a little more cramped, but make
 * a box with two options: Save to library, Delete. Of course, the delete thing
 * you'd have to click twice."
 *
 * PERMANENT is the whole of it. No hover reveal, no selection gate, no density
 * setting: he weighed the cramping himself and chose it, so the cheapest way to
 * get this wrong is to "solve" a problem he already decided about.
 *
 * Both verbs already existed on this card's right-click menu, and this calls
 * the SAME two functions. It is a second surface for two actions, never a
 * second implementation of them, so the guards, the undo step and the toasts
 * stay in one place.
 *
 * The delete keeps the app's word for taking something out of a list, "Remove",
 * because the right-click menu on this very card says "Remove from bin" and the
 * toast says "Removed <name>". In this app Delete is what happens to clips on
 * the timeline. One word, one meaning.
 */
function AssetActions({ asset }: { asset: MediaAsset }) {
  const [armed, setArmed] = useState(false)
  // One holder for the life of the card: the timer must survive the re-renders
  // an import or an undo causes, without re-arming and without losing the
  // pending disarm.
  const armRef = useRef<ArmedDelete | null>(null)
  if (!armRef.current) armRef.current = createArmedDelete({ onChange: setArmed })
  const arm = armRef.current
  useEffect(() => () => arm.dispose(), [arm])

  // Name + duration is the Library's own identity for media (isInLibrary), so
  // the button can say "already there" up front instead of only on the click.
  const saved = useLibrary((s) => isInLibrary(s.items, asset.name, asset.durationS))
  const saveInto = useLibrary((s) => oneClickSaveHint(s))

  return (
    <div
      data-testid="asset-actions"
      className="flex items-stretch border-t border-border"
      // The card around this is draggable and its double-click drops the asset
      // on the timeline. Neither belongs to the box: a second click HERE is the
      // delete confirmation, and a slip while pressing must not start a drag.
      // draggable makes this row the drag source, so cancelling it here cancels
      // the card's drag before it starts.
      draggable
      onDragStart={(e) => {
        e.preventDefault()
        e.stopPropagation()
      }}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          // Escape is the way out of an armed delete. Stopping it here also
          // keeps the global "Deselect all" off a keypress that meant this box.
          e.stopPropagation()
          arm.disarm()
        } else if (e.key === 'Enter') {
          // Enter already activates the focused button. The card's own Enter
          // would ALSO drop the asset at the playhead.
          e.stopPropagation()
        }
      }}
    >
      {/* A finger cannot double click or drag a card across to a timeline that
          is on another tab, so on a phone the card says it: Add puts the clip
          at the playhead and shows the timeline it landed on. Hidden on the
          desktop, where the double click and the drag are the gesture. */}
      <button
        type="button"
        data-testid="asset-add"
        aria-label={`Add ${asset.name} to the timeline`}
        onClick={() => {
          insertAssetAtPlayhead(asset.id)
          showPhoneTab('timeline')
        }}
        className={`${ACTION_BUTTON} hidden border-r border-border font-medium text-accent active:bg-border phone:block`}
      >
        Add
      </button>
      <button
        type="button"
        data-testid="asset-save-to-library"
        disabled={saved}
        aria-label={saved ? `${asset.name} is already in the Library` : `Save ${asset.name} to Library`}
        title={
          saved
            ? 'Already in the Library'
            : `Save a copy to the Library, so it outlives this project${saveInto ? `. It goes in ${saveInto}` : ''}`
        }
        onClick={() => void saveAssetToLibrary(asset.id)}
        className={`${ACTION_BUTTON} text-text-secondary hover:bg-bg-input hover:text-text-primary active:bg-border disabled:hover:bg-transparent disabled:hover:text-text-secondary`}
      >
        Save
      </button>
      <button
        type="button"
        data-testid="asset-remove"
        data-armed={armed ? 'true' : undefined}
        aria-label={armed ? `Confirm removing ${asset.name} from the bin` : `Remove ${asset.name} from the bin`}
        title={
          armed
            ? 'Click again to remove it. It stops asking after a few seconds.'
            : 'Remove from the bin, and from every clip using it. Takes two clicks, and the toast can undo it.'
        }
        onClick={() => {
          if (arm.press() === 'confirmed') deleteAsset(asset.id)
        }}
        // An armed delete must never sit waiting on screen for a click that was
        // aimed at something else. Leaving the button takes the safety back on,
        // as does the timer inside press().
        onBlur={() => arm.disarm()}
        className={`${ACTION_BUTTON} border-l border-border ${
          armed
            ? 'bg-danger/20 font-medium text-danger hover:bg-danger/30 active:bg-danger/40'
            : 'text-text-secondary hover:bg-danger/15 hover:text-danger active:bg-danger/25'
        }`}
      >
        {armed ? 'Confirm' : 'Remove'}
      </button>
    </div>
  )
}

function AssetCard({ asset, fps }: { asset: MediaAsset; fps: number }) {
  const thumbUrl = useBlobUrl(asset.thumbnailKey)
  const Icon = KIND_ICONS[asset.kind]
  // Slide the pointer across the picture and see the frame under it
  // (useHoverScrub.ts). The poster stays underneath, so a clip that is still
  // decoding its first seek shows its poster rather than a black box.
  const scrub = useHoverScrub(asset, fps)
  return (
    <div
      data-testid="asset-card"
      role="button"
      tabIndex={0}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(ASSET_MIME, asset.id)
        setDragRecord('asset', asset.id)
        e.dataTransfer.effectAllowed = 'copy'
        scrub.handlers.onPointerLeave() // the drag takes the pointer; the scrub video goes
      }}
      onDoubleClick={(e) => {
        // Inserting moves the user's working context to the TIMELINE - drop the
        // card's focus so a follow-up Delete edits the timeline selection, not
        // the bin (a focused card would otherwise swallow it and nuke the asset).
        e.currentTarget.blur()
        insertAssetAtPlayhead(asset.id)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') insertAssetAtPlayhead(asset.id)
        // A SINGLE click focuses the card (tabIndex) - that is the bin
        // selection, so Delete removes this asset. stopPropagation keeps the
        // global keymap from ALSO deleting the timeline selection.
        else if (e.key === 'Delete' || e.key === 'Backspace') {
          e.stopPropagation()
          deleteAsset(asset.id)
        }
      }}
      onContextMenu={(e) =>
        openContextMenu(e, [
          { label: 'Add to timeline', shortcut: 'Enter', onClick: () => insertAssetAtPlayhead(asset.id) },
          {
            // Still ONE click, into the category he saved to last (named on the
            // right), or Unsorted. The row below picks or names another.
            label: 'Save to Library',
            shortcut: oneClickSaveHint(),
            onClick: () => void saveAssetToLibrary(asset.id),
          },
          // His words, 2026-09-28: *"when I want to save a sound effect for
          // Battle Cats, I can."* Not called "Save to Library in...": the
          // one-click row above must stay the only "Save to Library" on screen.
          { label: 'Save to a category', submenu: saveToCategoryItems(asset.id) },
          {
            // "Remove from …" is the one shape for taking things out of any
            // list (bin / Library / presets); "Delete" stays for timeline clips.
            label: 'Remove from bin',
            shortcut: 'Del',
            danger: true,
            separator: true,
            onClick: () => deleteAsset(asset.id),
          },
        ])
      }
      className="cursor-default overflow-hidden rounded-overlay border border-border bg-bg-elevated transition-colors duration-[120ms] ease-out hover:border-border-strong focus:border-accent focus:outline-none focus:ring-1 focus:ring-accent"
    >
      <div
        data-testid="asset-thumb"
        className="relative flex aspect-video items-center justify-center bg-black"
        {...scrub.handlers}
      >
        {thumbUrl ? (
          <img src={thumbUrl} alt="" draggable={false} className="h-full w-full object-contain" />
        ) : (
          <Icon size={16} strokeWidth={1.5} className="text-text-muted" aria-hidden />
        )}
        {scrub.active && scrub.url && (
          <video
            ref={scrub.videoRef}
            data-testid="asset-scrub"
            data-scrub-t={scrub.tS}
            src={scrub.url}
            muted
            playsInline
            preload="auto"
            onLoadedMetadata={scrub.onReady}
            onSeeked={scrub.onReady}
            className="pointer-events-none absolute inset-0 h-full w-full object-contain"
          />
        )}
        {scrub.active && (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-y-0 w-px bg-accent"
            style={{ left: scrub.xPx }}
          />
        )}
        {asset.kind !== 'image' && (
          <span className="absolute right-1 bottom-1 rounded-inner bg-black/70 px-1 text-[10px] text-text-primary tabular-nums">
            {formatTimecode(scrub.active ? scrub.tS : asset.durationS, fps)}
          </span>
        )}
      </div>
      <div title={asset.name} className="truncate px-1.5 py-1 text-[11px] text-text-secondary">
        {asset.name}
      </div>
      <AssetActions asset={asset} />
    </div>
  )
}

/**
 * What the app is doing while it copies a drop in. Without this the panel sat on
 * "Import media to begin" for the whole copy, which on a multi-GB capture looks
 * exactly like a crash, so the file gets dropped a second time.
 */
function ImportProgress() {
  const total = useImportProgress((s) => s.total)
  const done = useImportProgress((s) => s.done)
  const name = useImportProgress((s) => s.name)
  // A conversion that takes real time (an HDR phone clip's colour) says so and
  // how far it has got, or a 75 second clip is twenty quiet seconds.
  const step = useImportProgress((s) => s.step)
  const frac = useImportProgress((s) => s.frac)
  if (total === 0) return null
  return (
    <div
      data-testid="import-progress"
      className="mx-2 mb-1 flex items-center gap-2 rounded-overlay border border-border bg-bg-elevated px-2 py-1.5 text-[11px]"
    >
      <span className="shrink-0 tabular-nums text-text-secondary">
        {total > 1 ? `Importing ${done + 1} of ${total}` : 'Importing'}
      </span>
      <span className="truncate text-text-muted" title={name}>
        {name}
      </span>
      {step && (
        <span data-testid="import-step" className="ml-auto shrink-0 tabular-nums text-text-secondary">
          {`${step} ${Math.round(frac * 100)}%`}
        </span>
      )}
    </div>
  )
}

/** The Find my media banner's first line. "1 file on this edit have no media" never agreed. */
export function missingMediaLine(n: number): string {
  return `${plural(n, 'file')} on this edit ${n === 1 ? 'has' : 'have'} no media. Your cuts are all still here.`
}

/**
 * The Effects tab's line while no clip is selected. It used to start "Select a clip to apply",
 * but a click on an effect applies nothing: it takes a double click, a drag or a right click.
 */
export const EFFECTS_HINT =
  'Double click to put it on the selected clip, or drag it onto any clip. Right click to put it on every clip. Drag a transition onto either edge of a clip.'

/**
 * The way back when a project's media has lost its bytes.
 *
 * ⛔ HIS WORDS, 2026-08-23: *"The recovered file doesn't even fucking work. The
 * audio is not there, and the video isn't."* Until now the app named the files
 * and left it there, and importing them again would have made NEW assets, so
 * every one of his forty four cuts would still point at nothing. This puts the
 * bytes back under the key the edit already uses.
 *
 * It only appears when something really is missing, checked against storage
 * rather than against a flag, so a healthy project never sees it.
 */
function FindMyMedia() {
  const assets = useStore((s) => s.project.assets)
  // The put-back, while it runs (mediaMirror.ts useMediaHeal). It used to run in
  // silence for as long as twenty seconds on a big edit, over a black monitor.
  const healing = useMediaHeal((s) => s.progress)
  const [missing, setMissing] = useState<MissingAsset[]>([])
  const [busy, setBusy] = useState(false)
  // What the put-back is on, when a file has to be converted first (an OBS .mkv, an HDR phone clip).
  const [converting, setConverting] = useState('')
  const pick = useRef<HTMLInputElement>(null)

  const [why, setWhy] = useState('')

  useEffect(() => {
    let live = true
    void (async () => {
      const found = await missingMedia(useStore.getState().project)
      if (!live || found.length === 0) {
        if (live) setMissing([])
        return
      }
      // ⛔ TRY THE SPARE COPIES BEFORE ASKING HIM FOR ANYTHING. The same repair
      // runs at boot, and on 2026-08-23 it did not fire for him: he opened v2.27
      // and got this banner instead of his edit. This is a SECOND, independent
      // trigger, from a place that provably runs, because it only exists once the
      // panel has mounted and the project is loaded. Whatever went wrong at boot,
      // it does not get a second chance to cost him the day.
      const healed = await healProjectMedia(useStore.getState().project)
      if (!live) return
      if (healed.healed.length > 0) {
        useToasts
          .getState()
          .show(
            `Put ${healed.healed.length} media ${healed.healed.length === 1 ? 'file' : 'files'} back on your edit`,
            'success',
            undefined,
            { durationMs: 10_000 },
          )
        putBackHealed(useStore.getState().project, healed.healed)
      }
      // ⛔ AND IF IT COULD NOT, SAY WHY ON THE BANNER. A banner that only says
      // "no media" with no reason is what he read as "you did nothing".
      setWhy(healed.failure ?? '')
      setMissing(await missingMedia(useStore.getState().project))
    })()
    return () => {
      live = false
    }
  }, [assets])

  if (healing) {
    return (
      <div
        data-testid="media-healing"
        className="mx-2 mb-2 rounded-overlay border border-border bg-bg-elevated px-2 py-2 text-[11px] text-text-primary"
      >
        Putting your media back from the spare copies, {Math.min(healing.done + 1, healing.total)} of {healing.total}:{' '}
        {healing.name}
      </div>
    )
  }
  if (missing.length === 0) return null
  return (
    <div
      data-testid="find-my-media"
      className="mx-2 mb-2 rounded-overlay border border-warning/40 bg-warning/10 px-2 py-2 text-[11px] text-text-primary"
    >
      <div className="mb-1.5">
        {missingMediaLine(missing.length)}
        {why !== '' && <span className="mt-1 block text-text-muted">The spare copies could not be used: {why}</span>}
      </div>
      <Button
        variant="secondary"
        data-testid="find-my-media-go"
        disabled={busy}
        onClick={() => pick.current?.click()}
      >
        {busy ? (converting ? `Converting ${converting}` : 'Putting them back') : 'Find my media'}
      </Button>
      <input
        ref={pick}
        type="file"
        multiple
        accept="video/*,audio/*,image/*"
        data-testid="find-my-media-input"
        className="hidden"
        onChange={(e) => {
          const files = Array.from(e.currentTarget.files ?? [])
          e.currentTarget.value = ''
          if (files.length === 0) return
          setBusy(true)
          void (async () => {
            const result = matchFilesToMissing(missing, files)
            const { done, failed, unusable } = await relink(result.matched, {
              onFile: (name, step) => setConverting(step ? name : ''),
            })
            setConverting('')
            // A file that could not be converted says so below, not "none of those matched".
            if (done > 0 || unusable.length === 0) {
              useToasts.getState().show(relinkSummary(result, done), done > 0 ? 'success' : 'info')
            }
            if (failed.length > 0) useToasts.getState().show(`Could not write: ${failed.join(', ')}`, 'danger')
            if (unusable.length > 0) {
              useToasts
                .getState()
                .show(
                  `${unusable.join(', ')} could not be converted, so ${unusable.length === 1 ? 'it was' : 'they were'} not put back`,
                  'danger',
                )
            }
            // Ask storage again rather than assuming, and make the preview drop
            // whatever it decided when the bytes were not there.
            mediaPutBack(result.matched.map((m) => m.asset))
            setMissing(await missingMedia(useStore.getState().project))
            setBusy(false)
          })()
        }}
      />
    </div>
  )
}

/**
 * Remove every file in the bin that nothing on the timeline uses. His ask,
 * 2026-10-01: "an option next to Import and Caption that says delete clips that
 * are not being used... make it so I need to confirm and click it twice or
 * something so I don't accidentally delete stuff". The same two-click safety as
 * a card's Remove: the first click arms it and says how many, the second
 * removes them, and it disarms itself after a few seconds or when focus leaves.
 */
function RemoveUnusedButton() {
  const unused = useStore((s) => unusedAssetCount(s.project))
  const [armed, setArmed] = useState(false)
  const armRef = useRef<ArmedDelete | null>(null)
  if (!armRef.current) armRef.current = createArmedDelete({ onChange: setArmed })
  const arm = armRef.current
  useEffect(() => () => arm.dispose(), [arm])
  return (
    <Button
      variant="secondary"
      data-testid="remove-unused"
      data-armed={armed ? 'true' : undefined}
      disabled={unused === 0}
      aria-label={armed ? `Confirm removing ${plural(unused, 'unused file')}` : 'Remove files nothing on the timeline uses'}
      title={
        armed
          ? 'Click again to remove them. It stops asking after a few seconds.'
          : unused === 0
            ? 'Every file in the bin is used on the timeline'
            : `Remove the ${unused} file${unused === 1 ? '' : 's'} nothing on the timeline uses. Takes two clicks, and the toast can undo it.`
      }
      onClick={() => {
        if (arm.press() === 'confirmed') removeUnusedAssets()
      }}
      onBlur={() => arm.disarm()}
      className={armed ? 'border-danger bg-danger/20 font-medium text-danger hover:bg-danger/30' : ''}
    >
      <Trash2 size={16} strokeWidth={1.5} />
      {armed ? `Remove ${unused}?` : 'Remove unused'}
    </Button>
  )
}

/**
 * ⛔ A HOP TO ANOTHER TAB KEEPS HIS SEARCH AND HIS PLACE IN THE BIN (2026-10-07). The tab content
 * is keyed on the tab so it fades in (LeftPanel below), which also unmounts the tab he left: "blur"
 * typed in Effects was gone after a hop to Media to grab a clip, and a bin scrolled halfway down
 * was back at the top. The fade stays; these two outlive it, for as long as the app is open.
 *
 * ⛔ BUT A FILE THAT CAME IN SINCE SHOWS, AND ANOTHER PROJECT'S BIN IS ITS OWN (2026-10-08). The
 * newest file is at the top of the bin, and his place was put back over it: Shift+S or a drop
 * while he was on Effects, a hop to Media, and the new card sat above the fold. And the place was
 * one for the whole app, so another project's bin opened at this one's scroll. The place now
 * belongs to the bin it was taken in, and a file that was not in it scrolls the bin to the top.
 */
const kept: {
  effectsQuery: string
  media: { projectId: string; assets: Record<string, MediaAsset>; scrollTop: number } | null
} = { effectsQuery: '', media: null }

function MediaTab() {
  const assets = useStore((s) => s.project.assets)
  const projectId = useStore((s) => s.project.id)
  const fps = useStore((s) => activeSequence(s.project).fps)
  const fileInput = useRef<HTMLInputElement>(null)
  const grid = useRef<HTMLDivElement>(null)
  const setUI = useStore((s) => s.setUI)
  const importing = useImportProgress((s) => s.total)
  // Newest import first, so the file you just added is at the top (matches the
  // Library and every other panel) instead of buried at the bottom of the grid.
  const list = Object.values(assets).reverse()
  const newest = list[0]?.id
  // The bin as he last saw it on this tab: null until the first paint, which reads `kept` instead.
  const seen = useRef<{ projectId: string; assets: Record<string, MediaAsset> } | null>(null)
  // Before the paint, so the bin never shows the wrong place first.
  useLayoutEffect(() => {
    const el = grid.current
    const first = seen.current === null
    const before = first ? kept.media : seen.current
    const sameBin = before !== null && before.projectId === projectId
    const fresh = newest !== undefined && !(sameBin && newest in before.assets)
    if (el) {
      if (fresh) el.scrollTop = 0
      else if (first && sameBin && kept.media) el.scrollTop = kept.media.scrollTop
    }
    seen.current = { projectId, assets }
    kept.media = { projectId, assets, scrollTop: el?.scrollTop ?? 0 }
  }, [assets, newest, projectId])
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Wraps rather than squeezing: a third button joined Import and Captions. */}
      <div className="flex flex-wrap items-center gap-2 px-2 py-2">
        <Button variant="secondary" onClick={() => fileInput.current?.click()}>
          <Plus size={16} strokeWidth={1.5} />
          Import
        </Button>
        {/* Where he has always gone for captions, so it still goes there: to
            the Captions tab, which is the whole of what this window was and more. */}
        <Button variant="secondary" data-testid="open-captions" onClick={() => setUI({ leftTab: 'captions' })}>
          <Captions size={16} strokeWidth={1.5} />
          Captions
        </Button>
        <RemoveUnusedButton />
        <input
          ref={fileInput}
          type="file"
          multiple
          accept="video/*,audio/*,image/*"
          data-testid="media-file-input"
          className="hidden"
          onChange={(e) => {
            const files = Array.from(e.currentTarget.files ?? [])
            // Reset so picking the same file again re-fires change.
            e.currentTarget.value = ''
            if (files.length > 0) void importFiles(files)
          }}
        />
      </div>
      <FindMyMedia />
      <MediaSyncBanner />
      <ImportProgress />
      {list.length === 0 && importing === 0 ? (
        <div
          data-testid="media-empty"
          onDragOver={(e) => e.preventDefault()}
          className="m-2 mt-0 flex flex-1 flex-col items-center justify-center gap-2 rounded-overlay border border-dashed border-border-strong text-center"
        >
          <FolderOpen size={24} strokeWidth={1.5} className="text-text-muted" aria-hidden />
          <div className="text-[13px] text-text-secondary">Import media to begin</div>
          <div className="text-[11px] text-text-muted">Drop files here or click + Import</div>
        </div>
      ) : (
        <div
          ref={grid}
          data-testid="media-grid"
          onScroll={(e) => {
            if (kept.media) kept.media = { ...kept.media, scrollTop: e.currentTarget.scrollTop }
          }}
          className="grid min-h-0 flex-1 grid-cols-2 content-start gap-2 overflow-y-auto p-2 pt-0"
        >
          {list.map((a) => (
            <AssetCard key={a.id} asset={a} fps={fps} />
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * One draggable entry. `onApply` (optional) makes double-click/Enter apply it
 * to the selected clip; `menu` adds a right-click menu (an effect can go on
 * every clip at once from there, with no selection at all). Transitions have
 * no `onApply` - their edge choice IS the drop position, so a click apply
 * would have to pick an edge silently; their menu names each edge instead.
 */
function BrowserItem({
  name,
  title,
  mime,
  payload,
  onApply,
  testId,
  menu,
}: {
  name: string
  title: string
  mime: string
  payload: string
  onApply?: () => void
  testId: string
  menu?: MenuItem[]
}) {
  return (
    <div
      data-testid={testId}
      data-payload={payload}
      role="button"
      tabIndex={0}
      draggable
      title={title}
      onDragStart={(e) => {
        e.dataTransfer.setData(mime, payload)
        if (mime === TITLE_MIME) setDragRecord('title', payload)
        e.dataTransfer.effectAllowed = 'copy'
      }}
      onDoubleClick={onApply}
      onContextMenu={menu ? (e) => openContextMenu(e, menu) : undefined}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onApply?.()
      }}
      className="flex cursor-default items-center gap-2 rounded-field px-2 py-1.5 text-[12px] text-text-secondary transition-colors duration-[120ms] hover:bg-bg-elevated hover:text-text-primary"
    >
      <Sparkles size={13} strokeWidth={1.5} aria-hidden className="shrink-0 text-text-muted" />
      <span className="truncate">{name}</span>
    </div>
  )
}


function EffectsTab() {
  const [query, setQuery] = useState(kept.effectsQuery)
  const selection = useStore((s) => s.ui.selection)
  // Effects + grades apply to the WHOLE selection through the bulk helpers
  // (one undo step). Selecting five clips used to grey the browser out entirely.
  const targets = selection
  const hasTarget = targets.length > 0
  const applyLabel = targets.length > 1 ? `Apply to ${targets.length} clips` : 'Apply to selected clip'
  // A transition goes on the pictures only, so its menu counts those.
  const pictures = useStore((s) => transitionPictureCount(activeSequence(s.project), s.ui.selection))

  // ONE filter, shared with the inspector's Add effect box (effects/search.ts),
  // so the two surfaces cannot answer the same search differently. It reads the
  // DESCRIPTION as well now, which is how "grain" reaches Noise and "vignette"
  // reaches the effect that darkens toward the edges.
  const effects = filterEffects(query, TOOL_EFFECTS)
  // The cinematic looks (effects/looks.ts) sit on their own shelf, under Looks,
  // through the SAME search, so "gym", "film" or "teal" finds them, and the tools
  // list below stays as short as he asked for it to be.
  const looks = filterEffects(query, LOOK_EFFECTS)
  const transitions = TRANSITION_KINDS.filter((k) => matchesQuery(query, TRANSITION_LABELS[k], k))
  const showLook = matchesQuery(query, 'Jettism', 'look')
  // The Motion tiles were removed in the 2026-07-18 de-bloat: punch-in/impact/
  // whip live on the clip right-click Motion submenu, the P key, and (with a
  // depth control) the Inspector's PunchControl - this was a fourth, least
  // capable surface for the same verbs.
  const titles = TITLE_SHELF.filter((l) => matchesQuery(query, l.name, 'title'))
  const empty = effects.length === 0 && looks.length === 0 && transitions.length === 0 && !showLook && titles.length === 0

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="px-2 py-2">
        <input
          type="search"
          value={query}
          onChange={(e) => {
            kept.effectsQuery = e.target.value
            setQuery(e.target.value)
          }}
          placeholder="Search effects"
          aria-label="Search effects and transitions"
          data-testid="effect-search"
          className="h-7 w-full rounded-field border border-border bg-bg-input px-2 text-[12px] text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
        />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-1 pb-2">
        {!hasTarget && (
          <p className="px-2 pb-1.5 text-[10px] text-text-muted">
            {EFFECTS_HINT}
          </p>
        )}

        {empty ? (
          <div className="px-2 py-6 text-center text-[11px] text-text-muted">No match for &ldquo;{query}&rdquo;</div>
        ) : (
          <>
            {titles.length > 0 && (
              <section className="mb-2">
                <h3 className="px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.1em] text-text-secondary">
                  Titles
                </h3>
                {/* Ready made titles (state/titleShelf.ts): double click or Enter
                    adds one at the playhead, a drag lands it at the drop time. */}
                {titles.map((l) => (
                  <BrowserItem
                    key={l.id}
                    testId="title-item"
                    name={l.name}
                    title={l.hint}
                    mime={TITLE_MIME}
                    payload={l.id}
                    onApply={() => addTitleFromShelf(l.id)}
                    menu={[{ label: 'Add at playhead', shortcut: 'Enter', onClick: () => addTitleFromShelf(l.id) }]}
                  />
                ))}
              </section>
            )}
            {(showLook || looks.length > 0) && (
              <section className="mb-2">
                <h3 className="px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.1em] text-text-secondary">
                  Looks
                </h3>
                {showLook && (
                  <>
                    <div
                      data-testid="look-jettism"
                      role="button"
                      tabIndex={0}
                      // It takes a double click (or Enter), and the look no longer leaves a copy in the
                      // Library (state/lookActions.ts): the tooltip said "One click" and promised one.
                      title="Double click: makes the video 9:16 (a Phone video stays Phone), gives every clip the punchy look and pops the titles in."
                      onDoubleClick={applyJettismLook}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') applyJettismLook()
                      }}
                      className="flex cursor-default items-center gap-2 rounded-field px-2 py-1.5 text-[12px] text-text-secondary transition-colors duration-[120ms] hover:bg-bg-elevated hover:text-text-primary"
                    >
                      <Wand2 size={13} strokeWidth={1.5} aria-hidden className="shrink-0 text-text-muted" />
                      <span className="truncate">Jettism (Shorts template)</span>
                    </div>
                    <div
                      data-testid="look-grade"
                      role="button"
                      tabIndex={0}
                      title="Double click: brighter, punchier colors on every selected clip."
                      onDoubleClick={() => applyPunchyGradeToClips(targets)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') applyPunchyGradeToClips(targets)
                      }}
                      className="flex cursor-default items-center gap-2 rounded-field px-2 py-1.5 text-[12px] text-text-secondary transition-colors duration-[120ms] hover:bg-bg-elevated hover:text-text-primary"
                    >
                      <Wand2 size={13} strokeWidth={1.5} aria-hidden className="shrink-0 text-text-muted" />
                      <span className="truncate">Punchy Grade (selected clip)</span>
                    </div>
                  </>
                )}
                {/* Each look is ONE effect with an Amount slider. Double click, Enter,
                    the menu and a drag onto a clip all land through applyEffectToClips,
                    so a selection of clips takes the look whole, in one undo step. */}
                {looks.map((e) => (
                  <BrowserItem
                    key={e.type}
                    testId="look-item"
                    name={e.label}
                    title={e.description}
                    mime={EFFECT_MIME}
                    payload={e.type}
                    onApply={() => applyEffectToClips(targets, e.type)}
                    menu={[
                      {
                        label: applyLabel,
                        shortcut: 'Enter',
                        onClick: () => applyEffectToClips(targets, e.type),
                      },
                      { label: 'Apply to every clip', onClick: () => applyEffectToAllClips(e.type) },
                    ]}
                  />
                ))}
              </section>
            )}
            {effects.length > 0 && (
              <section className="mb-2">
                <h3 className="px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.1em] text-text-secondary">
                  Effects
                </h3>
                {effects.map((e) => (
                  <BrowserItem
                    key={e.type}
                    testId="effect-item"
                    name={e.label}
                    title={e.description}
                    mime={EFFECT_MIME}
                    payload={e.type}
                    onApply={() => applyEffectToClips(targets, e.type)}
                    menu={[
                      {
                        label: applyLabel,
                        shortcut: 'Enter',
                        onClick: () => applyEffectToClips(targets, e.type),
                      },
                      { label: 'Apply to every clip', onClick: () => applyEffectToAllClips(e.type) },
                    ]}
                  />
                ))}
              </section>
            )}

            {transitions.length > 0 && (
              <section>
                <h3 className="px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.1em] text-text-secondary">
                  Transitions
                </h3>
                {/* No double-click apply, deliberately: the old one silently
                    targeted the IN edge with no way to know or choose. Every
                    apply path names its edge - the drag by drop position
                    (half-clip highlight), the right-click menu and the
                    Inspector's Transitions section by explicit label. */}
                {transitions.map((k) => (
                  <BrowserItem
                    key={k}
                    testId="transition-item"
                    name={TRANSITION_LABELS[k]}
                    title="Drag onto a clip (left half = start, right half = end), or right-click to apply to the selected clip's start or end"
                    mime={TRANSITION_MIME}
                    payload={k}
                    // Every selected clip, not just the first: the edge is the
                    // same on all of them, in one undo step (setClipsTransition).
                    menu={[
                      {
                        label: pictures > 1 ? `Apply to the start of ${pictures} clips` : 'Apply to clip start',
                        disabled: !hasTarget,
                        onClick: () => hasTarget && applyTransitionToSelection(targets, 'in', k),
                      },
                      {
                        label: pictures > 1 ? `Apply to the end of ${pictures} clips` : 'Apply to clip end',
                        disabled: !hasTarget,
                        onClick: () => hasTarget && applyTransitionToSelection(targets, 'out', k),
                      },
                    ]}
                  />
                ))}
              </section>
            )}
          </>
        )}
      </div>
    </div>
  )
}

export function LeftPanel({ width }: { width: number }) {
  const leftTab = useStore((s) => s.ui.leftTab)
  const dragging = useOsFileDrop()
  return (
    <aside
      data-testid="panel-left"
      className="flex min-h-0 shrink-0 flex-col bg-bg-panel"
      style={{ width }}
    >
      {/* ⛔ FIVE TABS, AND THEY FIT WHOLE (2026-10-03). Captions joined as the fifth and the row
          was made to scroll sideways, which hid the end of it: at the default 280px column the
          last tab ran 7px past the edge, and at the narrowest column (200px) two of them were
          off the panel with nothing to say so. Measured at 12px: the five words need 261px with
          6px tabs, so the default column holds them on one row with room to spare, and anything
          narrower wraps the last one onto a second row. Wrapping, never scrolling and never
          cutting a word, since a tab you cannot see is a tab you cannot press. */}
      <div role="tablist" className="flex flex-wrap items-center gap-x-0.5 gap-y-0.5 border-b border-border px-1.5 py-1.5">
        <Tab tab="media" label="Media" />
        <Tab tab="effects" label="Effects" />
        <Tab tab="library" label="Library" />
        <Tab tab="words" label="Words" />
        <Tab tab="captions" label="Captions" />
      </div>
      {/* key on the tab so the content fades in on each switch (hard cut → soft). */}
      <div key={leftTab} className="flex min-h-0 flex-1 animate-[fade-in_100ms_ease-out] flex-col">
        {leftTab === 'media' ? (
          <MediaTab />
        ) : leftTab === 'effects' ? (
          <EffectsTab />
        ) : leftTab === 'words' ? (
          <WordsTab />
        ) : leftTab === 'captions' ? (
          <CaptionsTab />
        ) : (
          <LibraryTab />
        )}
      </div>
      {dragging !== null && (
        <div className="pointer-events-none fixed inset-0 z-50 flex bg-black/60 p-4">
          <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-overlay border-2 border-dashed border-accent bg-accent-quiet">
            <Upload size={24} strokeWidth={1.5} className="text-accent" aria-hidden />
            <div className="max-w-[80%] truncate text-[14px] font-medium text-text-primary">{dragging}</div>
          </div>
        </div>
      )}
    </aside>
  )
}
