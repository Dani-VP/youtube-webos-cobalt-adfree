// SPDX-License-Identifier: GPL-3.0-only
// Sleep timer cycling design adapted from Foxtended (foxi69/youtube-webos,
// GPL-3.0, commit f757374cf03ca661f7553f8bf89e5dad9b0d6b9e, src/ui.js —
// cycleSleepTimer).

export const SLEEP_TIMER_STEPS_MIN = [0, 15, 30, 45, 60, 90, 120];
export const SLEEP_TIMER_WARNING_MS = 60 * 1000;
export const SLEEP_TIMER_POST_EXPIRY_GUARD_MS = 60 * 1000;
export const SLEEP_TIMER_CHANGED_EVENT = 'ytaf-sleep-timer-changed';

const USER_INTERACTION_EVENTS = [
  'keydown',
  'mousedown',
  'pointerdown',
  'click'
];

const AUTOPLAY_MEDIA_EVENTS = ['play', 'playing'];

const DEFAULT_TEXT = {
  sleepTimerOff: 'Off',
  sleepTimerMinutes: '{minutes} min',
  sleepTimerSetToast: 'Sleep timer: {minutes} min',
  sleepTimerOffToast: 'Sleep timer: Off',
  sleepTimerWarningToast: 'Sleep timer: 1 min remaining',
  sleepTimerEndedToast: 'Sleep timer ended — playback paused'
};

export function normalizeSleepTimerMinutes(value) {
  return SLEEP_TIMER_STEPS_MIN.includes(value) ? value : 0;
}

export function getNextSleepTimerMinutes(currentMinutes) {
  const numeric = Number(currentMinutes);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return SLEEP_TIMER_STEPS_MIN[1];
  }
  for (let i = 1; i < SLEEP_TIMER_STEPS_MIN.length; i += 1) {
    if (SLEEP_TIMER_STEPS_MIN[i] > numeric) {
      return SLEEP_TIMER_STEPS_MIN[i];
    }
  }
  return 0;
}

export function formatSleepTimerRemaining(remainingMs, labels = {}) {
  const offLabel =
    typeof labels.off === 'string' && labels.off
      ? labels.off
      : DEFAULT_TEXT.sleepTimerOff;
  const minutesTemplate =
    typeof labels.minutes === 'string' && labels.minutes
      ? labels.minutes
      : DEFAULT_TEXT.sleepTimerMinutes;

  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    return offLabel;
  }

  const minutes = Math.max(1, Math.ceil(remainingMs / 60000));
  return minutesTemplate.replace('{minutes}', String(minutes));
}

export function isNativeBackgroundOverlayActive(win) {
  try {
    const settings = win && win.h5vcc && win.h5vcc.settings;
    return Boolean(
      settings &&
        typeof settings.set === 'function' &&
        settings.set('Ytaf.BackgroundOverlayActive', 0)
    );
  } catch {
    return false;
  }
}

function collectVideos(doc) {
  if (!doc) {
    return [];
  }
  if (typeof doc.querySelectorAll === 'function') {
    const list = doc.querySelectorAll('video');
    if (list && typeof list.length === 'number') {
      const result = [];
      for (let i = 0; i < list.length; i += 1) {
        const node = typeof list.item === 'function' ? list.item(i) : list[i];
        if (node) {
          result.push(node);
        }
      }
      return result;
    }
  }
  if (typeof doc.querySelector === 'function') {
    const single = doc.querySelector('video');
    return single ? [single] : [];
  }
  return [];
}

function collectDomPlayers(doc) {
  if (!doc) {
    return [];
  }
  const players = [];
  const add = (node) => {
    if (node && !players.includes(node)) {
      players.push(node);
    }
  };
  if (typeof doc.getElementById === 'function') {
    add(doc.getElementById('ytlr-player__player-container-player'));
    add(doc.getElementById('movie_player'));
  }
  if (typeof doc.querySelector === 'function') {
    add(doc.querySelector('.html5-video-player'));
  }
  return players;
}

