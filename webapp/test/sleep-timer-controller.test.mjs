import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  SLEEP_TIMER_CHANGED_EVENT,
  SLEEP_TIMER_POST_EXPIRY_GUARD_MS,
  SLEEP_TIMER_STEPS_MIN,
  SLEEP_TIMER_WARNING_MS,
  formatSleepTimerRemaining,
  getNextSleepTimerMinutes,
  installSleepTimer,
  isNativeBackgroundOverlayActive,
  normalizeSleepTimerMinutes,
  pauseActivePlayback
} from '../src/sleep-timer-controller.mjs';
import { LOCALES, loadLocale } from './language-helpers.mjs';

function createHarness(options = {}) {
  const docListeners = new Map();
  const dispatchedEvents = [];
  const notifications = [];
  const timers = new Map();
  const clearedTimers = [];
  const stateUpdates = [];
  let nextTimerId = 1;
  let nowMs = options.initialNowMs || 1_000_000;
  let overlayActive = Boolean(options.overlayActive);

  function makeVideo(overrides = {}) {
    const listeners = new Map();
    return {
      paused: false,
      ended: false,
      pauseCount: 0,
      pause() {
        this.pauseCount += 1;
        this.paused = true;
      },
      addEventListener(type, fn) {
        const list = listeners.get(type) || [];
        list.push(fn);
        listeners.set(type, list);
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type) || [];
        listeners.set(
          type,
          list.filter((item) => item !== fn)
        );
      },
      emit(type, evt = {}) {
        const list = listeners.get(type) || [];
        for (const fn of [...list]) {
          fn({ type, target: this, ...evt });
        }
      },
      listenerCount(type) {
        return (listeners.get(type) || []).length;
      },
      ...overrides
    };
  }

  let videos = options.videos !== undefined ? options.videos : [makeVideo()];
  const domPlayer = options.domPlayer || null;

  function makeCobaltNodeList(items) {
    // Deliberately omit Symbol.iterator to verify Cobalt 23 NodeList safety.
    const list = {
      length: items.length,
      item(i) {
        return items[i] || null;
      }
    };
    for (let i = 0; i < items.length; i += 1) {
      list[i] = items[i];
    }
    return list;
  }

  const doc = {
    getElementById(id) {
      if (
        domPlayer &&
        (id === 'ytlr-player__player-container-player' || id === 'movie_player')
      ) {
        return domPlayer;
      }
      return null;
    },
    querySelector(selector) {
      if (selector === '.html5-video-player') {
        return domPlayer;
      }
      if (selector === 'video') {
        return videos[0] || null;
      }
      return null;
    },
    querySelectorAll(selector) {
      if (selector === 'video') {
        return options.cobaltNodeList ? makeCobaltNodeList(videos) : videos;
      }
      return [];
    },
    addEventListener(type, fn) {
      const list = docListeners.get(type) || [];
      list.push(fn);
      docListeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type) || [];
      docListeners.set(
        type,
        list.filter((item) => item !== fn)
      );
    },
    dispatchEvent(evt) {
      dispatchedEvents.push(evt);
      const list = docListeners.get(evt.type) || [];
      for (const fn of [...list]) {
        fn(evt);
      }
      return true;
    }
  };

  const win = {
    CustomEvent: class MockCustomEvent {
      constructor(type, init) {
        this.type = type;
        this.detail = init && init.detail;
      }
    },
    _yttv: options.yttv,
    h5vcc: options.h5vcc
  };

  const controller = installSleepTimer({
    doc,
    win,
    now: () => nowMs,
    setTimeoutFn(fn, delay) {
      const id = nextTimerId++;
      timers.set(id, { fn, delay, fireAt: nowMs + delay });
      return id;
    },
    clearTimeoutFn(id) {
      clearedTimers.push(id);
      timers.delete(id);
    },
    notify(message, durationMs, variant) {
      notifications.push({ message, durationMs, variant, at: nowMs });
    },
    getText: options.getText,
    isOverlayActive: options.useNativeOverlay ? undefined : () => overlayActive,
    warningLeadMs: options.warningLeadMs,
    postExpiryGuardMs: options.postExpiryGuardMs,
    onChange(state) {
      stateUpdates.push({ ...state, at: nowMs });
    }
  });

  function advanceBy(ms) {
    const target = nowMs + ms;
    while (true) {
      let nextEntry = null;
      let nextId = null;
      for (const [id, entry] of timers.entries()) {
        if (entry.fireAt <= target) {
          if (!nextEntry || entry.fireAt < nextEntry.fireAt) {
            nextEntry = entry;
            nextId = id;
          }
        }
      }
      if (!nextEntry) {
        break;
      }
      nowMs = nextEntry.fireAt;
      timers.delete(nextId);
      nextEntry.fn();
    }
    nowMs = target;
  }

  function emitDoc(type, event = {}) {
    const list = docListeners.get(type) || [];
    for (const fn of [...list]) {
      fn({ type, ...event });
    }
  }

  return {
    controller,
    doc,
    win,
    videos,
    makeVideo,
    setVideos(next) {
      videos = next;
    },
    timers,
    clearedTimers,
    notifications,
    dispatchedEvents,
    stateUpdates,
    docListeners,
    docListenerCount(type) {
      return (docListeners.get(type) || []).length;
    },
    setOverlayActive(active) {
      overlayActive = Boolean(active);
    },
    getNow: () => nowMs,
    setNow(ms) {
      nowMs = ms;
    },
    advanceBy,
    emitDoc
  };
}

