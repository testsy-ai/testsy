/** Wait for another run's in-flight charge; never retry an ambiguous generation. */
export async function withLedgerQueue<T>(
  operation: () => Promise<T>,
  pending: () => boolean,
  options: {
    signal?: AbortSignal;
    timeoutMs?: number;
    delayMs?: number;
    reservationCount?: () => number;
  } = {},
) {
  const deadline = Date.now() + (options.timeoutMs ?? 60000),
    delay = options.delayMs ?? 250;
  const wait = async () => {
    if (options.signal?.aborted) throw Error('Run timeout reached while waiting for ledger');
    if (Date.now() >= deadline)
      throw Error('Shared ledger remained busy; no new generation dispatched');
    await new Promise<void>((resolve, reject) => {
      const cancel = () => {
        clearTimeout(timer);
        reject(Error('Run timeout reached while waiting for ledger'));
      };
      const timer = setTimeout(() => {
        options.signal?.removeEventListener('abort', cancel);
        resolve();
      }, delay);
      options.signal?.addEventListener('abort', cancel, { once: true });
    });
  };
  for (;;) {
    while (pending()) await wait();
    if (options.signal?.aborted) throw Error('Run timeout reached while waiting for ledger');
    const reservationsBefore = options.reservationCount?.();
    try {
      return await operation();
    } catch (error) {
      // This exact reserve error occurs before the paid generation is dispatched.
      // Transport errors, unknown charges, pricing/bound errors and ledger-update
      // failures must propagate; replaying those could duplicate a paid request.
      // A lock can also occur on reserve: unchanged run reservation count proves
      // no generation was dispatched. A post-generation lock has a new entry.
      const pendingConflict =
        String(error).includes(
          'Unresolved or in-flight charge; paid calls paused until reconciliation.',
        ) && pending();
      const unreservedLock =
        String(error).includes(
          'Ledger is locked; refusing concurrent mutation. Retry after the active operation ends.',
        ) &&
        reservationsBefore !== undefined &&
        options.reservationCount?.() === reservationsBefore;
      if (!pendingConflict && !unreservedLock) throw error;
      await wait();
    }
  }
}
