// Counts calls per key in fixed time windows, in memory. The AI routes spend the server's
// own key for anyone who can reach the demo, so a loop calling them must hit a ceiling.
// One process serves the demo: a restart starts the counts over, which is fine for a limit
// meant to stop a loop, not to bill anyone.

// limit() is read on every call, so a test (or a later config reload) can change it.
function createLimiter(options) {
    const windowMs = options.windowMs;
    const limit = options.limit;
    const now = options.now || Date.now;
    const windows = new Map();
    let lastSweep = now();

    // { ok: true } and counts the call, or { ok: false, retryAfter } (seconds) without counting.
    return function take(key) {
        const max = limit();

        // 0 or less turns the limit off, and nothing is counted while it is off.
        if (!(max > 0)) {
            return { ok: true };
        }

        const time = now();

        // Drop windows that have ended, so keys from one-off callers do not pile up.
        if (time - lastSweep >= windowMs) {
            for (const [k, w] of windows) {
                if (time - w.start >= windowMs) {
                    windows.delete(k);
                }
            }
            lastSweep = time;
        }

        let w = windows.get(key);

        if (!w || time - w.start >= windowMs) {
            w = { start: time, count: 0 };
            windows.set(key, w);
        }

        if (w.count >= max) {
            return { ok: false, retryAfter: Math.max(1, Math.ceil((w.start + windowMs - time) / 1000)) };
        }

        w.count++;
        return { ok: true };
    };
}

module.exports = { createLimiter };
