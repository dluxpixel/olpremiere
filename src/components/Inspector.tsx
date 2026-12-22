import { AudioWaveform, Clock, Rewind, SlidersHorizontal } from 'lucide-react'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { clipEmitsAudio, warmDenoise } from '../engine/audio'
import { isCleaningNoise, onCleaningNoise } from '../engine/denoise'
import { isChannelAnimated, resolveChannel } from '../engine/effects/channels'
import { clipDurationS, clipEndS, moveGroup } from '../engine/timeline'
import { formatTimecode, parseTimecode, quantizeToFrame } from '../engine/timecode'
import { activeSequence, isTitleClip, type Clip, type MediaAsset, type Sequence, type Track } from '../engine/types'
import {
  setChannel,
  setClipDenoise,
  setClipFade,
  setClipGainDb,
  setClipSpeed,
  toggleChannelAnimation,
} from '../state/clipEdits'
import { updateActiveSequence, useStore } from '../state/store'
import { IconButton } from '../ui/Button'
import { ClipBehindText } from './ClipBehindText'
import { EffectControls, PropRow, ScrubField, SectionLabel, type Spec } from './EffectControls'
import { useEffectDrop } from './effectDrop'
import { MultiInspector, type SelectedClip } from './MultiInspector'
import { createPendingEdit, type PendingEdit } from './pendingEdit'
import { isCommitInPlace } from '../fieldCommit'
import { TitleControls } from './TitleControls'
import { MAX_GAIN_DB } from '../engine/loudness'

const GAIN_SPEC: Spec = { min: -60, max: MAX_GAIN_DB, step: 0.5, sens: 0.2 }
const FADE_SPEC: Spec = { min: 0, max: 30, step: 0.05, sens: 0.02 }
const DENOISE_SPEC: Spec = { min: 5, max: 100, step: 5, sens: 0.5 }
const SPEED_SPEC: Spec = { min: 10, max: 800, step: 1, sens: 1 }

/** Speed + reverse (Phase 7). Slotted into EffectControls via afterStack. */
function SpeedControls({ clip }: { clip: Clip }) {
  const reversed = clip.speed < 0
  const pct = Math.abs(clip.speed) * 100
  return (
    <section className="flex flex-col gap-2" data-testid="speed-controls">
      <SectionLabel>Speed</SectionLabel>
      <div className="flex flex-col gap-1">
        <PropRow
          label="Speed (%)"
          onReset={() => setClipSpeed(clip.id, reversed ? -1 : 1)}
          resetLabel="Reset speed to 100%"
        >
          <ScrubField
            value={pct}
            spec={SPEED_SPEC}
            testId="field-speed"
            ariaLabel="Speed percent"
            onCommit={(v) => setClipSpeed(clip.id, (reversed ? -1 : 1) * (v / 100))}
          />
        </PropRow>
        <PropRow label="Reverse">
          <IconButton
            label={reversed ? 'Play forward' : 'Reverse'}
            active={reversed}
            size="compact"
            data-testid="reverse-toggle"
            onClick={() => setClipSpeed(clip.id, -clip.speed)}
          >
            <Rewind size={14} strokeWidth={1.5} />
          </IconButton>
        </PropRow>
      </div>
    </section>
  )
}

/** Commit-on-release volume slider (a live commit per tick would flood undo).
 *  Value + commit come from the parent so the slider stays in agreement with
 *  the dB field beside it when volume is keyframe-animated. */
function VolumeSlider({ shown, onCommit }: { shown: number; onCommit: (db: number) => void }) {
  const [draft, setDraft] = useState<number | null>(null)
  const value = draft ?? shown
  const commit = () => {
    if (draft !== null && draft !== shown) onCommit(draft)
    setDraft(null)
  }
  return (
    <input
      type="range"
      aria-label="Clip volume (dB)"
      data-testid="clip-volume-slider"
      className="h-1 w-20 cursor-pointer accent-accent"
      min={GAIN_SPEC.min}
      max={GAIN_SPEC.max}
      step={GAIN_SPEC.step}
      value={value}
      title={`${value > 0 ? '+' : ''}${value.toFixed(1)} dB (double-click: 0)`}
      onChange={(e) => setDraft(Number(e.target.value))}
      onPointerUp={commit}
      onKeyUp={commit}
      onBlur={commit}
      onDoubleClick={() => onCommit(0)}
    />
  )
}

