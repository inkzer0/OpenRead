interface DebounceOptions {
  emitLast?: boolean;
  maxWait?: number;
}

/**
 * Debounces a function by waiting `delay` ms after the last call before executing it.
 * If `emitLast` is false, it cancels the call instead of delaying it.
 *
 * @returns A debounced function with additional `flush`, `cancel` and `pending` methods.
 */
export const debounce = <T extends (...args: Parameters<T>) => void | Promise<void>>(
  func: T,
  delay: number,
  options: DebounceOptions = { emitLast: true },
): ((...args: Parameters<T>) => void) & {
  flush: () => void;
  cancel: () => void;
  pending: () => boolean;
} => {
  let timeout: ReturnType<typeof setTimeout> | null = null;
  let lastArgs: Parameters<T> | null = null;
  let firstCallAt: number | null = null;

  const debounced = (...args: Parameters<T>): void => {
    lastArgs = args;
    if (timeout) {
      clearTimeout(timeout);
    }

    if (options.emitLast) {
      const now = Date.now();
      firstCallAt ??= now;
      const wait =
        options.maxWait === undefined
          ? delay
          : Math.max(0, Math.min(delay, options.maxWait - (now - firstCallAt)));
      timeout = setTimeout(() => {
        const args = lastArgs;
        timeout = null;
        lastArgs = null;
        firstCallAt = null;
        if (args) func(...(args as Parameters<T>));
      }, wait);
    } else {
      timeout = setTimeout(() => {
        func(...args);
        timeout = null;
      }, delay);
    }
  };

  /**
   * Immediately executes the last pending debounced function call.
   */
  debounced.flush = () => {
    if (timeout) {
      clearTimeout(timeout);
      timeout = null;
      firstCallAt = null;
      const args = lastArgs;
      lastArgs = null;
      if (args) func(...(args as Parameters<T>));
    }
  };

  /**
   * Cancels the pending debounced function call.
   */
  debounced.cancel = () => {
    if (timeout) {
      clearTimeout(timeout);
      timeout = null;
      lastArgs = null;
      firstCallAt = null;
    }
  };

  /**
   * Whether a call is waiting to run.
   */
  debounced.pending = () => timeout !== null;

  return debounced;
};
