// App-level preferences: the things you ARE, as opposed to the things you DO
// (those are keys and buttons; the command palette that used to list them was
// cut on 2026-08-17). One persisted home so preferences stop breeding in the
// corners of dialogs and dropdown chevrons.

import { create } from 'zustand'
import type { AppGuideApp } from '../engine/appGuides'
import { notePrefsChanged } from './prefsSignal'

/**
 * The artistic themes, added 2026-10-12 on his ask: "make some themes that just look
 * really beautiful, not professional". All dark, each its own data-theme (index.css).
 */
export const ARTISTIC_THEMES = ['snow', 'graffiti', 'sakura', 'aurora', 'sunset'] as const
export type ArtisticTheme = (typeof ARTISTIC_THEMES)[number]

export type ThemeChoice = 'dark' | 'light' | 'system' | 'claude' | ArtisticTheme

/** The concrete themes that map to a data-theme attribute (dark is the default). */
export type ResolvedTheme = 'dark' | 'light' | 'claude' | ArtisticTheme

/** Preview render scale. 1 = full sequence resolution. */
export type PreviewQuality = 1 | 0.5 | 0.25

interface SettingsState {
  theme: ThemeChoice
  /** Preview quality, shared by the Settings dialog and the monitor's own picker. */
  previewQuality: PreviewQuality
  /**
   * How long an effect's Ease In / Ease Out runs, in seconds.
   *
   * A TOOL setting, like a brush size, not a fact about any one clip. It used to
   * be component state inside the ease row, so it snapped back to 0.5 every time
   * the card went away: click the next clip, fold the panel, and the length he
   * had just dialled in was gone. Living here it survives the panel and the
   * session, and it stays off the project file and out of the undo stack, where
   * a tool setting has no business being.
   */
  easeSeconds: number
  /**
   * Export at the platforms' loudness (-14 LUFS, a clean true-peak limiter).
   * His answer, 2026-09-30, to whether every export should land at the level
   * YouTube, TikTok and Instagram play videos at: "Yes, on by default". The
   * export window's switch turns it off for a video and it stays the way he
   * left it, like every other choice here.
   */
  platformLoudness: boolean
  /**
   * The private usage log (state/usageLog.ts): a record of which buttons and keys
   * he uses, kept on this computer and never sent. ON unless he turns it off,
   * because he asked for it, 2026-10-04: *"start tracking my actions in the app".*
   */
  usageLog: boolean
  /**
   * The action-safe and title-safe guides over the preview. Guides only, never
   * exported. ⛔ IT STICKS: it lived in the Monitor's own state and came back off
   * on every start and every F5, and his words, 2026-10-04, were "I was actually
   * using that a lot."
   */
  safeMargins: boolean
  /**
   * The TikTok / Reels app guides over a tall preview: where each app's own buttons and caption
   * cover the picture. Guides only, never exported (engine/appGuides.ts). His call, 2026-10-08:
   * *"TikTok and Reels guides"*, and the setting sticks like safe margins does.
   */
  appGuides: boolean
  /** Which app the guides are drawn for. */
  appGuidesApp: AppGuideApp
  /**
   * TikTok text mode (his ask: "make it so when I choose to, I can make the editor similar to the
   * TikTok-style editor", and "It should also have safe margins"). A mode he chooses, off until he
   * does: new text is TikTok text, typed on the video, kept inside TikTok's safe area. It shows the
   * TikTok guides WITHOUT touching his own guides choice above (engine/appGuides.ts effectiveAppGuides).
   */
  tiktokMode: boolean
}

/** The ease field's own envelope. Shared by the store clamp and the scrub field. */
export const EASE_SECONDS = { min: 0.05, max: 5, step: 0.05, sens: 0.02 } as const
const EASE_DEFAULT = 0.5

// Auto-keyframe used to live here as a persisted global. It does not any more:
// whether a drag animates is now a fact about the CLIP, derived from whether any
// of posX, posY, scale or rotation already carries keyframes. A preference that
// outlived the clip it was set for meant the same drag meant two different
// things on two different nights, and it could desync from what actually
// rendered. Derived, it is always visible in the lanes and can never lie.

const THEME_KEY = 'olpremiere:settings:theme'
const QUALITY_KEY = 'olpremiere:settings:preview-quality'
const EASE_KEY = 'olpremiere:settings:ease-seconds'
const LOUDNESS_KEY = 'olpremiere:settings:platform-loudness'
const USAGE_LOG_KEY = 'olpremiere:settings:usage-log'
const SAFE_MARGINS_KEY = 'olpremiere:settings:safe-margins'
const APP_GUIDES_KEY = 'olpremiere:settings:app-guides'
const APP_GUIDES_APP_KEY = 'olpremiere:settings:app-guides-app'
const TIKTOK_MODE_KEY = 'olpremiere:settings:tiktok-mode'

function read(key: string): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null
  } catch {
    return null
  }
}

function write(key: string, value: string | null): void {
  try {
    if (typeof localStorage === 'undefined') return
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
    notePrefsChanged()
  } catch {
    // Private mode / quota: the in-memory choice still applies for this run.
  }
}

/**
 * The theme a fresh app opens in: Snow, the L1FE look (his ask, 2026-12-18: "import
 * this design style to OL Premiere"). Dark is still one click away, and once he
 * picks it, it is stored by name and kept.
 */
export const DEFAULT_THEME: ThemeChoice = 'snow'

function loadTheme(): ThemeChoice {
  const v = read(THEME_KEY)
  if (v === null) return DEFAULT_THEME
  if (v === 'dark' || v === 'light' || v === 'system' || v === 'claude') return v
  return (ARTISTIC_THEMES as readonly string[]).includes(v ?? '') ? (v as ArtisticTheme) : 'dark'
}

