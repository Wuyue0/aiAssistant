// A deadline bounds the wait. Only cooperative I/O can actually be interrupted.
export function deadline(parent: AbortSignal, ms: number, reason: Error) {
  if (!Number.isInteger(ms) || ms <= 0 || ms > 2_147_483_647) throw new RangeError('Invalid timeout')
  const controller = new AbortController()
  const signal = AbortSignal.any([parent, controller.signal])
  const end = performance.now() + ms
  const timer = setTimeout(() => controller.abort(reason), ms)
  return {
    signal,
    check() {
      if (performance.now() >= end) controller.abort(reason)
      signal.throwIfAborted()
    },
    close() { clearTimeout(timer) },
  }
}

export async function waitFor<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  let stop!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason)
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
  })
  try {
    return await Promise.race([pending, cancelled])
  } finally {
    signal.removeEventListener('abort', stop)
  }
}
