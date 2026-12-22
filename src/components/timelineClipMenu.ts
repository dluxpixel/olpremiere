import { TRANSITION_KINDS, TRANSITION_LABELS } from '../engine/render/types'
import { clipEndS, gapBefore } from '../engine/timeline'
import { quantizeToFrame } from '../engine/timecode'
import { getEffect } from '../engine/effects/registry'
import { FRAME_FITS, frameFitDims, frameFitOf, takesFrameFit } from '../engine/frameFit'
import { MOVES } from '../engine/moves'
import type { Clip, Id, MediaAsset, Sequence, Track } from '../engine/types'
import { comboLabel } from '../keymap'
import { copyClipAttributes, hasClipAttributes, pasteClipAttributes } from '../state/attributes'
import { balanceAllClipLoudness, normalizeClipGain } from '../state/audioActions'
import { applyEffectToClips, removeClipsTransition, setClipsTransition, toggleClipsFlip } from '../state/bulkEdits'
import { copySelection, cutSelection, duplicateSelection, pasteAt } from '../state/clipboard'
import {
  closeAllGapsOnTrack,
  closeGapBeforeClip,
  crossfadeWithNeighbour,
  deleteSelected,
  removeClipTransition,
  setClipTransition,
  splitAtPlayhead,
  topAndTail,
} from '../state/clipEdits'
import { appearanceMenuItems, titleFontSizeItems } from '../state/clipMenus'
import type { MenuItem } from '../state/contextMenu'
import { saveToCategoryItems } from '../state/libraryMenus'
import { effectTypesOn, selectClipsWithEffect } from '../state/sharedEffects'
import { cutPunchAtPlayhead, impactAtPlayhead, punchInAtPlayhead, punchOnBeats, punchOutAtPlayhead, rampWorkArea, whipToNext } from '../state/motionActions'
import { setFrameFitForClips } from '../state/bulkEdits'
import { applyMoveToSelection } from '../state/moveActions'
import { copyClipMove, hasClipMove, pasteClipMove } from '../state/moveClipboard'
import { cutQuietParts } from '../state/silenceActions'
import { applyCaptionStyle } from '../state/captionActions'
import { captionLabel, captionTargets, captionTheseClips } from '../state/captionRun'
import { assetBehindText, setClipBehindTexts, textsAmong, videosToPick } from '../state/clipBehindText'
import { allCaptionStyles, saveCaptionStyleFromClip } from '../state/captionStyles'
import type { useToasts } from '../state/toasts'
import { plural } from '../engine/plural'

export interface ClipMenuContext {
  /** The clip that was right-clicked. */
  clip: Clip
  seq: Sequence
  assets: Record<Id, MediaAsset>
  /** The clips the menu acts on: the whole selection when it was kept, else just `clip`. */
  selNow: Id[]
  /** Right-clicking a clip inside a multi-selection keeps that selection. */
  keepSelection: boolean
  playheadS: number
  show: ReturnType<typeof useToasts.getState>['show']
  /**
   * The menu is for the selection as a whole: a right click on EMPTY timeline
   * with clips selected (Timeline's lane menu). Only the verbs that act on every
   * selected clip are offered, never one that acts on `clip` alone, because he
   * did not point at it: it is only the first selected clip in line order.
   */
  forSelection?: boolean
}

/** How many of `ids` sit on a video track: the clips a look can be pasted onto. */
function pictureCount(seq: Sequence, ids: readonly Id[]): number {
  const n = seq.tracks.filter((t) => t.kind === 'video').reduce((sum, t) => sum + t.clips.filter((c) => ids.includes(c.id)).length, 0)
  return n > 0 ? n : ids.length
}

/**
 * "Close this gap", for a right click on the empty stretch of a line before a
 * clip. After a plain Delete the gap is what he wants gone, and the gap is where
 * he right clicks; Close gap before used to live only on the clip AFTER it.
 * The same close as that item (closeGapBeforeClip), so the other tracks follow
 * it and a locked line is left alone. Nothing after the last clip: that is
 * room, not a gap.
 */
