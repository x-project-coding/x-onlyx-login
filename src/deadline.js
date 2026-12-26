/**
 * Wait for `promise`, but not forever: rejects with `{ code: 'deadline' }` once `ms` have passed.
 *
 * For CDP/page reads against a renderer that may hang or crash without rejecting pending commands.
 * Bounding the wait prevents session capture or teardown from hanging indefinitely.
 */
export const PAGE_READ_TIMEOUT_MS = 1_500;

export const within = (promise, ms = PAGE_READ_TIMEOUT_MS, timers = globalThis) =>
  new Promise((resolve, reject) => {
    const timer = timers.setTimeout(() => {
      reject(Object.assign(new Error(`no answer within ${ms} ms`), { code: 'deadline' }));
    }, ms);
    Promise.resolve(promise).then(
      (value) => {
        timers.clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        timers.clearTimeout(timer);
        reject(err);
      },
    );
  });
