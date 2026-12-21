import { create } from 'zustand'

/** An optional inline button on a toast, e.g. "Undo" on a destructive action. */
export interface ToastAction {
  label: string
  onClick: () => void
}

export interface Toast {
  id: number
  message: string
  kind: 'info' | 'success' | 'danger'
  action?: ToastAction
  /** See ToastOptions.replaceKey. */
  replaceKey?: string
  /** See ToastOptions.onClose. */
  onClose?: () => void
}

/** Optional display tuning for a toast. */
export interface ToastOptions {
  /** Override how long the toast stays up (ms). Used for the prominent update banner. */
  durationMs?: number
  /**
   * A toast that says the same kind of thing as one already up REPLACES it
   * rather than stacking under it. Undo and Redo use it: holding Ctrl+Z used to
   * fill the stack with five of them.
   */
  replaceKey?: string
  /**
   * Runs when the toast goes without its button: he clicked it away, or its time ran
   * out. For a toast that is the only sign of something still going on (a reel plan
   * that waits for its clip), so the thing never goes on unseen. Not run when the app
   * takes the toast down itself (dismiss, dismissKey, a replacement).
   */
  onClose?: () => void
}

interface ToastState {
  toasts: Toast[]
  show: (message: string, kind?: Toast['kind'], action?: ToastAction, opts?: ToastOptions) => void
  dismiss: (id: number) => void
  /** Take down the toast shown under this replaceKey, if it is up. */
  dismissKey: (key: string) => void
  /** He clicked the toast away, or its time ran out: it goes, and its onClose runs. */
  close: (id: number) => void
  /** The pointer is on the toast: its clock stops, so it cannot vanish as he reaches for it. */
  hold: (id: number) => void
  /** The pointer left: the clock runs again with the time that was left. */
  release: (id: number) => void
}

let nextId = 1
const TOAST_MS = 3500
// A toast carrying an action lingers longer: the user needs time to reach it.
const TOAST_ACTION_MS = 7000

/** Each toast's clock. `timer` is null while the pointer holds it, and `left` is what remains. */
interface Clock {
  timer: ReturnType<typeof setTimeout> | null
  dueAt: number
  left: number
}
const clocks = new Map<number, Clock>()

function stopClock(id: number): void {
  const c = clocks.get(id)
  if (c?.timer) clearTimeout(c.timer)
  clocks.delete(id)
}

/** Start (or restart) a toast's clock. A held toast stays held, with the full time waiting. */
function runClock(id: number, ms: number): void {
  const held = clocks.get(id)?.timer === null
  stopClock(id)
  if (held) {
    clocks.set(id, { timer: null, dueAt: 0, left: ms })
    return
  }
  const timer = setTimeout(() => useToasts.getState().close(id), ms)
  clocks.set(id, { timer, dueAt: Date.now() + ms, left: ms })
}

export const useToasts = create<ToastState>((set, get) => ({
  toasts: [],
  show(message, kind = 'info', action, opts) {
    const ms = opts?.durationMs ?? (action ? TOAST_ACTION_MS : TOAST_MS)
    // ⛔ THE SAME WORDS AGAIN ARE NOT A SECOND TOAST (2026-10-07). Three presses that said the
    // same thing left three copies stacked over the timeline. One already up with the same
    // message and kind, and no button, stays where it is and its clock starts over.
    const same = action ? undefined : get().toasts.find((t) => !t.action && t.message === message && t.kind === kind)
    if (same) {
      runClock(same.id, ms)
      return
    }
    const id = nextId++
    set((s) => {
      // Cap the stack: a bad folder import (one toast per file) must never
      // wall the screen. Drop the oldest actionless toast past 5, and one that
      // stands for something still going on only when there is nothing else.
      const key = opts?.replaceKey
      let toasts = key ? s.toasts.filter((t) => t.replaceKey !== key) : s.toasts
      if (toasts.length >= 5) {
        const drop = toasts.find((t) => !t.action) ?? toasts.find((t) => !t.onClose)
        toasts = drop ? toasts.filter((t) => t !== drop) : toasts.slice(1)
      }
      const onClose = opts?.onClose
      const toast: Toast = {
        id,
        message,
        kind,
        ...(action ? { action } : {}),
        ...(key ? { replaceKey: key } : {}),
        ...(onClose ? { onClose } : {}),
      }
      return { toasts: [...toasts, toast] }
    })
    runClock(id, ms)
  },
  dismiss(id) {
    stopClock(id)
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }))
  },
  dismissKey(key) {
    for (const t of get().toasts) if (t.replaceKey === key) get().dismiss(t.id)
  },
  close(id) {
    const toast = get().toasts.find((t) => t.id === id)
    get().dismiss(id)
    toast?.onClose?.()
  },
  hold(id) {
    const c = clocks.get(id)
    if (!c?.timer) return
    clearTimeout(c.timer)
    clocks.set(id, { timer: null, dueAt: 0, left: Math.max(0, c.dueAt - Date.now()) })
  },
  release(id) {
    const c = clocks.get(id)
    if (!c || c.timer) return
    clocks.delete(id)
    runClock(id, c.left)
  },
}))