test('steps, normalization, cycling helper, and remaining-time formatting', () => {
  assert.deepEqual(SLEEP_TIMER_STEPS_MIN, [0, 15, 30, 45, 60, 90, 120]);
  assert.equal(normalizeSleepTimerMinutes(15), 15);
  assert.equal(normalizeSleepTimerMinutes(45), 45);
  assert.equal(normalizeSleepTimerMinutes(120), 120);
  assert.equal(normalizeSleepTimerMinutes(25), 0);
  assert.equal(normalizeSleepTimerMinutes(-10), 0);
  assert.equal(normalizeSleepTimerMinutes('30'), 0);

  const cycle = [0, 15, 30, 45, 60, 90, 120];
  for (let i = 0; i < cycle.length; i += 1) {
    const expectedNext = cycle[(i + 1) % cycle.length];
    assert.equal(getNextSleepTimerMinutes(cycle[i]), expectedNext);
  }
  assert.equal(getNextSleepTimerMinutes(20), 30);
  assert.equal(getNextSleepTimerMinutes(200), 0);

  assert.equal(formatSleepTimerRemaining(0), 'Off');
  assert.equal(formatSleepTimerRemaining(-1000), 'Off');
  assert.equal(formatSleepTimerRemaining(NaN), 'Off');
  assert.equal(formatSleepTimerRemaining(15 * 60_000), '15 min');
  assert.equal(formatSleepTimerRemaining(14 * 60_000 + 1), '15 min');
  assert.equal(formatSleepTimerRemaining(14 * 60_000), '14 min');
  assert.equal(formatSleepTimerRemaining(30_000), '1 min');
  assert.equal(formatSleepTimerRemaining(1), '1 min');
  assert.equal(
    formatSleepTimerRemaining(0, { off: 'Aus', minutes: '{minutes} Min.' }),
    'Aus'
  );
  assert.equal(
    formatSleepTimerRemaining(45 * 60_000, { off: 'Aus', minutes: '{minutes} Min.' }),
    '45 Min.'
  );
});

