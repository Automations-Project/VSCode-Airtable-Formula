import { after } from 'node:test';

/**
 * Hold the event loop open for the life of a test file.
 *
 * The code under test unref()s its own timers and its detached daemon child on
 * purpose: a credential-push grace wait, or a daemon we spawned, must never keep
 * a real process alive. A test that awaits one of those and nothing else leaves
 * the event loop empty, and on Node 22 the runner then cancels it (and every
 * test after it in the file) with "Promise resolution is still pending but the
 * event loop has already resolved". Node 24 does not, which is how these tests
 * passed locally and failed on CI.
 *
 * Call once at the top of any test file that awaits an unref'd wait.
 */
export function keepEventLoopAlive() {
  const timer = setInterval(() => {}, 2 ** 30);
  after(() => clearInterval(timer));
}
