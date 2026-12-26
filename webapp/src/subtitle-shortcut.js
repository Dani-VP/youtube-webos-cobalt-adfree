let pendingToggle = false;

function isEditableTarget(target) {
  if (!target) return false;

  const tagName = (target.tagName || '').toUpperCase();
  return (
    tagName === 'INPUT' ||
    tagName === 'TEXTAREA' ||
    tagName === 'SELECT' ||
    target.isContentEditable === true
  );
}

function isPlayerPage() {
  const body = document.body;
  if (!body) return false;

  return (
    body.classList.contains('WEB_PAGE_TYPE_WATCH') ||
    body.classList.contains('WEB_PAGE_TYPE_SHORTS')
  );
}

function getPlayer(doc = document) {
  return (
    doc.getElementById('ytlr-player__player-container-player') ||
    doc.querySelector('.html5-video-player')
  );
}

function isTrackEnabled(track) {
  return !!(
    track &&
    (track.languageCode || track.vssId)
  );
}

function getCaptionsButton(doc = document) {
  const selectors = [
    'ytlr-captions-button yt-button-container',
    'ytlr-captions-button ytlr-button',
    '[idomkey="TRANSPORT_CONTROLS_BUTTON_TYPE_CAPTIONS"] yt-button-container',
    '[idomkey="TRANSPORT_CONTROLS_BUTTON_TYPE_CAPTIONS"] ytlr-button',
    'ytlr-captions-button'
  ];

  for (let index = 0; index < selectors.length; index += 1) {
    const button = doc.querySelector(selectors[index]);
    if (button) return button;
  }

  return null;
}

function getPressedState(button) {
  const stateElement =
    (button.hasAttribute('aria-pressed') && button) ||
    button.querySelector('[aria-pressed]');

  if (!stateElement) return null;
  const value = stateElement.getAttribute('aria-pressed');
  return value === 'true' ? true : value === 'false' ? false : null;
}

function activateCaptionsButton(button) {
  const instance = button.__instance;
  if (instance && typeof instance.onSelect === 'function') {
    instance.onSelect({
      type: 'click',
      target: button,
      currentTarget: button,
      bubbles: true,
      cancelable: true,
      preventDefault: () => {},
      stopPropagation: () => {}
    });
    return true;
  }

  if (typeof button.click !== 'function') return false;
  button.click();
  return true;
}

function toggleViaButton(player, notify) {
  const button = getCaptionsButton();
  if (!button) return false;

  try {
    if (!activateCaptionsButton(button)) return false;

    setTimeout(() => {
      let isEnabled = null;

      if (player && typeof player.getOption === 'function') {
        try {
          isEnabled = isTrackEnabled(
            player.getOption('captions', 'track')
          );
        } catch (error) {
          console.warn('[ytaf] Could not read subtitle state:', error);
        }
      }

      if (isEnabled === null) {
        isEnabled = getPressedState(button);
      }

      if (isEnabled !== null) {
        notify(isEnabled ? 'on' : 'off');
      }
    }, 250);
    return true;
  } catch (error) {
    console.warn('[ytaf] Subtitle shortcut button fallback failed:', error);
    return false;
  }
}

function toggleWhenButtonIsReady(player, notify) {
  if (toggleViaButton(player, notify)) return true;
  if (pendingToggle) return true;

  pendingToggle = true;
  let attempts = 0;
  const maxAttempts = 15;

  const retry = () => {
    attempts += 1;

    if (toggleViaButton(player, notify)) {
      pendingToggle = false;
      return;
    }

    if (attempts < maxAttempts) {
      setTimeout(retry, 100);
      return;
    }

    pendingToggle = false;
    notify('unavailable');
  };

  setTimeout(retry, 100);
  return true;
}