test('cycleSleepTimer steps through Off -> 15 -> 30 -> 45 -> 60 -> 90 -> 120 -> Off with toasts', () => {
  const h = createHarness();
  assert.equal(h.controller.getSleepTimerRemainingMs(), 0);
  assert.equal(h.controller.formatRemaining(), 'Off');

  const expectedSteps = [15, 30, 45, 60, 90, 120, 0];
  for (const step of expectedSteps) {
    const result = h.controller.cycleSleepTimer();
    assert.equal(result, step);
    assert.equal(h.controller.getSleepTimerRemainingMs(), step * 60_000);
    assert.equal(
      h.notifications.at(-1).message,
      step === 0 ? 'Sleep timer: Off' : `Sleep timer: ${step} min`
    );
  }

  assert.equal(h.timers.size, 0);
  assert.ok(h.dispatchedEvents.every((evt) => evt.type === SLEEP_TIMER_CHANGED_EVENT));
});

test('setSleepTimerMinutes and cancelSleepTimer manage remaining time and clear old timers', () => {
  const h = createHarness();
  assert.equal(h.controller.setSleepTimerMinutes(30), 30);
  assert.equal(h.controller.getSleepTimerRemainingMs(), 30 * 60_000);
  assert.equal(h.timers.size, 2); // expiry + 1-min warning

  h.advanceBy(10 * 60_000);
  assert.equal(h.controller.getSleepTimerRemainingMs(), 20 * 60_000);
  assert.equal(h.controller.formatRemaining(), '20 min');

  // Re-setting replaces old timers cleanly without firing old deadline.
  assert.equal(h.controller.setSleepTimerMinutes(45, { silent: true }), 45);
  assert.equal(h.controller.getSleepTimerRemainingMs(), 45 * 60_000);
  assert.equal(h.notifications.length, 1); // silent re-set did not emit a second toast

  // Cancelling stops expiry and clears state.
  assert.equal(h.controller.cancelSleepTimer(), true);
  assert.equal(h.controller.cancelSleepTimer(), false);
  assert.equal(h.controller.getSleepTimerRemainingMs(), 0);
  assert.equal(h.timers.size, 0);

  h.advanceBy(60 * 60_000);
  assert.equal(h.videos[0].paused, false);
  assert.equal(h.videos[0].pauseCount, 0);
});

test('fires 1-minute warning toast and pauses both player.pauseVideo() and <video> on expiry', () => {
  const playerCalls = [];
  const domPlayer = {
    pauseVideo() {
      playerCalls.push('pauseVideo');
    }
  };
  const h = createHarness({ domPlayer, cobaltNodeList: true });

  h.controller.setSleepTimerMinutes(15);
  assert.equal(h.notifications.length, 1);
  assert.equal(h.notifications[0].message, 'Sleep timer: 15 min');

  // Advance to 1 minute before expiry (14 min elapsed).
  h.advanceBy(14 * 60_000);
  assert.equal(h.videos[0].paused, false);
  assert.equal(playerCalls.length, 0);
  assert.equal(h.notifications.length, 2);
  assert.equal(h.notifications[1].message, 'Sleep timer: 1 min remaining');
  assert.equal(h.notifications[1].variant, 'yellow');

  // Advance remaining 1 minute -> timer expires.
  h.advanceBy(60_000);
  assert.equal(h.controller.getSleepTimerRemainingMs(), 0);
  assert.equal(h.controller.getSleepTimerState().active, false);
  assert.equal(h.controller.getSleepTimerState().postExpiryGuardActive, true);
  assert.deepEqual(playerCalls, ['pauseVideo']);
  assert.equal(h.videos[0].paused, true);
  assert.equal(h.videos[0].pauseCount, 1);
  assert.equal(h.notifications.length, 3);
  assert.equal(
    h.notifications[2].message,
    'Sleep timer ended — playback paused'
  );
  assert.equal(h.notifications[2].variant, 'yellow');
});