/**
 * Gain + fades for a clip that contributes audio (Phase 6). `linked` marks the
 * common mp4 case: the VIDEO clip is selected but its sound lives on the
 * linked audio clip - these controls edit that partner.
 */
function AudioControls({ clip, linked, playheadS }: { clip: Clip; linked?: boolean; playheadS?: number }) {
  const durMax = Math.max(0.05, clipDurationS(clip))
  // Keyframed volume: the stopwatch toggles animation; while animated the
  // field shows the RESOLVED dB at the playhead and commits write a keyframe
  // there (setChannel). The lane itself appears in Effect Controls' Keyframes
  // section automatically once the channel is animated.
  const volAnimated = isChannelAnimated(clip, 'volume')
  const volLocalT = playheadS !== undefined && playheadS >= 0 ? Math.max(0, playheadS - clip.startS) : 0
  const shownGain = volAnimated ? resolveChannel(clip, 'volume', volLocalT) : clip.audioGainDb
  const asset = useStore((s) => s.project.assets[clip.assetId])
  // The noise pass runs in a worker now, so the app keeps moving while it does,
  // and this says why the cleaned sound is not there yet.
  const cleaning = useSyncExternalStore(onCleaningNoise, () => isCleaningNoise(clip.assetId))
  return (
    <section className="flex flex-col gap-2" data-testid="audio-controls">
      <SectionLabel>Audio{linked ? ' · linked clip' : ''}</SectionLabel>
      <div className="flex flex-col gap-1">
        <PropRow
          label="Volume"
          onReset={() => (volAnimated ? setChannel(clip.id, 'volume', 0) : setClipGainDb(clip.id, 0))}
          resetLabel="Reset volume to 0 dB"
          lead={
            <IconButton
              label={volAnimated ? 'Stop animating volume' : 'Animate volume (keyframes)'}
              size="compact"
              data-testid="volume-stopwatch"
              onClick={() => toggleChannelAnimation(clip.id, 'volume')}
              className={volAnimated ? 'text-accent' : undefined}
            >
              <Clock size={13} strokeWidth={1.75} aria-hidden />
            </IconButton>
          }
        >
          <VolumeSlider
            shown={shownGain}
            onCommit={(v) => (volAnimated ? setChannel(clip.id, 'volume', v) : setClipGainDb(clip.id, v))}
          />
          <ScrubField
            value={shownGain}
            spec={GAIN_SPEC}
            testId="field-audio-gain"
            ariaLabel="Audio gain (dB)"
            onCommit={(v) => (volAnimated ? setChannel(clip.id, 'volume', v) : setClipGainDb(clip.id, v))}
          />
        </PropRow>
        <PropRow label="Fade in (s)" onReset={() => setClipFade(clip.id, 'in', 0)} resetLabel="Reset fade in">
          <ScrubField
            value={clip.fadeInS}
            spec={{ ...FADE_SPEC, max: durMax }}
            testId="field-fade-in"
            ariaLabel="Fade in seconds"
            onCommit={(v) => setClipFade(clip.id, 'in', v)}
          />
        </PropRow>
        <PropRow label="Fade out (s)" onReset={() => setClipFade(clip.id, 'out', 0)} resetLabel="Reset fade out">
          <ScrubField
            value={clip.fadeOutS}
            spec={{ ...FADE_SPEC, max: durMax }}
            testId="field-fade-out"
            ariaLabel="Fade out seconds"
            onCommit={(v) => setClipFade(clip.id, 'out', v)}
          />
        </PropRow>
        {/* Non-destructive RNNoise (OBS's suppressor). The take stays raw:
            toggle to A/B by ear, drag the % toward natural if 100 sounds
            processed. The % is how much of the room comes off, even in dB:
            100% takes it down 18 dB, never to dead silence (engine/denoise.ts
            wetShareFor), and the voice stays at its own level throughout. */}
        <PropRow
          label="Reduce noise"
          lead={
            <IconButton
              label={clip.denoise !== undefined ? 'Turn noise reduction off' : 'Reduce background noise'}
              size="compact"
              data-testid="denoise-toggle"
              onClick={() => {
                const on = clip.denoise === undefined
                setClipDenoise(clip.id, on ? 1 : undefined)
                // Start cleaning now, so his next Play does not wait for it.
                if (on && asset) warmDenoise({ ...clip, denoise: 1 }, asset)
              }}
              className={clip.denoise !== undefined ? 'text-accent' : undefined}
            >
              <AudioWaveform size={13} strokeWidth={1.75} aria-hidden />
            </IconButton>
          }
        >
          {clip.denoise !== undefined && (
            <ScrubField
              value={Math.round(clip.denoise * 100)}
              spec={DENOISE_SPEC}
              testId="field-denoise"
              ariaLabel="Noise reduction strength (%)"
              onCommit={(v) => setClipDenoise(clip.id, v / 100)}
            />
          )}
        </PropRow>
        {clip.denoise !== undefined && cleaning && (
          <p className="pl-7 text-ui-sm text-text-muted" data-testid="denoise-busy">
            Cleaning up noise...
          </p>
        )}
      </div>
    </section>
  )
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <PropRow label={label}>
      <span className="font-numeric text-ui-sm text-text-primary">{value}</span>
    </PropRow>
  )
}