function pausePlayerObject(player) {
  if (!player || typeof player !== 'object') {
    return false;
  }
  if (typeof player.pauseVideo === 'function') {
    try {
      player.pauseVideo();
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function pauseActivePlayback(doc, win) {
  const targetDoc = doc || (typeof document !== 'undefined' ? document : null);
  const targetWin = win || (typeof window !== 'undefined' ? window : null);

  let paused = false;

  const domPlayers = collectDomPlayers(targetDoc);
  for (let i = 0; i < domPlayers.length; i += 1) {
    if (pausePlayerObject(domPlayers[i])) {
      paused = true;
    }
  }

  if (!paused) {
    const yttv = targetWin && targetWin._yttv;
    if (yttv && typeof yttv === 'object') {
      const keys = Object.keys(yttv);
      for (let i = 0; i < keys.length; i += 1) {
        const entry = yttv[keys[i]];
        if (
          pausePlayerObject(entry) ||
          pausePlayerObject(entry && entry.instance)
        ) {
          paused = true;
          break;
        }
      }
    }
  }

  const videos = collectVideos(targetDoc);
  for (let i = 0; i < videos.length; i += 1) {
    const video = videos[i];
    if (video && !video.paused && typeof video.pause === 'function') {
      try {
        video.pause();
        paused = true;
      } catch {
        // Ignore transient media pause failures.
      }
    }
  }

  return paused;
}

function dispatchSleepTimerChanged(targetDoc, targetWin, detail) {
  if (!targetDoc || typeof targetDoc.dispatchEvent !== 'function') {
    return;
  }
  const CustomEventCtor =
    targetWin && typeof targetWin.CustomEvent === 'function'
      ? targetWin.CustomEvent
      : typeof CustomEvent === 'function'
        ? CustomEvent
        : null;
  if (CustomEventCtor) {
    try {
      targetDoc.dispatchEvent(
        new CustomEventCtor(SLEEP_TIMER_CHANGED_EVENT, { detail })
      );
      return;
    } catch {
      // Fall back to createEvent below.
    }
  }
  if (typeof targetDoc.createEvent === 'function') {
    try {
      const evt = targetDoc.createEvent('Event');
      evt.initEvent(SLEEP_TIMER_CHANGED_EVENT, true, true);
      evt.detail = detail;
      targetDoc.dispatchEvent(evt);
    } catch {
      // Ignore dispatch failures in minimal test harnesses.
    }
  }
}

export function installSleepTimer(options = {}) {
  const opts = options || {};
  const targetDoc =
    opts.doc || (typeof document !== 'undefined' ? document : null);
  const targetWin =
    opts.win || (typeof window !== 'undefined' ? window : null);

  const getNow = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const scheduleTimeout =
    opts.setTimeoutFn ||
    (targetWin && typeof targetWin.setTimeout === 'function'
      ? targetWin.setTimeout.bind(targetWin)
      : setTimeout);
  const cancelTimeout =
    opts.clearTimeoutFn ||
    (targetWin && typeof targetWin.clearTimeout === 'function'
      ? targetWin.clearTimeout.bind(targetWin)
      : clearTimeout);
  const notify = typeof opts.notify === 'function' ? opts.notify : null;
  const getText = typeof opts.getText === 'function' ? opts.getText : null;
  const isOverlayActive =
    typeof opts.isOverlayActive === 'function'
      ? opts.isOverlayActive
      : () => isNativeBackgroundOverlayActive(targetWin);
  const warningLeadMs =
    typeof opts.warningLeadMs === 'number' && opts.warningLeadMs >= 0
      ? opts.warningLeadMs
      : SLEEP_TIMER_WARNING_MS;
  const postExpiryGuardMs =
    typeof opts.postExpiryGuardMs === 'number' && opts.postExpiryGuardMs >= 0
      ? opts.postExpiryGuardMs
      : SLEEP_TIMER_POST_EXPIRY_GUARD_MS;

  const subscribers = new Set();
  if (typeof opts.onChange === 'function') {
    subscribers.add(opts.onChange);
  }

  let selectedMinutes = 0;
  let expiresAt = null;
  let expiryTimerId = null;
  let warningTimerId = null;
  let postExpiryGuardActive = false;
  let postExpiryGuardUntil = 0;
  let postExpiryGuardTimerId = null;
  let docGuardListenersAttached = false;
  let guardedVideos = [];
  let disposed = false;

  const translate = (key) => {
    if (getText) {
      const value = getText(key);
      if (typeof value === 'string' && value) {
        return value;
      }
    }
    return DEFAULT_TEXT[key] || '';
  };

  const showToast = (
    message,
    durationMs,
    variant,
    { suppressInOverlay = false } = {}
  ) => {
    if (!notify || !message) {
      return;
    }
    if (suppressInOverlay && isOverlayActive()) {
      return;
    }
    notify(message, durationMs, variant);
  };

  const clearScheduledTimers = () => {
    if (expiryTimerId !== null) {
      cancelTimeout(expiryTimerId);
      expiryTimerId = null;
    }
    if (warningTimerId !== null) {
      cancelTimeout(warningTimerId);
      warningTimerId = null;
    }
  };

  const detachGuardedVideos = () => {
    for (let i = 0; i < guardedVideos.length; i += 1) {
      const video = guardedVideos[i];
      if (video && typeof video.removeEventListener === 'function') {
        for (let j = 0; j < AUTOPLAY_MEDIA_EVENTS.length; j += 1) {
          video.removeEventListener(
            AUTOPLAY_MEDIA_EVENTS[j],
            onGuardMediaPlay,
            true
          );
        }
      }
    }
    guardedVideos = [];
  };

  const clearPostExpiryGuard = ({ emit = false } = {}) => {
    const wasActive = postExpiryGuardActive;
    if (postExpiryGuardTimerId !== null) {
      cancelTimeout(postExpiryGuardTimerId);
      postExpiryGuardTimerId = null;
    }
    if (
      docGuardListenersAttached &&
      targetDoc &&
      typeof targetDoc.removeEventListener === 'function'
    ) {
      for (let i = 0; i < USER_INTERACTION_EVENTS.length; i += 1) {
        targetDoc.removeEventListener(
          USER_INTERACTION_EVENTS[i],
          onGuardUserInteraction,
          true
        );
      }
      for (let i = 0; i < AUTOPLAY_MEDIA_EVENTS.length; i += 1) {
        targetDoc.removeEventListener(
          AUTOPLAY_MEDIA_EVENTS[i],
          onGuardMediaPlay,
          true
        );
      }
    }
    docGuardListenersAttached = false;
    detachGuardedVideos();
    postExpiryGuardActive = false;
    postExpiryGuardUntil = 0;
    if (emit && wasActive && !disposed) {
      emitStateChanged();
    }
  };

  const getSleepTimerRemainingMs = () => {
    if (disposed || expiresAt === null) {
      return 0;
    }
    return Math.max(0, expiresAt - getNow());
  };

  const getSleepTimerState = () => {
    const remainingMs = getSleepTimerRemainingMs();
    const active = expiresAt !== null && remainingMs > 0;
    return {
      active,
      selectedMinutes: active ? selectedMinutes : 0,
      remainingMs,
      remainingMinutes: active ? Math.max(1, Math.ceil(remainingMs / 60000)) : 0,
      postExpiryGuardActive
    };
  };

  const emitStateChanged = () => {
    const state = getSleepTimerState();
    for (const listener of subscribers) {
      try {
        listener(state);
      } catch {
        // Isolate subscriber errors.
      }
    }
    dispatchSleepTimerChanged(targetDoc, targetWin, state);
  };

  function onGuardUserInteraction() {
    if (disposed || !postExpiryGuardActive) {
      return;
    }
    clearPostExpiryGuard({ emit: true });
  }

  function onGuardMediaPlay(event) {
    if (disposed || !postExpiryGuardActive) {
      return;
    }
    if (getNow() >= postExpiryGuardUntil) {
      clearPostExpiryGuard({ emit: true });
      return;
    }
    const target = event && event.target;
    if (target && !target.paused && typeof target.pause === 'function') {
      try {
        target.pause();
      } catch {
        // Ignore transient pause failure on target.
      }
    }
    pauseActivePlayback(targetDoc, targetWin);
  }

  const armPostExpiryGuard = () => {
    if (disposed || postExpiryGuardMs <= 0) {
      return;
    }
    clearPostExpiryGuard();
    postExpiryGuardActive = true;
    postExpiryGuardUntil = getNow() + postExpiryGuardMs;

    if (targetDoc && typeof targetDoc.addEventListener === 'function') {
      for (let i = 0; i < USER_INTERACTION_EVENTS.length; i += 1) {
        targetDoc.addEventListener(
          USER_INTERACTION_EVENTS[i],
          onGuardUserInteraction,
          true
        );
      }
      for (let i = 0; i < AUTOPLAY_MEDIA_EVENTS.length; i += 1) {
        targetDoc.addEventListener(
          AUTOPLAY_MEDIA_EVENTS[i],
          onGuardMediaPlay,
          true
        );
      }
      docGuardListenersAttached = true;
    }

    const videos = collectVideos(targetDoc);
    for (let i = 0; i < videos.length; i += 1) {
      const video = videos[i];
      if (video && typeof video.addEventListener === 'function') {
        for (let j = 0; j < AUTOPLAY_MEDIA_EVENTS.length; j += 1) {
          video.addEventListener(
            AUTOPLAY_MEDIA_EVENTS[j],
            onGuardMediaPlay,
            true
          );
        }
        guardedVideos.push(video);
      }
    }

    postExpiryGuardTimerId = scheduleTimeout(() => {
      postExpiryGuardTimerId = null;
      clearPostExpiryGuard({ emit: true });
    }, postExpiryGuardMs);
  };

  const onWarningDue = () => {
    warningTimerId = null;
    if (disposed || expiresAt === null) {
      return;
    }
    const remainingMs = getSleepTimerRemainingMs();
    if (remainingMs <= 0) {
      return;
    }
    showToast(translate('sleepTimerWarningToast'), 3000, 'yellow', {
      suppressInOverlay: true
    });
  };

  const onTimerExpired = () => {
    expiryTimerId = null;
    if (disposed || expiresAt === null) {
      return;
    }
    const remainingMs = expiresAt - getNow();
    if (remainingMs > 250) {
      expiryTimerId = scheduleTimeout(onTimerExpired, remainingMs);
      return;
    }
    clearScheduledTimers();
    selectedMinutes = 0;
    expiresAt = null;
    pauseActivePlayback(targetDoc, targetWin);
    armPostExpiryGuard();
    emitStateChanged();
    showToast(translate('sleepTimerEndedToast'), 4000, 'yellow', {
      suppressInOverlay: true
    });
  };

  const setSleepTimerMinutes = (minutes, { silent = false } = {}) => {
    if (disposed) {
      return 0;
    }
    clearScheduledTimers();
    clearPostExpiryGuard();

    const numeric = Number(minutes);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      selectedMinutes = 0;
      expiresAt = null;
      emitStateChanged();
      if (!silent) {
        showToast(translate('sleepTimerOffToast'), 1800, 'green');
      }
      return 0;
    }

    const durationMs = Math.round(numeric * 60 * 1000);
    selectedMinutes = numeric;
    expiresAt = getNow() + durationMs;
    expiryTimerId = scheduleTimeout(onTimerExpired, durationMs);
    if (warningLeadMs > 0 && durationMs > warningLeadMs) {
      warningTimerId = scheduleTimeout(onWarningDue, durationMs - warningLeadMs);
    }
    emitStateChanged();
    if (!silent) {
      showToast(
        translate('sleepTimerSetToast').replace('{minutes}', String(numeric)),
        1800,
        'green'
      );
    }
    return numeric;
  };

  const cycleSleepTimer = (cycleOptions = {}) => {
    if (disposed) {
      return 0;
    }
    const current =
      expiresAt !== null && getSleepTimerRemainingMs() > 0
        ? selectedMinutes
        : 0;
    const nextMinutes = getNextSleepTimerMinutes(current);
    return setSleepTimerMinutes(nextMinutes, cycleOptions);
  };

  const cancelSleepTimer = ({ silent = true } = {}) => {
    if (disposed) {
      return false;
    }
    const wasActive =
      (expiresAt !== null && getSleepTimerRemainingMs() > 0) ||
      postExpiryGuardActive;
    clearScheduledTimers();
    clearPostExpiryGuard();
    selectedMinutes = 0;
    expiresAt = null;
    if (wasActive) {
      emitStateChanged();
      if (!silent) {
        showToast(translate('sleepTimerOffToast'), 1800, 'green');
      }
    }
    return wasActive;
  };

  const formatRemaining = (labels) =>
    formatSleepTimerRemaining(
      getSleepTimerRemainingMs(),
      labels || {
        off: translate('sleepTimerOff'),
        minutes: translate('sleepTimerMinutes')
      }
    );

  const subscribe = (listener) => {
    if (typeof listener !== 'function') {
      return () => {};
    }
    subscribers.add(listener);
    return () => {
      subscribers.delete(listener);
    };
  };

  const dispose = () => {
    disposed = true;
    clearScheduledTimers();
    clearPostExpiryGuard();
    selectedMinutes = 0;
    expiresAt = null;
    subscribers.clear();
  };

  return {
    setSleepTimerMinutes,
    cycleSleepTimer,
    cancelSleepTimer,
    getSleepTimerRemainingMs,
    getSleepTimerState,
    formatRemaining,
    subscribe,
    dispose
  };
}
