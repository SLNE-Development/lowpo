// Nobody sees the page of a command line instance, and a browser gives no animation frames to a window that is not
// shown: whatever waits for one would wait forever. Must be imported first.
const FRAME = 16;
window.requestAnimationFrame = (callback) => window.setTimeout(() => callback(performance.now()), FRAME);
window.cancelAnimationFrame = (handle) => window.clearTimeout(handle);