test('pauseActivePlayback falls back to window._yttv player and handles throwing players safely', () => {
  const calls = [];
  const doc = {
    getElementById: () => ({
      pauseVideo() {
        throw new Error('stale DOM player');
      }
    }),
    querySelector: () => null,
    querySelectorAll: () => [
      {
        paused: false,
        pause() {
          calls.push('video.pause');
          this.paused = true;
        }
      }
    ]
  };
  const win = {
    _yttv: {
      ab: {
        instance: {
          pauseVideo() {
            calls.push('yttv.pauseVideo');
          }
        }
      }
    }
  };
  assert.equal(pauseActivePlayback(doc, win), true);
  assert.deepEqual(calls, ['yttv.pauseVideo', 'video.pause']);
});

test('native background overlay suppresses visual toasts while still pausing playback on expiry', () => {
  const h5vccCalls = [];
  const h = createHarness({
    useNativeOverlay: true,
    h5vcc: {
      settings: {
        set(key, value) {
          h5vccCalls.push([key, value]);
          return key === 'Ytaf.BackgroundOverlayActive';
        }
      }
    }
  });

  assert.equal(isNativeBackgroundOverlayActive(h.win), true);
  assert.equal(isNativeBackgroundOverlayActive(null), false);

  h.controller.setSleepTimerMinutes(15, { silent: true });
  h.advanceBy(15 * 60_000);

  // Playback was still paused, and neither warning nor expiry toast was pushed over native overlay.
  assert.equal(h.videos[0].paused, true);
  assert.equal(h.notifications.length, 0);
  assert.ok(h5vccCalls.length >= 2);
});

test('post-expiry autoplay guard pauses unattended playback resume and clears immediately on user interaction', () => {
  const h = createHarness();
  h.controller.setSleepTimerMinutes(15);
  h.advanceBy(15 * 60_000);
  assert.equal(h.videos[0].paused, true);
  assert.equal(h.videos[0].pauseCount, 1);
  assert.equal(h.controller.getSleepTimerState().postExpiryGuardActive, true);

  // Simulate YouTube Up Next autoplay starting a new video 10s later without user input.
  h.advanceBy(10_000);
  h.videos[0].paused = false;
  h.videos[0].emit('play');
  assert.equal(h.videos[0].paused, true);
  assert.equal(h.videos[0].pauseCount, 2);

  // Simulate another autoplay 'playing' event via document capture.
  h.videos[0].paused = false;
  h.emitDoc('playing', { target: h.videos[0] });
  assert.equal(h.videos[0].paused, true);
  assert.equal(h.videos[0].pauseCount, 3);

  // Explicit user key press clears the post-expiry guard immediately.
  h.emitDoc('keydown', { key: 'Enter', keyCode: 13 });
  assert.equal(h.controller.getSleepTimerState().postExpiryGuardActive, false);
  assert.equal(h.docListenerCount('keydown'), 0);
  assert.equal(h.videos[0].listenerCount('play'), 0);

  // Subsequent user-initiated play is NOT paused.
  h.videos[0].paused = false;
  h.videos[0].emit('play');
  assert.equal(h.videos[0].paused, false);
  assert.equal(h.videos[0].pauseCount, 3);
});

test('post-expiry guard expires automatically after guard window and cleans up listeners', () => {
  const h = createHarness({ postExpiryGuardMs: SLEEP_TIMER_POST_EXPIRY_GUARD_MS });
  h.controller.setSleepTimerMinutes(15);
  h.advanceBy(15 * 60_000);
  assert.equal(h.controller.getSleepTimerState().postExpiryGuardActive, true);
  assert.equal(h.docListenerCount('keydown'), 1);

  h.advanceBy(SLEEP_TIMER_POST_EXPIRY_GUARD_MS);
  assert.equal(h.controller.getSleepTimerState().postExpiryGuardActive, false);
  assert.equal(h.docListenerCount('keydown'), 0);
  assert.equal(h.docListenerCount('play'), 0);
  assert.equal(h.videos[0].listenerCount('play'), 0);
});

