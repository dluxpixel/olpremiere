// Preload: the ONLY bridge between renderer and main. Emitted as CommonJS
// (out/preload/index.cjs) because a sandboxed preload cannot be an ES module.
// Exposes a minimal, typed `window.api`; no fs, no child_process, no raw
// ipcRenderer leaked to the page.

import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type {
  CutoutResult,
  ExportTaskbarState,
  NativeCaps,
  NativeEncoder,
  NativeExportConfig,
  NativeFinishResult,
  NativeProgress,
  BootProgress,
  NativeStartResult,
  OlApi,
  UpdateStatus,
} from './ipc-types'

/** The path on disk of a file he dropped, or '' for anything that is not one. */
function pathOf(file: unknown): string {
  try {
    // getPathForFile throws for anything that is not a File, and answers '' for one
    // made up in code.
    return webUtils.getPathForFile(file as File)
  } catch {
    return ''
  }
}

const api: OlApi = {
  isElectron: true,
  getVersion: () => ipcRenderer.invoke('app:version'),
  takeCrashRecovered: (): Promise<boolean> => ipcRenderer.invoke('app:takeCrashRecovered'),
  // Real machine memory, because navigator.deviceMemory is capped at 8 GB by the
  // spec and reports TOTAL rather than free. See engine/memoryBudget.ts.
  systemMemory: (): Promise<{ totalKb: number; freeKb: number }> => ipcRenderer.invoke('system:memory'),
  nativeProbe: (): Promise<NativeCaps> => ipcRenderer.invoke('native:probe'),
  nativePickOutput: (encoder: NativeEncoder, suggestedName: string) => ipcRenderer.invoke('native:pickOutput', encoder, suggestedName),
  nativeAudioBegin: (sampleRate: number, channels: number) => ipcRenderer.invoke('native:audioBegin', sampleRate, channels),
  nativeAudioChunk: (interleaved: ArrayBuffer) => ipcRenderer.invoke('native:audioChunk', interleaved),
  nativeAudioFinish: () => ipcRenderer.invoke('native:audioFinish'),
  nativeStart: (config: NativeExportConfig): Promise<NativeStartResult> => ipcRenderer.invoke('native:start', config),
  nativeWriteFrame: (frame: ArrayBuffer) => ipcRenderer.invoke('native:writeFrame', frame),
  nativeFinish: (): Promise<NativeFinishResult> => ipcRenderer.invoke('native:finish'),
  nativeCancel: () => ipcRenderer.invoke('native:cancel'),
  mediaList: () => ipcRenderer.invoke('media:list'),
  mediaBegin: (id: string) => ipcRenderer.invoke('media:begin', id),
  mediaChunk: (id: string, bytes: ArrayBuffer) => ipcRenderer.invoke('media:chunk', id, bytes),
  mediaFinish: (id: string) => ipcRenderer.invoke('media:finish', id),
  mediaCancel: (id: string) => ipcRenderer.invoke('media:cancel', id),
  mediaRead: (id: string, offset: number, length: number) => ipcRenderer.invoke('media:read', id, offset, length),
  mediaSweepUnused: (projectIds: string[], assetIds: string[]) =>
    ipcRenderer.invoke('media:sweepUnused', projectIds, assetIds),
  mediaSweepHold: (why: string) => ipcRenderer.invoke('media:sweepHold', why),
  proxyBegin: () => ipcRenderer.invoke('proxy:begin'),
  proxyChunk: (id: string, bytes: ArrayBuffer) => ipcRenderer.invoke('proxy:chunk', id, bytes),
  proxyFinish: (id: string) => ipcRenderer.invoke('proxy:finish', id),
  proxyRead: (id: string, offset: number, length: number) => ipcRenderer.invoke('proxy:read', id, offset, length),
  proxyRelease: (id: string) => ipcRenderer.invoke('proxy:release', id),
  remuxBegin: () => ipcRenderer.invoke('remux:begin'),
  remuxChunk: (id: string, bytes: ArrayBuffer) => ipcRenderer.invoke('remux:chunk', id, bytes),
  remuxFinish: (id: string, mode?: 'convert' | 'rescue' | 'sdr') => ipcRenderer.invoke('remux:finish', id, mode),
  remuxRead: (id: string, offset: number, length: number) => ipcRenderer.invoke('remux:read', id, offset, length),
  remuxRelease: (id: string) => ipcRenderer.invoke('remux:release', id),
  onRemuxProgress: (cb: (id: string, frac: number) => void) => {
    const l = (_e: unknown, id: string, frac: number) => cb(id, frac)
    ipcRenderer.on('remux:progress', l)
    return () => ipcRenderer.off('remux:progress', l)
  },
  onNativeProgress: (cb: (p: NativeProgress) => void) => {
    const l = (_e: unknown, p: NativeProgress) => cb(p)
    ipcRenderer.on('native:progress', l)
    return () => ipcRenderer.off('native:progress', l)
  },
  onUpdateReady: (cb: (version: string) => void) => {
    const l = (_e: unknown, version: string) => cb(version)
    ipcRenderer.on('update:ready', l)
    return () => ipcRenderer.off('update:ready', l)
  },
  onAutoApplyUpdate: (cb: (version: string) => void) => {
    const l = (_e: unknown, version: string) => cb(version)
    ipcRenderer.on('update:autoApply', l)
    return () => ipcRenderer.off('update:autoApply', l)
  },
  onUpdateError: (cb: (message: string) => void) => {
    const l = (_e: unknown, message: string) => cb(message)
    ipcRenderer.on('update:error', l)
    return () => ipcRenderer.off('update:error', l)
  },
  onUpdateNone: (cb: () => void) => {
    const l = () => cb()
    ipcRenderer.on('update:none', l)
    return () => ipcRenderer.off('update:none', l)
  },
  restartToUpdate: () => ipcRenderer.send('update:install'),
  onBeforeClose: (cb: () => void) => {
    const l = () => cb()
    ipcRenderer.on('app:beforeClose', l)
    // Main holds a close only for a page that said it will answer, so a page
    // that never got this far (a crash at boot) still closes at once.
    ipcRenderer.send('app:closeGate', true)
    return () => {
      ipcRenderer.off('app:beforeClose', l)
      ipcRenderer.send('app:closeGate', false)
    }
  },
  closeReady: (saved: boolean, onlyTheFile?: boolean) => ipcRenderer.send('app:closeReady', saved, onlyTheFile === true),
  setUpdateBusy: (on: boolean) => ipcRenderer.send('update:busy', on),
  getUpdateStatus: (): Promise<UpdateStatus> => ipcRenderer.invoke('update:status:get'),
  checkForUpdates: (): Promise<void> => ipcRenderer.invoke('update:check'),
  reportBootProgress: (progress: BootProgress) => ipcRenderer.send('boot:progress', progress),
  bootFinished: () => ipcRenderer.send('boot:finished'),
  onBootProgress: (cb: (progress: BootProgress) => void) => {
    const l = (_e: unknown, progress: BootProgress) => cb(progress)
    ipcRenderer.on('boot:progress', l)
    return () => ipcRenderer.off('boot:progress', l)
  },
  onBootReady: (cb: () => void) => {
    const l = () => cb()
    ipcRenderer.on('boot:ready', l)
    return () => ipcRenderer.off('boot:ready', l)
  },
  splashShrink: () => ipcRenderer.send('boot:shrink'),
  splashEnter: () => ipcRenderer.send('boot:enter'),
  updateShow: () => ipcRenderer.send('update:show'),
  updateShrink: () => ipcRenderer.send('update:shrink'),
  updateApply: () => ipcRenderer.send('update:apply'),
  updateDismiss: () => ipcRenderer.send('update:dismiss'),
  onUpdateStatus: (cb: (status: UpdateStatus) => void) => {
    const l = (_e: unknown, status: UpdateStatus) => cb(status)
    ipcRenderer.on('update:status', l)
    return () => ipcRenderer.off('update:status', l)
  },
  // Backups: the renderer decides WHAT to save, main decides WHERE. The renderer
  // never learns a filesystem path it could write to on its own.
  backupWrite: (projectName: string, json: string) => ipcRenderer.invoke('backup:write', projectName, json),
  backupList: () => ipcRenderer.invoke('backup:list'),
  backupDir: () => ipcRenderer.invoke('backup:dir'),
  backupRead: (filePath: string) => ipcRenderer.invoke('backup:read', filePath),
  backupReveal: () => ipcRenderer.invoke('backup:reveal'),
  exportReveal: (filePath: string) => ipcRenderer.invoke('export:reveal', filePath),
  exportPickFolder: (title: string, hint: string | null) => ipcRenderer.invoke('export:pickFolder', title, hint),
  exportPresetOutput: (folder: string, base: string, encoder: NativeEncoder) =>
    ipcRenderer.invoke('export:presetOutput', folder, base, encoder),
  exportTaskbar: (state: ExportTaskbarState) => ipcRenderer.invoke('export:taskbar', state),
  projectWrite: (id: string, projectName: string, json: string) =>
    ipcRenderer.invoke('project:write', id, projectName, json),
  projectList: () => ipcRenderer.invoke('project:list'),
  projectRead: (filePath: string) => ipcRenderer.invoke('project:read', filePath),
  projectTrash: (id: string) => ipcRenderer.invoke('project:trash', id),
  projectDir: () => ipcRenderer.invoke('project:dir'),
  reelPlanImport: () => ipcRenderer.invoke('reelplan:import'),
  reelPlanReadClip: (clipId: string, offset: number, length: number) =>
    ipcRenderer.invoke('reelplan:readClip', clipId, offset, length),
  // The paths are taken HERE from the dropped files, never passed in by the page: a
  // File the page constructs has no path (webUtils answers ''), so only what he
  // really dragged reaches main.
  reelPlanImportDrop: (files: File[]) =>
    ipcRenderer.invoke('reelplan:importDrop', files.map(pathOf).filter((p) => p !== '')),
  reelPlanFillDrop: (files: File[]) => ipcRenderer.invoke('reelplan:fillDrop', files.map(pathOf).filter((p) => p !== '')),
  reelPlanCancelWait: () => ipcRenderer.invoke('reelplan:cancelWait'),
  libraryWrite: (json: string) => ipcRenderer.invoke('library:write', json),
  libraryRead: () => ipcRenderer.invoke('library:read'),
  captionStylesWrite: (json: string) => ipcRenderer.invoke('captionStyles:write', json),
  captionStylesRead: () => ipcRenderer.invoke('captionStyles:read'),
  prefsWrite: (json: string) => ipcRenderer.invoke('prefs:write', json),
  prefsRead: () => ipcRenderer.invoke('prefs:read'),
  usageAppend: (day: string, lines: string) => ipcRenderer.invoke('usage:append', day, lines),
  usageDir: () => ipcRenderer.invoke('usage:dir'),
  usageReveal: () => ipcRenderer.invoke('usage:reveal'),
  pickSavePath: (kind: 'export' | 'project', base: string, ext: string, filterName: string) =>
    ipcRenderer.invoke('file:pickSave', kind, base, ext, filterName),
  fileOpenWrite: (target: string, sizeBytes?: number) => ipcRenderer.invoke('file:openWrite', target, sizeBytes),
  fileWriteChunk: (id: number, chunk: ArrayBuffer) => ipcRenderer.invoke('file:writeChunk', id, chunk),
  fileClose: (id: number, ok: boolean) => ipcRenderer.invoke('file:close', id, ok),
  // A pasted picture, cut out by CutStudio. Main makes the request because the
  // page lives on app:// and a POST from here to 127.0.0.1 is cross origin.
  removeBackground: (bytes: ArrayBuffer, mime: string): Promise<CutoutResult> =>
    ipcRenderer.invoke('cutstudio:removeBackground', bytes, mime),
}

contextBridge.exposeInMainWorld('api', api)