/**
 * An editable timecode row: click to type an exact time, Enter/blur commits
 * (parsed + frame-quantized), Escape reverts. The commit goes through
 * moveGroup, so linked A/V travels together and overlaps resolve to the
 * nearest free slot - typing an occupied time lands beside it, not on it.
 *
 * The row survives a selection change - the panel re-renders, it does not
 * unmount - and the timeline selects on POINTERDOWN, so clicking another clip
 * swaps `onCommit` to that clip and only then fires the blur. Left as it was,
 * a time typed for one clip moved a different one. So the edit freezes its
 * owner the instant it opens (see pendingEdit), exactly as ScrubField does.
 */
function EditableTimecodeRow({
  label,
  seconds,
  fps,
  testId,
  onCommit,
}: {
  label: string
  seconds: number
  fps: number
  testId: string
  onCommit: (s: number) => void
}) {
  const [text, setText] = useState<string | null>(null) // null = display mode
  // One holder for the life of the row. The props around it change under it,
  // that is the whole point.
  const pendingRef = useRef<PendingEdit | null>(null)
  if (!pendingRef.current) pendingRef.current = createPendingEdit()
  const pending = pendingRef.current

  // Deselecting the clip removes the focused input, and browsers fire no blur
  // for a focused element that is removed. Flush here too, or the typed time
  // dies with the panel.
  useEffect(() => () => void pending.flush(), [pending])

  const beginEdit = () => {
    // Freeze the clip this time is being typed for, before any selection
    // change can swap the props out from under the open edit.
    pending.begin({
      onCommit,
      // What the row shows, in the space flush compares against: typing back
      // the displayed timecode is not an edit and must write nothing.
      base: quantizeToFrame(seconds, fps),
      normalize: (v) => quantizeToFrame(v, fps),
      parse: (t) => {
        const parsed = parseTimecode(t, fps)
        return parsed !== null && parsed >= 0 ? parsed : null
      },
    })
    setText(formatTimecode(seconds, fps))
  }

  const commit = () => {
    // One-shot: Enter leaves display mode, and the blur that follows it (or a
    // later unmount) must be silent rather than move the clip twice.
    pending.flush()
    setText(null)
  }

  return (
    <PropRow label={label}>
      {text === null ? (
        <button
          type="button"
          data-testid={testId}
          className="cursor-text rounded-field px-1 font-numeric text-ui-sm text-text-primary hover:bg-bg-elevated"
          onClick={beginEdit}
        >
          {formatTimecode(seconds, fps)}
        </button>
      ) : (
        <input
          autoFocus
          data-testid={`${testId}-input`}
          value={text}
          onChange={(e) => {
            setText(e.target.value)
            pending.type(e.target.value)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit()
            else if (e.key === 'Escape') {
              // Abandon: the blur below, and any later unmount, write nothing.
              pending.cancel()
              setText(null)
            }
          }}
          onBlur={(e) => {
            // Ctrl+S: the time is written and the row stays open under his
            // caret, so his next keys are not the editor's (../fieldCommit.ts).
            if (isCommitInPlace(e)) pending.save()
            else commit()
          }}
          onFocus={(e) => e.currentTarget.select()}
          className="w-[92px] rounded-field bg-bg-input px-1 text-right font-numeric text-ui-sm text-text-primary"
        />
      )}
    </PropRow>
  )
}