test('early setTimeout wakeup reschedules instead of pausing prematurely', () => {
  const h = createHarness();
  h.controller.setSleepTimerMinutes(15);

  // Manually trigger the expiry timer callback 5 seconds early.
  const entries = [...h.timers.entries()];
  const expiryEntry = entries.find(([, v]) => v.delay === 15 * 60_000);
  assert.ok(expiryEntry);
  h.setNow(h.getNow() + 15 * 60_000 - 5000);
  h.timers.delete(expiryEntry[0]);
  expiryEntry[1].fn();

  assert.equal(h.videos[0].paused, false);
  assert.equal(h.controller.getSleepTimerRemainingMs(), 5000);

  // Advancing the final 5 seconds completes expiry.
  h.advanceBy(5000);
  assert.equal(h.videos[0].paused, true);
});

test('dispose clears active timers, post-expiry guard, subscribers, and ignores subsequent calls', () => {
  const h = createHarness();
  const seen = [];
  const unsub = h.controller.subscribe((state) => seen.push(state));

  h.controller.setSleepTimerMinutes(15);
  assert.equal(seen.length, 1);
  unsub();

  h.advanceBy(15 * 60_000);
  assert.equal(seen.length, 1);
  assert.equal(h.controller.getSleepTimerState().postExpiryGuardActive, true);

  h.controller.dispose();
  assert.equal(h.timers.size, 0);
  assert.equal(h.docListenerCount('keydown'), 0);
  assert.equal(h.docListenerCount('play'), 0);
  assert.equal(h.videos[0].listenerCount('play'), 0);
  assert.equal(h.controller.setSleepTimerMinutes(30), 0);
  assert.equal(h.controller.cycleSleepTimer(), 0);
  assert.equal(h.controller.getSleepTimerRemainingMs(), 0);
});

test('sleep timer is session-scoped (not persisted in config.js), wired in adblock-main.js, and attributed', () => {
  const configSrc = readFileSync(new URL('../src/config.js', import.meta.url), 'utf8');
  assert.equal(configSrc.includes('sleepTimerMinutes'), false);

  const mainSrc = readFileSync(new URL('../src/adblock-main.js', import.meta.url), 'utf8');
  assert.match(mainSrc, /userScriptStartSleepTimer/);

  const controllerSrc = readFileSync(
    new URL('../src/sleep-timer-controller.mjs', import.meta.url),
    'utf8'
  );
  assert.match(controllerSrc, /SPDX-License-Identifier:\s*GPL-3\.0-only/);
  assert.match(controllerSrc, /f757374cf03ca661f7553f8bf89e5dad9b0d6b9e/);

  const noticeSrc = readFileSync(new URL('../../LICENSES/NOTICE.txt', import.meta.url), 'utf8');
  assert.match(noticeSrc, /sleep-timer-controller\.mjs/);
  assert.match(noticeSrc, /cycleSleepTimer/);
  assert.equal(SLEEP_TIMER_WARNING_MS, 60_000);
});

test('all 28 locales define localized sleep timer UI, toast, and button-mapping strings', () => {
  const en = loadLocale('en');
  const keys = [
    'sleepTimer',
    'sleepTimerOff',
    'sleepTimerMinutes',
    'actionSleepTimer',
    'sleepTimerSetToast',
    'sleepTimerOffToast',
    'sleepTimerWarningToast',
    'sleepTimerEndedToast'
  ];

  assert.equal(LOCALES.length, 28);
  for (const code of LOCALES) {
    const locale = loadLocale(code);
    for (const key of keys) {
      assert.equal(typeof locale.ui[key], 'string', `missing ${code}.ui.${key}`);
      assert.ok(locale.ui[key].trim().length > 0, `empty ${code}.ui.${key}`);
      if (en.ui[key].includes('{minutes}')) {
        assert.ok(
          locale.ui[key].includes('{minutes}'),
          `${code}.ui.${key} missing {minutes}`
        );
      }
      if (code !== 'en' && key !== 'sleepTimerMinutes') {
        assert.notEqual(
          locale.ui[key],
          en.ui[key],
          `${code}.ui.${key} matches English verbatim`
        );
      }
    }
  }
});