// Share the actual caption-button activation path with the manual shortcut.
// An empty/missing player track alone is not proof that captions are off.
export function createAutoSubtitleAccess(doc) {
  function readTextTracks() {
    try {
      const video = typeof doc.querySelector === 'function' ?
        doc.querySelector('video') : null;
      const tracks = video && video.textTracks;
      if (!tracks || typeof tracks.length !== 'number') return 'unknown';
      let hasCaptionTrack = false;
      for (let i = 0; i < tracks.length; i += 1) {
        const track = tracks[i];
        if (!track) continue;
        const kind = String(track.kind || '').toLowerCase();
        if (kind && kind !== 'captions' && kind !== 'subtitles') continue;
        hasCaptionTrack = true;
        if (track.mode === 'showing') return 'on';
      }
      return hasCaptionTrack ? 'off' : 'unknown';
    } catch (_) {
      return 'unknown';
    }
  }
  function disableTextTracks() {
    let disabledAny = false;
    try {
      const video = typeof doc.querySelector === 'function' ?
        doc.querySelector('video') : null;
      const tracks = video && video.textTracks;
      if (!tracks || typeof tracks.length !== 'number') return false;
      for (let i = 0; i < tracks.length; i += 1) {
        const track = tracks[i];
        if (!track) continue;
        const kind = String(track.kind || '').toLowerCase();
        if (kind && kind !== 'captions' && kind !== 'subtitles') continue;
        if (track.mode === 'showing') {
          track.mode = 'disabled';
          disabledAny = true;
        }
      }
    } catch (_) {
      // Ignore transient video/textTracks teardown errors.
    }
    return disabledAny;
  }
  function read(player) {
    const button = getCaptionsButton(doc);
    let knownOff = false;
    try {
      if (player && typeof player.getOption === 'function') {
        const track = player.getOption('captions', 'track');
        if (isTrackEnabled(track)) return 'on';
        const list = player.getOption('captions', 'tracklist');
        knownOff = Boolean(track && typeof track === 'object' &&
          Object.keys(track).length === 0 && Array.isArray(list) && list.length);
      }
    } catch (_) {
      // Player API can throw during initialization; fall back to tracks/ARIA.
    }
    const tracksState = readTextTracks();
    if (tracksState === 'on') return 'on';
    const pressed = button ? getPressedState(button) : null;
    if (pressed === true) return 'on';
    if (knownOff) return 'off';
    if (button && pressed === false) return 'off';
    if (tracksState === 'off') return 'off';
    return 'unknown';
  }
  function deactivate(playerOverride) {
    const player = playerOverride || getPlayer(doc);
    const button = getCaptionsButton(doc);
    const buttonUsable = Boolean(
      button && !button.hasAttribute('disabled') &&
      button.getAttribute('aria-disabled') !== 'true'
    );
    const pressed = button ? getPressedState(button) : null;
    let acted = false;

    // When the CC button is mounted and explicitly pressed, toggle via the
    // native button so Leanback's UI and persisted CC state stay in sync.
    if (buttonUsable && pressed === true) {
      try {
        if (activateCaptionsButton(button)) acted = true;
      } catch (_) {
        // Fall through to idempotent player/textTracks disable below.
      }
    }

    // Idempotent player API disable works even when TVHTML5 controls are hidden.
    if (player) {
      let trackStillEnabled = !acted;
      if (acted && typeof player.getOption === 'function') {
        try {
          trackStillEnabled = isTrackEnabled(player.getOption('captions', 'track'));
        } catch (_) {
          trackStillEnabled = true;
        }
      }
      if (trackStillEnabled && typeof player.setOption === 'function') {
        try {
          player.setOption('captions', 'track', {});
          acted = true;
        } catch (_) {
          // Fall through to unloadModule / textTracks.
        }
      }
      if (typeof player.getOption === 'function') {
        try {
          trackStillEnabled = isTrackEnabled(player.getOption('captions', 'track'));
        } catch (_) {
          trackStillEnabled = !acted;
        }
      } else {
        trackStillEnabled = !acted;
      }
      if (trackStillEnabled && typeof player.unloadModule === 'function') {
        try {
          player.unloadModule('captions');
          acted = true;
        } catch (_) {
          // Fall through to textTracks / button fallback.
        }
      }
    }

    if (disableTextTracks()) {
      acted = true;
    }

    if (!acted && buttonUsable) {
      return activateCaptionsButton(button);
    }

    return acted;
  }
  return {
    getPlayer: () => getPlayer(doc),
    read,
    activate() {
      const button = getCaptionsButton(doc);
      if (!button || button.hasAttribute('disabled') ||
          button.getAttribute('aria-disabled') === 'true') return false;
      return activateCaptionsButton(button);
    },
    deactivate,
    isCaptionTarget(target) {
      // Cobalt's internal onSelect may be reached through OK instead of a click.
      for (let node = target; node && node !== doc; node = node.parentElement) {
        const tag = String(node.tagName || '').toLowerCase();
        const idomkey = typeof node.getAttribute === 'function' ?
          String(node.getAttribute('idomkey') || '') : '';
        if (tag === 'ytlr-captions-button' ||
            tag.indexOf('ytlr-caption') === 0 ||
            idomkey === 'TRANSPORT_CONTROLS_BUTTON_TYPE_CAPTIONS' ||
            /caption/i.test(idomkey)) return true;
      }
      return false;
    },
    isCaptionFocused() {
      try {
        const hasFocusMarker = (el) => {
          if (!el) return false;
          if (typeof el.getAttribute === 'function') {
            if (el.getAttribute('aria-selected') === 'true') return true;
            const focusedAttr = el.getAttribute('focused');
            if (focusedAttr !== null && focusedAttr !== undefined &&
                focusedAttr !== 'false') return true;
          }
          const cls = String(el.className || '');
          return /\bfocused\b|--focused\b/i.test(cls);
        };
        const button = getCaptionsButton(doc);
        if (button) {
          if (hasFocusMarker(button)) return true;
          for (let node = button.parentElement; node && node !== doc;
               node = node.parentElement) {
            const tag = String(node.tagName || '').toLowerCase();
            if (tag === 'ytlr-captions-button' ||
                (typeof node.getAttribute === 'function' &&
                 node.getAttribute('idomkey') === 'TRANSPORT_CONTROLS_BUTTON_TYPE_CAPTIONS')) {
              if (hasFocusMarker(node)) return true;
              break;
            }
          }
          if (typeof button.querySelector === 'function' &&
              button.querySelector('[aria-selected="true"], [focused], .focused')) {
            return true;
          }
        }
        if (typeof doc.querySelector === 'function') {
          const sidesheet = doc.querySelector(
            'ytlr-captions-menu, ytlr-captions-options, ytlr-captions-settings-view, ytlr-animated-overlay [idomkey*="CAPTION"]'
          );
          if (sidesheet && this.isCaptionTarget(sidesheet)) return true;
        }
      } catch (_) {
        // Ignore partial DOM mocks or transient teardown errors.
      }
      return false;
    }
  };
}

export function isSubtitleShortcut(evt) {
  if (!evt || evt.type !== 'keydown' || evt.repeat) return false;
  if (isEditableTarget(evt.target) || !isPlayerPage()) return false;

  return (
    evt.key === '0' ||
    evt.code === 'Digit0' ||
    evt.keyCode === 48 ||
    evt.which === 48
  );
}

export function toggleSubtitles(notify) {
  const showNotification =
    typeof notify === 'function' ? notify : () => {};

  if (!document.querySelector('video')) return false;

  // A manual shortcut takes precedence over any pending automatic attempt.
  if (typeof window !== 'undefined' && typeof window.__ytafCancelAutoSubtitles === 'function') {
    window.__ytafCancelAutoSubtitles();
  }
  const player = getPlayer();
  return toggleWhenButtonIsReady(player, showNotification);
}