function ClipPanel({
  clip,
  seq,
  fps,
  playheadS,
  showAudio,
  audioFirst,
  linkedAudio,
  trackId,
}: {
  clip: Clip
  seq: Sequence
  fps: number
  playheadS: number
  showAudio: boolean
  /** Audio-track clips lead with the sound controls (above Speed/Duration). */
  audioFirst: boolean
  /** The linked audio partner of a video clip - its volume shows HERE. */
  linkedAudio?: Clip
  /** The clip's own track - the Start field moves it in place. */
  trackId?: string
}) {
  const isTitle = isTitleClip(clip)

  return (
    <div className="flex flex-col gap-4 p-3">
      {/* Most-important-first (David, 2026-07-18): the EDITING controls lead -
          a title's text, a sound clip's audio, everything else's effects.
          Speed rides INSIDE EffectControls right after the stack (titles pass
          no slot: they have no speed); Audio follows; the read-only Details
          metadata sits LAST (it answers questions, it doesn't edit anything). */}
      {/* A text of a reel decides which clip plays behind it (his ask, 2026-12-22). First, so
          it is in the same place for the reel's own texts and for the ones he adds. */}
      {!audioFirst && <ClipBehindText clip={clip} seq={seq} />}

      {isTitle && (
        <>
          <TitleControls clip={clip} />
          <div className="h-px bg-border" />
        </>
      )}

      {/* A SOUND clip is about its sound: Audio leads even the effects. */}
      {audioFirst && showAudio && (
        <>
          <AudioControls clip={clip} playheadS={playheadS} />
          <div className="h-px bg-border" />
        </>
      )}

      <EffectControls
        clip={clip}
        fps={fps}
        playheadS={playheadS}
        afterStack={isTitle ? undefined : <SpeedControls clip={clip} />}
      />

      <div className="h-px bg-border" />

      {!audioFirst && showAudio && (
        <>
          <AudioControls clip={clip} playheadS={playheadS} />
          <div className="h-px bg-border" />
        </>
      )}

      {/* Clicking the mp4's VIDEO clip must still offer volume - the sound
          lives on the linked audio clip, so edit that partner right here. */}
      {!showAudio && linkedAudio && (
        <>
          <AudioControls clip={linkedAudio} linked playheadS={playheadS} />
          <div className="h-px bg-border" />
        </>
      )}

      {/* Read-only clip metadata, folded and last. Click "Details" to expand. */}
      <details className="group">
        <summary className="flex cursor-default list-none items-center justify-between text-text-muted [&::-webkit-details-marker]:hidden">
          <span className="text-[10px] font-semibold uppercase tracking-[0.12em]">Details</span>
          <span className="font-numeric text-dense text-text-secondary">{formatTimecode(clipDurationS(clip), fps)}</span>
        </summary>
        <div className="mt-2 flex flex-col gap-1">
          {trackId ? (
            <EditableTimecodeRow
              label="Start"
              seconds={clip.startS}
              fps={fps}
              testId="clip-start-timecode"
              onCommit={(s) => updateActiveSequence('Move clip', (sq) => moveGroup(sq, clip.id, trackId, s))}
            />
          ) : (
            <Row label="Start" value={formatTimecode(clip.startS, fps)} />
          )}
          <Row label="End" value={formatTimecode(clipEndS(clip), fps)} />
          <Row label="Duration" value={formatTimecode(clipDurationS(clip), fps)} />
          {!isTitle && <Row label="Source in" value={formatTimecode(clip.inS, fps)} />}
          {!isTitle && <Row label="Source out" value={formatTimecode(clip.outS, fps)} />}
        </div>
      </details>
    </div>
  )
}

/**
 * Nothing selected. The area still ACCEPTS an effect dragged from the browser,
 * and the action it lands on answers in words ("Select a clip first"). Refusing
 * at the cursor would repeat the bug this whole target exists to fix: a drag
 * that ends in nothing, with no reason given.
 */
function InspectorEmpty() {
  const { hot, dropProps } = useEffectDrop([])
  return (
    <div
      data-testid="inspector-empty"
      data-drop-hot={hot ? 'true' : undefined}
      className={`flex flex-1 flex-col items-center justify-center gap-2 rounded-overlay p-4 text-center ${
        hot ? 'ring-2 ring-inset ring-accent-hover' : ''
      }`}
      {...dropProps}
    >
      <SlidersHorizontal size={24} strokeWidth={1.5} className="text-text-muted" aria-hidden />
      <div className="text-ui text-text-muted">Select a clip to edit its properties</div>
    </div>
  )
}

/** The last paused, frame quantized playhead the Inspector showed. */
let pausedPlayheadS = 0

