import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PINNED_OWN_PID, pinOwnPid, useRealPid } from './own-pid.js';

const preloaded = process.pid === PINNED_OWN_PID;
const realPid = process.pid;

describe('own-pid: the preload', () => {
  it('pins process.pid to a value no fixture uses, when the preload is active', (t) => {
    if (!preloaded) {
      t.diagnostic('preload not active (direct single-file run): nothing to assert');
      return;
    }
    assert.equal(process.pid, PINNED_OWN_PID);
    assert.equal(PINNED_OWN_PID, 2_000_000_001);
  });
});

describe('own-pid: pinOwnPid() inside a describe', () => {
  const seen = {};
  describe('pinned scope', () => {
    pinOwnPid();
    it('sees the pinned pid', () => {
      seen.inside = process.pid;
      assert.equal(process.pid, PINNED_OWN_PID);
    });
  });
  it('restores what was in place before it', () => {
    assert.equal(seen.inside, PINNED_OWN_PID);
    assert.equal(process.pid, preloaded ? PINNED_OWN_PID : realPid);
  });
});

// Keep last: useRealPid() lasts for the rest of this file's process.
describe('own-pid: useRealPid()', () => {
  it('gives a pid the OS knows about', () => {
    useRealPid();
    assert.notEqual(process.pid, PINNED_OWN_PID);
    assert.doesNotThrow(() => process.kill(process.pid, 0));
    if (!preloaded) assert.equal(process.pid, realPid);
  });
});