export function gapMenuItems(seq: Sequence, track: Track | null, tS: number): MenuItem[] {
  if (!track || track.clips.some((c) => c.startS < tS && clipEndS(c) > tS)) return []
  const after = track.clips.find((c) => c.startS >= tS)
  if (!after || gapBefore(seq, after.id) <= 1e-4) return []
  return [{ label: 'Close this gap', disabled: track.locked, onClick: () => closeGapBeforeClip(after.id) }]
}

/**
 * The right-click menu of a clip on the timeline, built fresh for each click
 * from the clip, its track and what else is selected.
 */
export function clipContextMenuItems({
  clip,
  seq,
  assets,
  selNow,
  keepSelection,
  playheadS,
  show,
  forSelection = false,
}: ClipMenuContext): MenuItem[] {
  const titleIdsSel = seq.tracks
    .flatMap((t) => t.clips)
    .filter((c) => selNow.includes(c.id) && c.title)
    .map((c) => c.id)
  const playheadInside = playheadS > clip.startS && playheadS < clipEndS(clip)
  // Audio clips adjacent to a same-track neighbour can be crossfaded.
  const track = seq.tracks.find((t) => t.clips.some((c) => c.id === clip.id))
  const idx = track ? track.clips.findIndex((c) => c.id === clip.id) : -1
  const prev = track && idx > 0 ? track.clips[idx - 1] : undefined
  const next = track ? track.clips[idx + 1] : undefined
  const canXfadePrev = !!prev && Math.abs(clipEndS(prev) - clip.startS) < 1e-3
  const canXfadeNext = !!next && Math.abs(clipEndS(clip) - next.startS) < 1e-3
  // Not on a locked track: a crossfade writes fades onto both clips.
  const crossfadeItems =
    track?.kind === 'audio' && !track.locked && (canXfadePrev || canXfadeNext)
      ? [
          ...(canXfadePrev
            ? [{ label: 'Crossfade with previous', onClick: () => crossfadeWithNeighbour(clip.id, 'prev') }]
            : []),
          ...(canXfadeNext
            ? [{ label: 'Crossfade with next', separator: !canXfadePrev, onClick: () => crossfadeWithNeighbour(clip.id, 'next') }]
            : []),
        ]
      : []

  // CAPTION WHAT IS SELECTED. His words, 2026-08-06: "add an option to caption
  // selected clips when I right-click and drag over some clips. Make it so when
  // I click 'Caption this clip', it just captions all of them." And again on
  // 2026-10-03, because it still did not: *"right-clicking and selecting
  // multiple clips just says 'Caption this clip,' and it captions only one."*
  //
  // One item. It is offered on ANY clip whose selection has sound, a picture
  // included, because a picture's sound partner comes with it (captionRun.ts),
  // and its count is what the run will really hear: a linked pair is one take,
  // not two. Several go through ONE pass, one caption track and one undo step.
  const captionIds = keepSelection ? selNow : [clip.id]
  const captionCount = captionTargets(captionIds).length
  const ownSound = track?.kind === 'audio' && !!assets[clip.assetId]?.hasAudio
  const captionEntry: MenuItem[] =
    captionCount > 0 || ownSound
      ? [{ label: captionLabel(captionCount), separator: true, onClick: () => void captionTheseClips(captionIds) }]
      : []

  // The clip behind a text of a reel (state/clipBehindText.ts), for every selected text.
  const texts = textsAmong(seq, assets, keepSelection ? selNow : [clip.id])
  const videos = texts.length > 0 ? videosToPick(assets) : []
  const behind = new Set(videos.length > 0 ? texts.map((id) => assetBehindText(seq, assets, id)) : [])
  const behindItems: MenuItem[] =
    videos.length > 0
      ? [
          {
            label: texts.length > 1 ? `Clip behind these ${texts.length} texts` : 'Clip behind this text',
            separator: true,
            submenu: videos.map((v) => ({
              label: v.name,
              checked: behind.size === 1 && behind.has(v.id),
              onClick: () => setClipBehindTexts(texts, v.id),
            })),
          },
        ]
      : []

  // Cut the quiet parts takes the same clips the caption item does: a dubbed
  // take lands as several clips, and all of them go in one pass and one undo
  // step. One clip goes through the single door, which says why it refuses.
  // The cut works one line at a time (silenceActions.ts), the line of the first
  // clip it is handed, so the clip he right-clicked goes first.
  const lead = captionTargets([clip.id])[0]
  const quietTargets = captionCount > 1 ? captionTargets(captionIds) : [clip.id]
  const quietIds = lead && quietTargets.includes(lead) ? [lead, ...quietTargets.filter((id) => id !== lead)] : quietTargets

  // Beat-driven punches and the loudness verbs, for audio clips with sound.
  const captionItems =
    ownSound
      ? [
          { label: 'Level this clip', onClick: () => void normalizeClipGain(clip.id) },
          {
            label: 'Balance volume across all clips',
            onClick: () => void balanceAllClipLoudness(),
          },
          { label: 'Punch video on beats', onClick: () => void punchOnBeats(clip.id) },
          // Same door as the caption item on purpose: both need a transcript,
          // so they share the wait and the mental model.
          {
            label: quietIds.length > 1 ? `Cut the quiet parts of ${quietIds.length} clips` : 'Cut the quiet parts',
            onClick: () => void cutQuietParts(quietIds),
          },
        ]
      : []

  // Jettism Motion Pack, for video-track clips.
  const nextClip = next
  const nextTouches = !!nextClip && Math.abs(clipEndS(clip) - nextClip.startS) < 1e-3
  // Punch stays top-level (its P key is the workhorse); the rest fold into a
  // Motion submenu so the menu doesn't wall up. Speed-ramp flattens INTO it
  // (one-level submenu limit) as three leaves.
  const movesItems: MenuItem[] =
    track?.kind === 'video' && !clip.title
      ? [
          // The shelf, on the path he already right-clicks. Built from the
          // same table the tiles are, so the two can never drift apart.
          {
            label: selNow.length > 1 ? `Moves · all ${selNow.length}` : 'Moves',
            separator: true,
            submenu: MOVES.map((move) => ({
              label: move.name,
              // ⛔ NOT String(move.digit). Three shipped moves deliberately have
              // no digit, and String(undefined) is the word "undefined", which
              // the menu happily printed where the keyboard shortcut goes. The
              // keyboard side of this exact slip was fixed on 2026-08-18 (it was
              // binding the literal key "undefined"); the menu was missed.
              shortcut: move.digit === undefined ? undefined : String(move.digit),
              onClick: () => applyMoveToSelection(move.id, selNow),
            })),
          },
        ]
      : []
  const motionItems: MenuItem[] =
    track?.kind === 'video' && !clip.title
      ? [
          ...movesItems,
          {
            label: 'Punch in at playhead',
            shortcut: 'P',
            disabled: !playheadInside,
            onClick: () => punchInAtPlayhead(clip.id),
          },
          {
            label: 'Motion',
            submenu: [
              // The other two thirds of the punch verb, on the path he
              // already right-clicks for Punch in. Punch out falls back to
              // the clip's base framing and holds; Cut punch splits here and
              // simply starts the right half bigger, with no animation at all.
              {
                label: 'Punch out at playhead',
                shortcut: 'Shift+P',
                disabled: !playheadInside,
                onClick: () => punchOutAtPlayhead(clip.id),
              },
              { label: 'Cut punch at playhead', disabled: !playheadInside, onClick: () => cutPunchAtPlayhead(clip.id) },
              { label: 'Impact hit at playhead', disabled: !playheadInside, onClick: () => impactAtPlayhead(clip.id) },
              { label: 'Whip to next clip', disabled: !nextTouches, onClick: () => whipToNext(clip.id) },
              ...[2, 3, 0.5].map((f, i) => ({
                label: `Speed ramp ×${f}`,
                separator: i === 0,
                onClick: () => rampWorkArea(clip.id, f),
              })),
            ],
          },
        ]
      : []

  // Transitions had NO menu at all: audio got one-click "Crossfade with
  // previous", video got nothing but a drag from the Effects browser. Both
  // edges are offered on every video clip, because a lone edge now runs the
  // real transition rather than degrading to a fade to black.
  //
  // On every selected picture when the selection was kept, in ONE undo step,
  // like Frame and Flip below: a gym montage is twenty cuts, and picking White
  // Flash with all twenty selected used to put it on one of them.
  const transitionPictures = seq.tracks
    .filter((t) => t.kind === 'video')
    .flatMap((t) => t.clips)
    .filter((c) => (keepSelection ? selNow.includes(c.id) : c.id === clip.id) && !c.title)
  const manyTransitions = transitionPictures.length > 1
  const transitionIds = manyTransitions ? transitionPictures.map((c) => c.id) : [clip.id]
  const transitionItems: MenuItem[] =
    track?.kind === 'video' && !clip.title
      ? (['in', 'out'] as const).map((edge) => {
          const currentOf = (c: Clip) => (edge === 'in' ? c.transitionIn : c.transitionOut)
          const shown = manyTransitions ? transitionPictures : [clip]
          const neighbour = edge === 'in' ? canXfadePrev : canXfadeNext
          const base = edge === 'in' ? 'Transition in' : 'Transition out'
          return {
            label: manyTransitions ? `${base} · all ${transitionPictures.length}` : base,
            separator: edge === 'in',
            submenu: [
              {
                label: 'None',
                checked: shown.every((c) => !currentOf(c)),
                onClick: () =>
                  manyTransitions ? removeClipsTransition(transitionIds, edge) : removeClipTransition(clip.id, edge),
              },
              ...TRANSITION_KINDS.map((kind, i) => ({
                // A lone edge plays the transition against nothing, which is a
                // real look, so we say so rather than hiding half the list.
                label: neighbour || manyTransitions ? TRANSITION_LABELS[kind] : `${TRANSITION_LABELS[kind]} (from nothing)`,
                separator: i === 0,
                checked: shown.every((c) => currentOf(c)?.type === kind),
                onClick: () =>
                  manyTransitions ? setClipsTransition(transitionIds, edge, kind) : setClipTransition(clip.id, edge, kind),
              })),
            ],
          }
        })
      : []

  // Fit inside, Fill and crop, Stretch to fill, on the path he already
  // right-clicks. His ask, 2026-09-29: a 4:3 clip that stretches to 16:9 "when i
  // select to". On every selected picture when the selection was kept, in one
  // undo step. A choice is ticked when every one of them shows it.
  const framePictures = seq.tracks
    .filter((t) => t.kind === 'video')
    .flatMap((t) => t.clips)
    .filter((c) => (keepSelection ? selNow.includes(c.id) : c.id === clip.id) && takesFrameFit(c))
  const frameNow = framePictures.map((c) => frameFitOf(c, frameFitDims(seq, assets[c.assetId])))
  const frameItems: MenuItem[] =
    track?.kind === 'video' && takesFrameFit(clip) && framePictures.length > 0
      ? [
          {
            label: framePictures.length > 1 ? `Frame · all ${framePictures.length}` : 'Frame',
            submenu: FRAME_FITS.map((f) => ({
              label: f.label,
              checked: frameNow.every((now) => now === f.fit),
              onClick: () => setFrameFitForClips(framePictures.map((c) => c.id), f.fit),
            })),
          },
        ]
      : []

  // One-click green-screen removal on a media clip (video/image that HAS a screen).
  // Applies the chroma-key effect, which defaults to keying green at a clean
  // strength: drop-and-done, then fine-tune in the Inspector if edges remain.
  //
  // On every selected picture when the selection was kept, in ONE undo step. It
  // used to key only the clip he right-clicked, while Delete one row below said
  // "Delete 5 clips". His words, 2026-10-04: *"selecting multiple images and
  // putting effects on them that actually apply to all of them."*
  const greenScreenIds = seq.tracks
    .filter((t) => t.kind === 'video')
    .flatMap((t) => t.clips)
    .filter((c) => (keepSelection ? selNow.includes(c.id) : c.id === clip.id) && !c.title && !c.adjustment)
    .map((c) => c.id)
  const greenScreenItems: MenuItem[] =
    track?.kind === 'video' && !clip.title && !clip.adjustment
      ? [
          {
            label: greenScreenIds.length > 1 ? `Remove green screen · all ${greenScreenIds.length}` : 'Remove green screen',
            onClick: () => applyEffectToClips(greenScreenIds.length > 0 ? greenScreenIds : [clip.id], 'chromaKey'),
          },
        ]
      : []

  // "How it appears" - font/size quick-picks + entrance/exit/speed animation,
  // TITLE clips only (video animates via transitions + the Motion submenu).
  // All compile to keyframes (preview == export). Shared with the
  // preview-monitor menu via state/clipMenus.
  // Both target the selected TITLES - so right-clicking one of several
  // selected captions applies to all, and video clips inside a mixed
  // selection are left alone.
  const titleMenuIds = titleIdsSel.length > 1 ? titleIdsSel : [clip.id]
  const appearanceItems = [
    ...titleFontSizeItems(clip, titleMenuIds),
    // A still image takes the selected still images (appearanceMenuItems keeps
    // the clicked clip's kind), never the captions selected beside it.
    ...appearanceMenuItems(clip, clip.title ? titleMenuIds : keepSelection ? selNow : [clip.id]),
  ]

  // Whole STYLE presets: font, size, weight, colour, outline, POSITION, the
  // entrance/exit animation and the effect stack, saved together and reusable.
  //
  // This used to appear ONLY when several titles were selected, so right-clicking
  // the one caption he had just styled offered no way to save it. His ask,
  // 2026-07-28: "make it so when I right-click the text, I can save a preset that
  // I can then use on the auto captions." One title is the normal case, so it is
  // the case that has to work.
  const presetTargets = titleIdsSel.length > 1 ? titleIdsSel : clip.title ? [clip.id] : []
  const bulkTitleItems: MenuItem[] =
    presetTargets.length > 0
      ? [
          {
            label: presetTargets.length > 1 ? `Style preset (all ${presetTargets.length})` : 'Style preset',
            separator: true,
            // The same caption styles the Captions panel keeps, so a look saved
            // here is a style there, and the other way round.
            submenu: [
              ...allCaptionStyles().map((p) => ({
                label: p.name,
                onClick: () => void applyCaptionStyle(p, presetTargets),
              })),
              // Saves ONE title's look, the one he right clicked. On empty space
              // there is none: `clip` is only the first selected clip in line
              // order, so the item is not offered there.
              ...(forSelection
                ? []
                : [
                    {
                      label: 'Save as the caption style',
                      separator: true,
                      onClick: () => {
                        // Capture the clip you right-clicked (fallback: first selected title).
                        const src = clip.title ? clip.id : presetTargets[0]
                        const p = saveCaptionStyleFromClip(src)
                        if (p) show(`Saved. Every new caption uses "${p.name}"`, 'success')
                      },
                    },
                  ]),
            ],
          },
        ]
      : []

  // Save the clip's media to the Library, into a category he names. His words,
  // 2026-09-28: *"when I want to save a sound effect for Battle Cats, I can."*
  // The sound is usually already cut into the edit when he decides it is a
  // keeper, so the timeline is where he is when he wants this. It saves the
  // whole media file, the same thing the bin's Save does, never just the trim.
  const media = !clip.title && !clip.adjustment ? assets[clip.assetId] : undefined
  const libraryItems: MenuItem[] = media
    ? [{ label: 'Save to Library', separator: true, submenu: saveToCategoryItems(media.id) }]
    : []

  // "Select all with Auto Color": every clip carrying one of this clip's effects,
  // so the multi-selection Inspector can change that effect on all of them at
  // once (SharedEffects). His ask, 2026-09-29.
  const effectTypes = effectTypesOn(clip).filter((t) => getEffect(t))
  const selectWithItems: MenuItem[] =
    effectTypes.length === 1
      ? [{ label: `Select all with ${getEffect(effectTypes[0]!)!.label}`, onClick: () => selectClipsWithEffect(effectTypes[0]!) }]
      : effectTypes.length > 1
        ? [
            {
              label: 'Select all with',
              submenu: effectTypes.map((t) => ({ label: getEffect(t)!.label, onClick: () => selectClipsWithEffect(t) })),
            },
          ]
        : []

  // His ask, 2026-10-01: "flip the video ... like flip from right to left".
  // Acts on the whole selection when it was kept, like Moves, and sits with the
  // other picture verbs so the menu still opens on Copy.
  const flipItems: MenuItem[] =
    track?.kind === 'video' && !clip.title
      ? [
          {
            label: `${clip.transform.flipH ? 'Unflip' : 'Flip left to right'}${selNow.length > 1 ? ` · all ${selNow.length}` : ''}`,
            separator: true,
            onClick: () => toggleClipsFlip(selNow),
          },
        ]
      : []

  const copyItems: MenuItem[] = [
    { label: 'Copy', shortcut: comboLabel('mod+c'), separator: selectWithItems.length > 0, onClick: () => copySelection() },
    { label: 'Cut', shortcut: comboLabel('mod+x'), onClick: cutSelection },
    { label: 'Duplicate', shortcut: comboLabel('mod+d'), onClick: duplicateSelection },
  ]
  const pasteAttributesItem: MenuItem = {
    // The count is the pictures it can go on: the sound that rides along in a
    // selection takes no look (pasteClipAttributes), so it is not counted.
    label: keepSelection ? `Paste attributes to ${pictureCount(seq, selNow)}` : 'Paste attributes',
    shortcut: comboLabel('mod+alt+v'),
    disabled: !hasClipAttributes(),
    onClick: () => pasteClipAttributes(keepSelection ? selNow : [clip.id]),
  }
  const pasteMoveItem: MenuItem = {
    label: keepSelection ? `Paste move to ${selNow.length}` : 'Paste move',
    disabled: !hasClipMove(),
    onClick: () => pasteClipMove(keepSelection ? selNow : [clip.id]),
  }
  // On empty space `clip` is only the first selected clip, so Split counts what
  // C would cut there: the selected clips on open lines under the playhead's
  // frame. It was greyed by the first clip alone, and counted the whole
  // selection whatever sat under the playhead.
  const cutAt = quantizeToFrame(playheadS, seq.fps)
  const picked = new Set(selNow)
  const underPlayhead = forSelection
    ? seq.tracks
        .filter((t) => !t.locked)
        .reduce((n, t) => n + t.clips.filter((c) => picked.has(c.id) && cutAt > c.startS && cutAt < clipEndS(c)).length, 0)
    : 0
  const splitItem: MenuItem = {
    // C is the branded single-key cut; the old label advertised only the
    // secondary Ctrl+K chord and hid the key everyone should learn.
    label: forSelection
      ? underPlayhead > 0
        ? `Split ${plural(underPlayhead, 'clip')} at playhead`
        : 'Split at playhead'
      : keepSelection
        ? `Split ${plural(selNow.length, 'clip')} at playhead`
        : 'Split at playhead',
    shortcut: 'C',
    disabled: forSelection ? underPlayhead === 0 : !playheadInside,
    // The SAME verb the C key runs. This used to split only the clip you
    // right-clicked while the Delete item one row below said "Delete 5 clips".
    onClick: () => splitAtPlayhead(),
  }
  const deleteItems: MenuItem[] = [
    {
      // THE LABEL NAMES WHAT GOES. Delete is selection-scoped: either half of
      // a linked pair goes alone (see deleteScoped). It used to say plain
      // "Delete" on a video clip and then take the audio with it, which is
      // exactly the surprise he hit on 2026-08-06. If a clip has a partner,
      // the item says which half this will remove.
      label: keepSelection
        ? `Delete ${plural(selNow.length, 'clip')}`
        : clip.linkId !== undefined
          ? track?.kind === 'audio'
            ? 'Delete audio'
            : 'Delete video'
          : 'Delete',
      shortcut: 'Del',
      separator: true,
      // The SAME verb the Del key runs, lock filter included. The inline copy
      // here skipped it, so right-click Delete removed clips Del refused to.
      onClick: () => deleteSelected(false),
    },
    {
      label: keepSelection ? `Ripple delete ${plural(selNow.length, 'clip')}` : 'Ripple delete',
      shortcut: 'Shift+Del',
      danger: true,
      onClick: () => deleteSelected(true),
    },
  ]

  // ⛔ ON EMPTY SPACE, ONLY WHAT ACTS ON THE WHOLE SELECTION. This menu used to
  // be the FIRST selected clip's own menu: transitions, crossfades, Close gap
  // before, Copy move, Punch in and Save to Library for a clip he never pointed
  // at, and a second paste beside "Paste here". The title looks stay when the
  // first clip is a title, because they then go on every selected title.
  if (forSelection) {
    return [
      ...copyItems,
      { ...pasteAttributesItem, separator: true },
      pasteMoveItem,
      ...behindItems,
      ...captionEntry,
      ...movesItems,
      ...flipItems,
      ...frameItems,
      ...greenScreenItems,
      ...(clip.title ? appearanceItems : []),
      ...bulkTitleItems,
      { ...splitItem, separator: true },
      ...deleteItems,
    ]
  }

  return [
    ...selectWithItems,
    ...copyItems,
    // ⛔ ON THE LINE HE RIGHT CLICKED, 2026-10-04: *"I clicked the V4 ... It
    // pasted it in V2."* The right click selects the clip, which clears the line
    // Ctrl+V remembers, so this used to send the paste back to the line the clip
    // was copied from. It goes on this clip's line, at the playhead's frame; a
    // busy spot passes it to the next free line, with the note that says so.
    {
      label: 'Paste at playhead',
      shortcut: comboLabel('mod+v'),
      onClick: () => pasteAt(seq.tracks.findIndex((t) => t.clips.some((c) => c.id === clip.id)), quantizeToFrame(playheadS, seq.fps)),
    },
    { label: 'Copy attributes', shortcut: comboLabel('mod+alt+c'), separator: true, onClick: () => copyClipAttributes(clip.id) },
    pasteAttributesItem,
    // The MOVE has its own pair, because Paste attributes deliberately leaves a
    // move alone (D99): a paste he thinks is about colour must never delete motion
    // he shaped by hand. Before this, reusing a hand made move meant performing it
    // again on every clip.
    { label: 'Copy move', onClick: () => copyClipMove(clip.id) },
    pasteMoveItem,
    ...crossfadeItems,
    ...transitionItems,
    ...behindItems,
    ...captionEntry,
    ...captionItems,
    ...motionItems,
    ...flipItems,
    ...frameItems,
    ...greenScreenItems,
    ...appearanceItems,
    ...bulkTitleItems,
    ...libraryItems,
    {
      label: 'Trim head to playhead',
      shortcut: 'Q',
      separator: true,
      disabled: !playheadInside,
      onClick: () => topAndTail('in'),
    },
    {
      label: 'Trim tail to playhead',
      shortcut: 'W',
      disabled: !playheadInside,
      onClick: () => topAndTail('out'),
    },
    splitItem,
    ...deleteItems,
    {
      label: 'Close gap before',
      separator: true,
      // A locked track is him saying leave this alone; the engine refuses too.
      disabled: !!track?.locked || gapBefore(seq, clip.id) <= 1e-4,
      onClick: () => closeGapBeforeClip(clip.id),
    },
    ...(track
      ? [
          {
            label: 'Close all gaps on track',
            disabled: track.locked,
            onClick: () => closeAllGapsOnTrack(track.id),
          },
        ]
      : []),
  ]
}