function loadQuality(): PreviewQuality {
  const v = Number(read(QUALITY_KEY))
  return v === 0.5 || v === 0.25 ? v : 1
}

/** Clamp to the field's own envelope, so a hand-edited key can never wedge it. */
function clampEase(v: number): number {
  if (!Number.isFinite(v)) return EASE_DEFAULT
  return Math.min(EASE_SECONDS.max, Math.max(EASE_SECONDS.min, v))
}

function loadEaseSeconds(): number {
  const raw = read(EASE_KEY)
  if (raw === null) return EASE_DEFAULT
  return clampEase(Number(raw))
}

/** On unless he turned it off: only an explicit 'off' is stored. */
const loadPlatformLoudness = (): boolean => read(LOUDNESS_KEY) !== 'off'
const loadUsageLog = (): boolean => read(USAGE_LOG_KEY) !== 'off'
/** Off unless he turned it on: only 'on' is stored. */
const loadSafeMargins = (): boolean => read(SAFE_MARGINS_KEY) === 'on'
const loadAppGuides = (): boolean => read(APP_GUIDES_KEY) === 'on'
/** TikTok unless he picked Reels: only 'reels' is stored. */
const loadAppGuidesApp = (): AppGuideApp => (read(APP_GUIDES_APP_KEY) === 'reels' ? 'reels' : 'tiktok')
/** Off unless he turned it on: only 'on' is stored. */
const loadTiktokMode = (): boolean => read(TIKTOK_MODE_KEY) === 'on'

export const useSettings = create<SettingsState>(() => ({
  theme: loadTheme(),
  previewQuality: loadQuality(),
  easeSeconds: loadEaseSeconds(),
  platformLoudness: loadPlatformLoudness(),
  usageLog: loadUsageLog(),
  safeMargins: loadSafeMargins(),
  appGuides: loadAppGuides(),
  appGuidesApp: loadAppGuidesApp(),
  tiktokMode: loadTiktokMode(),
}))

export function setSafeMargins(on: boolean): void {
  useSettings.setState({ safeMargins: on })
  write(SAFE_MARGINS_KEY, on ? 'on' : null)
}

export function setAppGuides(on: boolean): void {
  useSettings.setState({ appGuides: on })
  write(APP_GUIDES_KEY, on ? 'on' : null)
}

export function setAppGuidesApp(app: AppGuideApp): void {
  useSettings.setState({ appGuidesApp: app })
  write(APP_GUIDES_APP_KEY, app === 'reels' ? 'reels' : null)
}

export function setTiktokMode(on: boolean): void {
  useSettings.setState({ tiktokMode: on })
  write(TIKTOK_MODE_KEY, on ? 'on' : null)
}

export function setPlatformLoudness(on: boolean): void {
  useSettings.setState({ platformLoudness: on })
  write(LOUDNESS_KEY, on ? null : 'off')
}

/** Switch the usage log on or off. Only 'off' is stored, so a fresh profile is on. */
export function setUsageLog(on: boolean): void {
  useSettings.setState({ usageLog: on })
  write(USAGE_LOG_KEY, on ? null : 'off')
}

/** The theme actually in force: 'system' resolves against the OS preference. */
export function resolvedTheme(choice: ThemeChoice): ResolvedTheme {
  if (choice !== 'system') return choice
  if (typeof window === 'undefined' || !window.matchMedia) return 'dark'
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
}

/**
 * Stamp the resolved theme on <html>. Light, Claude and the artistic themes each
 * key off their own data-theme value; dark is the token default, so the attribute
 * is REMOVED rather than set, keeping dark the zero-config baseline. The artistic
 * themes are all dark, so color-scheme stays dark for them (index.css :root).
 */
function applyTheme(choice: ThemeChoice): void {
  if (typeof document === 'undefined') return
  const resolved = resolvedTheme(choice)
  if (resolved === 'dark') delete document.documentElement.dataset.theme
  else document.documentElement.dataset.theme = resolved
}

export function setTheme(choice: ThemeChoice): void {
  useSettings.setState({ theme: choice })
  write(THEME_KEY, choice)
  applyTheme(choice)
}

export function setPreviewQuality(q: PreviewQuality): void {
  useSettings.setState({ previewQuality: q })
  write(QUALITY_KEY, q === 1 ? null : String(q))
}

/** Remember the ease length he last dialled in, for every effect card after it. */
export function setEaseSeconds(seconds: number): void {
  const next = clampEase(seconds)
  useSettings.setState({ easeSeconds: next })
  write(EASE_KEY, next === EASE_DEFAULT ? null : String(next))
}

/** Read every setting again, after their file put them back (prefsHome.ts). */
export function reloadSettings(): void {
  useSettings.setState({
    theme: loadTheme(),
    previewQuality: loadQuality(),
    easeSeconds: loadEaseSeconds(),
    platformLoudness: loadPlatformLoudness(),
    usageLog: loadUsageLog(),
    safeMargins: loadSafeMargins(),
    appGuides: loadAppGuides(),
    appGuidesApp: loadAppGuidesApp(),
    tiktokMode: loadTiktokMode(),
  })
  applyTheme(useSettings.getState().theme)
}

/**
 * Apply the stored theme at boot and follow the OS while the choice is
 * 'system'. Called once from main.tsx before React mounts, so there is no
 * flash of the wrong ground.
 */
export function initSettings(): void {
  applyTheme(useSettings.getState().theme)
  if (typeof window === 'undefined' || !window.matchMedia) return
  const mq = window.matchMedia('(prefers-color-scheme: light)')
  mq.addEventListener?.('change', () => {
    if (useSettings.getState().theme === 'system') applyTheme('system')
  })
}
