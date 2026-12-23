// Keeps the second half of a double press from landing on a button that just came under the pointer.

/**
 * How long a press does nothing after an answer. The answer moves the buttons, so the second half of
 * a double press can land on the other one.
 */
export const PAUSE_AFTER_ANSWER_MS = 1000

/** Lets one press through at a time, and none in the pause after the buttons moved. */
export function createPressGate(now: () => number = () => performance.now()) {
  let waiting = false
  let closedUntil = -Infinity
  return {
    /** True when this press may go out. The caller then calls `answered` once. */
    press(): boolean {
      if (waiting || now() < closedUntil) return false
      waiting = true
      return true
    },
    answered() {
      waiting = false
      closedUntil = now() + PAUSE_AFTER_ANSWER_MS
    },
    /** Something else moved the buttons: the same pause as after an answer. */
    pause() {
      closedUntil = now() + PAUSE_AFTER_ANSWER_MS
    },
    isWaiting: () => waiting,
    /** In the pause after an answer: a link that just appeared under the pointer does nothing yet. */
    isPaused: () => now() < closedUntil,
  }
}