/**
 * The playhead the Inspector reads: FRAME-quantized, because the keyframe UI is
 * frame-accurate anyway and the raw value ticks every animation frame. Even
 * quantized, that re-rendered the whole Effect Controls + KeyframeLane fps x/s
 * DURING PLAYBACK, a big chunk of playback lag. So while PLAYING it holds still:
 * the panel stops re-rendering entirely and its readouts freeze (you watch the
 * monitor, not the inspector, while it plays). They resume the instant you pause.
 *
 * ⛔ FROZEN ON THE LAST PAUSED FRAME, NOT ON A SENTINEL. It used to return -1,
 * which every reader clamps to the clip's first frame, so on a clip with a move
 * the Scale field jumped to its head value the moment he pressed space and
 * snapped back on pause (2026-10-06). The comment always said "freeze".
 */
export function inspectorPlayheadS(s: { ui: { playing: boolean; playheadS: number }; project: Parameters<typeof activeSequence>[0] }): number {
  if (s.ui.playing) return pausedPlayheadS
  const sq = activeSequence(s.project)
  const f = sq.fps > 0 ? sq.fps : 30
  pausedPlayheadS = Math.floor(s.ui.playheadS * f + 1e-6) / f
  return pausedPlayheadS
}

export function Inspector({ width }: { width: number }) {
  const project = useStore((s) => s.project)
  const selection = useStore((s) => s.ui.selection)
  const playheadS = useStore(inspectorPlayheadS)
  const seq = activeSequence(project)
  const selectedTrack: Track | undefined =
    selection.length === 1
      ? seq.tracks.find((t) => t.clips.some((c) => c.id === selection[0]))
      : undefined
  const selected = selectedTrack?.clips.find((c) => c.id === selection[0])

  // Multi-select: enrich every still-existing selected clip with its track +
  // whether it emits sound (mirrors the single-clip `showAudio` rule), so the
  // bulk panel can decide which sections to show.
  const multi: SelectedClip[] =
    selection.length > 1
      ? seq.tracks.flatMap((track) =>
          track.clips
            .filter((c) => selection.includes(c.id))
            .map((clip) => ({
              clip,
              track,
              emitsAudio:
                !isTitleClip(clip) &&
                clipEmitsAudio(track, clip) &&
                (track.kind === 'audio' || !!project.assets[clip.assetId]?.hasAudio),
            })),
        )
      : []
  const selectedAsset: MediaAsset | undefined = selected ? project.assets[selected.assetId] : undefined
  // Show the Audio section when the clip actually contributes sound: an
  // audio-track clip, or an unlinked video clip whose source has audio.
  const showAudio =
    !!selected &&
    !isTitleClip(selected) &&
    !!selectedTrack &&
    clipEmitsAudio(selectedTrack, selected) &&
    (selectedTrack.kind === 'audio' || !!selectedAsset?.hasAudio)

  return (
    <aside
      data-testid="panel-right"
      className="flex min-h-0 shrink-0 flex-col bg-bg-panel"
      style={{ width }}
    >
      <div className="flex h-9 shrink-0 items-center border-b border-border px-3">
        {/* The header says WHAT is being edited, not the name of one of its own
            sections - "Effect Controls" as a panel title while showing clip
            details/speed/audio was a standing source of confusion. */}
        <span className="truncate text-[11px] font-medium uppercase tracking-[0.08em] text-text-secondary">
          {selected
            ? `Clip · ${isTitleClip(selected) ? (selected.title?.text || 'Title') : (selectedAsset?.name ?? 'Missing media')}`
            : multi.length > 1
              ? `${multi.length} clips`
              : 'Inspector'}
        </span>
      </div>
      {selected ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <ClipPanel
            clip={selected}
            seq={seq}
            fps={seq.fps}
            playheadS={playheadS}
            showAudio={showAudio}
            trackId={selectedTrack?.id}
            audioFirst={selectedTrack?.kind === 'audio'}
            linkedAudio={
              selected.linkId !== undefined && selectedTrack?.kind === 'video'
                ? seq.tracks
                    .filter((t) => t.kind === 'audio')
                    .flatMap((t) => t.clips)
                    .find((c) => c.linkId === selected.linkId)
                : undefined
            }
          />
        </div>
      ) : multi.length > 1 ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <MultiInspector selected={multi} />
        </div>
      ) : (
        <InspectorEmpty />
      )}
    </aside>
  )
}
