import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import * as policy from '../src/sponsorblock-policy.mjs';
import * as request from '../src/sponsorblock-request.mjs';
import { getSponsorBlockSkipTarget } from '../src/sponsorblock-skip-target.mjs';

const source = readFileSync(new URL('../src/sponsorblock.js', import.meta.url), 'utf8');
const channelId = 'UC' + 'x'.repeat(22);
function setup(action = 'ask', options = {}) {
  const hints = [];
  const notifications = [];
  const timers = new Map();
  let nextTimerId = 1;
  let overlayActive = Boolean(options.overlayActive);
  let queryNodes = options.queryNodes || [];
  let sidesheets = options.sidesheets || [];
  let ytafContainer = options.ytafContainer || null;
  const video = {
    currentTime: 11,
    duration: 100,
    paused: false,
    ended: false,
    seeking: false,
    playbackRate: 1,
    addEventListener() {},
    removeEventListener() {}
  };
  const config = {
    enableSponsorBlock: true,
    enableSponsorBlockUndoPrompt: Boolean(options.undoPromptEnabled),
    sponsorBlockActions: {sponsor: action},
    sponsorBlockExcludedChannels: []
  };
  const window = {
    location: {hash: '#/watch?v=abcdefghijk'},
    innerWidth: options.innerWidth || 1920,
    innerHeight: options.innerHeight || 1080,
    clearTimeout(id) { timers.delete(id); },
    setTimeout(cb, delay) { const id = nextTimerId++; timers.set(id, {cb, delay}); return id; },
    getComputedStyle: (node) => node?._computedStyle || {display: 'block', visibility: 'visible'},
    ytInitialPlayerResponse: {videoDetails: {videoId: 'abcdefghijk', channelId}}
  };
  const document = {
    activeElement: options.activeElement || null,
    body: {
      classList: {contains: key => key === 'WEB_PAGE_TYPE_WATCH'},
      appendChild(node) { hints.push(node); node.parentNode = this; },
      removeChild(node) {
        const idx = hints.indexOf(node);
        if (idx >= 0) hints.splice(idx, 1);
        node.parentNode = null;
      }
    },
    getElementById: () => null,
    querySelector: (selector) => selector === '.ytaf-ui-container' ? ytafContainer : null,
    querySelectorAll: (selector) => selector === 'ytlr-animated-overlay > div' ? sidesheets : queryNodes,
    createElement() { return {style: {}, addEventListener(type, cb) { this[type] = cb; }}; }
  };
  const ctx = vm.createContext({
    ...policy,
    window,
    document,
    getSponsorBlockSkipTarget,
    configRead: name => config[name],
    showNotification(message, duration, variant) { notifications.push({message, duration, variant}); },
    text: (_, key) => key === 'askSkip'
      ? 'OK · {category}'
      : key === 'undoSkipPrompt'
        ? 'OK · Undo {category} skip'
        : key,
    categoryConfig: {sponsor: 'legacySponsor'},
    categoryColors: {},
    isNativeBackgroundOverlayActive: () => overlayActive
  });
  vm.runInContext(source.slice(source.indexOf('function categoryLabel'), source.indexOf('function getVideoDuration')) +
    source.slice(source.indexOf('class SponsorBlockController')) +
    '\nthis.controller = new SponsorBlockController();', ctx);
  const controller = ctx.controller;
  Object.assign(controller, {video, videoID: 'abcdefghijk', segments: [{category: 'sponsor', segment: [10, 20]}]});
  return {
    controller,
    video,
    config,
    hints,
    notifications,
    timers,
    window,
    document,
    ctx,
    setOverlayActive(val) { overlayActive = Boolean(val); },
    setQueryNodes(nodes) { queryNodes = nodes; },
    setSidesheets(nodes) { sidesheets = nodes; },
    setYtafContainer(node) { ytafContainer = node; }
  };
}

test('ask hint leaves playback untouched until OK; OK consumes the prompt once', () => {
  const {controller, video, hints} = setup();
  controller.scheduleSkip();
  assert.equal(video.currentTime,11);
  assert.equal(hints.length,1);
  controller.scheduleSkip();
  assert.equal(hints.length,1);
  assert.equal(controller.confirmPrompt(),true);
  assert.equal(video.currentTime,20);
  assert.equal(hints.length,0);
  assert.equal(controller.confirmPrompt(),false);
});

test('ignoring a hint never seeks; stale OK on a new video is rejected', () => {
  const a = setup();
  a.controller.scheduleSkip();
  a.video.currentTime=21;
  a.controller.scheduleSkip();
  assert.equal(a.hints.length,0);
  assert.equal(a.controller.confirmPrompt(),false);
  assert.equal(a.video.currentTime,21);
  const b = setup();
  b.controller.scheduleSkip();
  b.window.location.hash = '#/watch?v=lmnopqrstuv';
  assert.equal(b.controller.confirmPrompt(),false);
  assert.equal(b.video.currentTime,11);
});

test('auto mode skips silently by default (still recording lastAutoSkip), shows undo prompt only when opted in, and exceptions override both skip modes', () => {
  // Default (enableSponsorBlockUndoPrompt: false): zero on-screen prompt, lastAutoSkip still recorded for button mapping.
  for (const action of ['auto','markers','off']) {
    const {controller, video, hints} = setup(action);
    controller.scheduleSkip();
    assert.equal(video.currentTime, action === 'auto' ? 20 : 11);
    assert.equal(controller.pendingPrompt, null);
    assert.equal(hints.length, 0);
    assert.equal(controller.hasUndoPrompt(), false);
    if (action === 'auto') {
      assert.ok(controller.lastAutoSkip);
      assert.equal(controller.undoLastSkip(), true);
      assert.equal(video.currentTime, 11);
    }
  }
  // Opt-in enabled (enableSponsorBlockUndoPrompt: true): auto mode shows non-focusable undo prompt.
  const optedIn = setup('auto', {undoPromptEnabled: true});
  optedIn.controller.scheduleSkip();
  assert.equal(optedIn.video.currentTime, 20);
  assert.equal(optedIn.hints.length, 1);
  assert.equal(optedIn.controller.hasUndoPrompt(), true);
  assert.equal(optedIn.hints[0].tabIndex, -1);
  assert.equal(optedIn.hints[0].textContent, 'OK · Undo sponsor skip');

  for (const action of ['auto','ask']) {
    const {controller, video, config, hints} = setup(action, {undoPromptEnabled: true});
    config.sponsorBlockExcludedChannels = [{id:channelId,name:'Excluded'}];
    controller.scheduleSkip();
    assert.equal(video.currentTime,11);
    assert.equal(hints.length,0);
  }
});

test('no prompt intercepts OK while the settings menu is open or during seeking', () => {
  const {controller, video, hints} = setup();
  controller.promptUiBlocked = true;
  controller.scheduleSkip();
  assert.equal(hints.length,0);
  controller.promptUiBlocked = false;
  controller.scheduleSkip();
  assert.equal(hints.length,1);
  video.seeking = true;
  assert.equal(controller.confirmPrompt(),false);
  assert.equal(video.currentTime,11);
});

test('manualSkipOrHighlight skips segment in markers mode, confirms prompts, jumps to highlight, and returns none when nothing to skip', () => {
  const markers = setup('markers');
  markers.config.sponsorBlockExcludedChannels = [{id:channelId,name:'Excluded'}];
  assert.equal(markers.controller.manualSkipOrHighlight(), 'skipped');
  assert.equal(markers.video.currentTime, 20);

  const ask = setup('ask');
  ask.controller.scheduleSkip();
  assert.equal(ask.hints.length, 1);
  assert.equal(ask.controller.manualSkipOrHighlight(), 'skipped');
  assert.equal(ask.video.currentTime, 20);
  assert.equal(ask.hints.length, 0);

  const hl = setup('auto');
  hl.video.currentTime = 5;
  hl.controller.highlightTime = 42.5;
  assert.equal(hl.controller.manualSkipOrHighlight(), 'highlight');
  assert.equal(hl.video.currentTime, 42.5);
  assert.equal(hl.controller.manualSkipOrHighlight(), 'none');

  const empty = setup('auto');
  empty.video.currentTime = 5;
  empty.controller.highlightTime = null;
  assert.equal(empty.controller.manualSkipOrHighlight(), 'none');
  assert.equal(empty.video.currentTime, 5);

  // Outside an active playback session, return false without showing a toast.
  empty.video.ended = true;
  assert.equal(empty.controller.manualSkipOrHighlight(), false);
});

test('start registers hashchange, yt-navigate-finish, config, and UI visibility listeners and destroy removes them cleanly', () => {
  const winListeners = [];
  const docListeners = [];
  const track = (list) => ({
    addEventListener(type, fn, capture = false) {
      list.push({ type, fn, capture: Boolean(capture) });
    },
    removeEventListener(type, fn, capture = false) {
      const idx = list.findIndex(
        (entry) => entry.type === type && entry.fn === fn && entry.capture === Boolean(capture)
      );
      if (idx >= 0) list.splice(idx, 1);
    }
  });

  const config = { enableSponsorBlock: false, sponsorBlockActions: {}, sponsorBlockExcludedChannels: [] };
  const windowMock = {
    ...track(winListeners),
    location: { hash: '#/browse' },
    clearTimeout() {},
    setTimeout: () => 1,
    clearInterval() {},
    setInterval: () => 1,
    cancelAnimationFrame() {},
    requestAnimationFrame: () => 1
  };
  const documentMock = {
    ...track(docListeners),
    body: { classList: { contains: () => false } },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => []
  };

  const ctx = vm.createContext({
    ...policy,
    window: windowMock,
    document: documentMock,
    getSponsorBlockSkipTarget,
    configRead: (name) => config[name],
    showNotification() {},
    text: (_, key) => key,
    categoryConfig: { sponsor: 'legacySponsor' },
    categoryColors: {},
    isNativeBackgroundOverlayActive: () => false
  });
  vm.runInContext(
    source.slice(source.indexOf('function categoryLabel'), source.indexOf('function getVideoDuration')) +
      source.slice(source.indexOf('class SponsorBlockController')) +
      '\nthis.controller = new SponsorBlockController();',
    ctx
  );

  const controller = ctx.controller;
  controller.start();

  assert.equal(winListeners.length, 1);
  assert.equal(winListeners[0].type, 'hashchange');
  assert.equal(winListeners[0].capture, true);

  assert.deepEqual(
    docListeners.map(({ type, capture }) => ({ type, capture })),
    [
      { type: 'yt-navigate-finish', capture: true },
      { type: 'ytaf-config-changed', capture: true },
      { type: 'ytaf-ui-visibility-changed', capture: false }
    ]
  );

  // Verify the UI visibility listener actually toggles promptUiBlocked before destroy().
  const uiVisEntry = docListeners.find((entry) => entry.type === 'ytaf-ui-visibility-changed');
  uiVisEntry.fn({ detail: { open: true } });
  assert.equal(controller.promptUiBlocked, true);
  uiVisEntry.fn({ detail: { open: false } });
  assert.equal(controller.promptUiBlocked, false);

  controller.destroy();

  assert.equal(winListeners.length, 0);
  assert.equal(docListeners.length, 0);
  assert.equal(controller.hashChangeHandler, null);
  assert.equal(controller.navigateFinishHandler, null);
  assert.equal(controller.configChangeHandler, null);
  assert.equal(controller.uiVisibilityChangeHandler, null);
});

test('loadVideo requests by hash prefix and keeps only its own segments', () => {
  const {controller, ctx} = setup('auto');
  let url = '';
  let respond;
  Object.assign(ctx, {
    categories: ['sponsor'],
    sponsorblockAPI: 'https://example.test/api',
    skipSegmentsUrl: request.skipSegmentsUrl,
    segmentsForVideo: request.segmentsForVideo,
    requestJSON(requestUrl, onSuccess) { url = requestUrl; respond = onSuccess; },
    normalizeSegments: results => results,
    extractHighlightTime: () => null
  });
  controller.attachVideo = () => {};
  controller.scheduleSkip = () => {};
  controller.observePlayerUI = () => {};
  controller.loadVideo('abcdefghijk');
  assert.match(url, /\/skipSegments\/[0-9a-f]{4}\?/);
  assert.equal(url.includes('abcdefghijk'), false);
  const own = [{category: 'sponsor', segment: [1, 2]}];
  respond([{videoID: 'zzzzzzzzzzz', segments: [{category: 'sponsor', segment: [5, 6]}]},
    {videoID: 'abcdefghijk', segments: own}], 200);
  assert.equal(controller.segments, own);
  assert.equal(controller.fetchStatus, 'segments-loaded');
  assert.equal(controller.lastBody.includes('zzzzzzzzzzz'), false);
});

test('auto-skip records lastAutoSkip, undoLastSkip seeks back, prevents re-skip until segment end, and re-enables afterwards', () => {
  const {controller, video, hints, notifications, timers} = setup('auto', {undoPromptEnabled: true});
  // Add a nested auto segment inside [10, 20] and a later auto segment at [40, 50].
  controller.segments = [
    {category: 'sponsor', segment: [10, 20]},
    {category: 'sponsor', segment: [13, 17]},
    {category: 'sponsor', segment: [40, 50]}
  ];

  controller.scheduleSkip();
  assert.equal(video.currentTime, 20);
  assert.ok(controller.lastAutoSkip);
  assert.equal(controller.lastAutoSkip.from, 11);
  assert.equal(controller.lastAutoSkip.to, 20);
  assert.equal(controller.lastAutoSkip.videoId, 'abcdefghijk');
  assert.equal(typeof controller.lastAutoSkip.at, 'number');
  assert.deepEqual(Array.from(controller.lastAutoSkip.keys), ['sponsor:10:20', 'sponsor:13:17']);
  assert.equal(hints.length, 1);

  // Undo seeks back to 11, clears prompt and lastAutoSkip, and shows confirmation toast.
  assert.equal(controller.undoLastSkip(), true);
  assert.equal(video.currentTime, 11);
  assert.equal(controller.lastAutoSkip, null);
  assert.equal(hints.length, 0);
  assert.equal(notifications.at(-1).message, 'skipUndone');

  // Repeated 250ms polling / timeupdate calls inside [10, 20] must NOT re-skip either segment.
  for (const t of [11, 12, 14, 16, 19.5]) {
    video.currentTime = t;
    controller.scheduleSkip();
    assert.equal(video.currentTime, t);
  }
  // Only the later [40, 50] segment timer should be scheduled, not [13, 17].
  assert.equal(timers.size, 1);
  assert.equal(Math.round(Array.from(timers.values())[0].delay), (40 - 19.5) * 1000);

  // Once playback passes segment end (20), undone entries clear and re-enable cleanly.
  video.currentTime = 20.5;
  controller.scheduleSkip();
  assert.equal(controller.undone, null);

  // Rewinding back into [10, 20] after passing its end auto-skips again cleanly.
  video.currentTime = 11;
  controller.scheduleSkip();
  assert.equal(video.currentTime, 20);
});

test('undoLastSkip guards against missing video, different videoId, ended video, and empty state', () => {
  const {controller, video, window, notifications} = setup('auto');
  controller.scheduleSkip();
  assert.equal(video.currentTime, 20);

  // Different videoId in location rejects undo and clears stale lastAutoSkip.
  window.location.hash = '#/watch?v=lmnopqrstuv';
  assert.equal(controller.undoLastSkip(), false);
  assert.equal(video.currentTime, 20);
  assert.equal(controller.lastAutoSkip, null);

  // Fresh auto-skip on current video, then missing video element.
  window.location.hash = '#/watch?v=abcdefghijk';
  controller.skipped = {};
  video.currentTime = 11;
  controller.scheduleSkip();
  assert.ok(controller.lastAutoSkip);
  controller.video = null;
  assert.equal(controller.undoLastSkip(), false);

  // Restoring video with ended=true returns false without toast.
  controller.video = video;
  video.ended = true;
  const countBefore = notifications.length;
  assert.equal(controller.undoLastSkip({notifyWhenEmpty: true}), false);
  assert.equal(notifications.length, countBefore);

  // Active video with no lastAutoSkip returns false by default, or 'none' + toast for button action.
  video.ended = false;
  controller.lastAutoSkip = null;
  assert.equal(controller.undoLastSkip(), false);
  assert.equal(controller.undoLastSkip({notifyWhenEmpty: true}), 'none');
  assert.equal(notifications.at(-1).message, 'nothingToUndo');
});

test('undo state and timers clear cleanly on video change (loadVideo) and controller destroy', () => {
  const {controller, video, hints, timers, ctx} = setup('auto', {undoPromptEnabled: true});
  Object.assign(ctx, {
    categories: ['sponsor'],
    sponsorblockAPI: 'https://example.test/api',
    skipSegmentsUrl: request.skipSegmentsUrl,
    segmentsForVideo: request.segmentsForVideo,
    requestJSON() {}
  });

  controller.scheduleSkip();
  assert.ok(controller.lastAutoSkip);
  assert.equal(hints.length, 1);
  assert.equal(timers.size, 1);

  controller.loadVideo('lmnopqrstuv');
  assert.equal(controller.lastAutoSkip, null);
  assert.equal(controller.pendingAutoSeek, null);
  assert.equal(controller.undone, null);
  assert.equal(controller.hasUndoPrompt(), false);
  assert.equal(hints.length, 0);
  assert.equal(timers.size, 0);

  // Also verify destroy() clears both lastAutoSkip, undone, and active undo prompt timer.
  controller.videoID = 'abcdefghijk';
  controller.segments = [{category: 'sponsor', segment: [10, 20]}];
  video.currentTime = 11;
  controller.scheduleSkip();
  assert.equal(controller.undoLastSkip(), true);
  assert.ok(controller.undone);
  controller.lastAutoSkip = {from: 11, to: 20, keys: ['sponsor:10:20'], at: Date.now(), videoId: 'abcdefghijk'};
  controller.showUndoPrompt('sponsor');
  assert.equal(hints.length, 1);

  controller.destroy();
  assert.equal(controller.lastAutoSkip, null);
  assert.equal(controller.pendingAutoSeek, null);
  assert.equal(controller.undone, null);
  assert.equal(controller.hasUndoPrompt(), false);
  assert.equal(hints.length, 0);
  assert.equal(timers.size, 0);
});

test('undo prompt survives Cobalt/Starfish seeking=true after auto-skip and accepts OK during seek, but clears on later manual seek', () => {
  // Simulate a real HTMLMediaElement / Starfish seek: setting currentTime sets seeking=true
  // and immediately dispatches timeupdate -> scheduleSkip() while seeking is still true.
  const {controller, video, hints} = setup('auto', {undoPromptEnabled: true});
  let time = 11;
  Object.defineProperty(video, 'currentTime', {
    get() { return time; },
    set(next) {
      time = next;
      video.seeking = true;
      // Synchronous timeupdate during seek start must NOT destroy the undo prompt.
      controller.scheduleSkip();
    },
    configurable: true
  });

  controller.scheduleSkip();
  assert.equal(video.currentTime, 20);
  assert.equal(video.seeking, true);
  assert.equal(hints.length, 1);
  assert.equal(controller.hasUndoPrompt(), true);

  // Repeated 250ms poll ticks while Starfish is still decoding the seek target keep the prompt alive.
  controller.scheduleSkip();
  controller.scheduleSkip();
  assert.equal(hints.length, 1);
  assert.equal(controller.hasUndoPrompt(), true);

  // Confirming OK while our own auto-skip seek is still finishing works immediately.
  assert.equal(controller.confirmUndoPrompt(), true);
  assert.equal(video.currentTime, 11);
  assert.equal(hints.length, 0);

  // Case 2: Async seek start (queued pre-seek timeupdate with seeking=false, then Starfish enters seeking=true,
  // then seek finishes seeking=false, then user manually scrubs seeking=true -> prompt clears).
  const asyncCase = setup('auto', {undoPromptEnabled: true});
  asyncCase.controller.scheduleSkip();
  assert.equal(asyncCase.hints.length, 1);
  // Pre-seek timeupdate while seeking is still false must not drop pendingAutoSeek.
  asyncCase.controller.scheduleSkip();
  // Starfish now enters seeking=true during our auto-skip -> prompt stays alive.
  asyncCase.video.seeking = true;
  asyncCase.controller.scheduleSkip();
  assert.equal(asyncCase.hints.length, 1);
  // Starfish finishes seeking -> pendingAutoSeek settles and prompt stays visible.
  asyncCase.video.seeking = false;
  asyncCase.controller.scheduleSkip();
  assert.equal(asyncCase.hints.length, 1);
  assert.equal(asyncCase.controller.pendingAutoSeek, null);
  // Later user manual scrub -> seeking=true without pendingAutoSeek clears the undo prompt.
  asyncCase.video.seeking = true;
  asyncCase.controller.scheduleSkip();
  assert.equal(asyncCase.hints.length, 0);
  assert.equal(asyncCase.controller.hasUndoPrompt(), false);
});

test('undo prompt respects canPrompt (native background overlay, settings modal, queue modal, collapsed shells) and auto-dismisses', () => {
  // 1. Native background overlay active -> auto-skip still works & records lastAutoSkip, but no prompt shown.
  const overlay = setup('auto', {overlayActive: true, undoPromptEnabled: true});
  overlay.controller.scheduleSkip();
  assert.equal(overlay.video.currentTime, 20);
  assert.ok(overlay.controller.lastAutoSkip);
  assert.equal(overlay.hints.length, 0);
  assert.equal(overlay.controller.hasUndoPrompt(), false);

  // 2. Settings modal open -> prompt suppressed.
  const settings = setup('auto', {undoPromptEnabled: true});
  settings.controller.promptUiBlocked = true;
  settings.controller.scheduleSkip();
  assert.equal(settings.video.currentTime, 20);
  assert.ok(settings.controller.lastAutoSkip);
  assert.equal(settings.hints.length, 0);

  // 3. Queue modal open with a Cobalt-style non-iterable NodeList -> prompt suppressed.
  const nonIterableList = {
    0: {getAttribute: () => null, getClientRects: () => [{width: 400, height: 600}]},
    length: 1
  };
  const queue = setup('auto', {queryNodes: nonIterableList, undoPromptEnabled: true});
  queue.controller.scheduleSkip();
  assert.equal(queue.video.currentTime, 20);
  assert.ok(queue.controller.lastAutoSkip);
  assert.equal(queue.hints.length, 0);

  // 3b. Collapsed 0x0 or hidden YouTube TV dialog shell does NOT falsely suppress the undo prompt.
  const collapsedDialogShell = {
    0: {
      getAttribute: () => null,
      getBoundingClientRect: () => ({width: 0, height: 0}),
      getClientRects: () => [{width: 0, height: 0}]
    },
    length: 1
  };
  const shellCase = setup('auto', {queryNodes: collapsedDialogShell, undoPromptEnabled: true});
  shellCase.controller.scheduleSkip();
  assert.equal(shellCase.video.currentTime, 20);
  assert.equal(shellCase.hints.length, 1);

  // 4. Normal playback: prompt auto-dismisses after UNDO_PROMPT_DURATION_MS, while lastAutoSkip remains for mapped button.
  const normal = setup('auto', {undoPromptEnabled: true});
  normal.controller.scheduleSkip();
  assert.equal(normal.hints.length, 1);
  assert.equal(normal.timers.size, 1);
  const [entry] = Array.from(normal.timers.values());
  assert.equal(entry.delay, policy.UNDO_PROMPT_DURATION_MS);
  entry.cb();
  assert.equal(normal.hints.length, 0);
  assert.equal(normal.controller.hasUndoPrompt(), false);
  assert.ok(normal.controller.lastAutoSkip);
  assert.equal(normal.controller.undoLastSkip(), true);
  assert.equal(normal.video.currentTime, 11);

  // 5. Clicking / confirming the Undo prompt triggers undoLastSkip once; pausing clears prompt so OK unpauses.
  const clickCase = setup('auto', {undoPromptEnabled: true});
  clickCase.controller.scheduleSkip();
  assert.equal(clickCase.hints.length, 1);
  clickCase.hints[0].click({preventDefault() {}, stopPropagation() {}});
  assert.equal(clickCase.video.currentTime, 11);
  assert.equal(clickCase.hints.length, 0);
  assert.equal(clickCase.controller.confirmUndoPrompt(), false);

  const pausedCase = setup('auto', {undoPromptEnabled: true});
  pausedCase.controller.scheduleSkip();
  assert.equal(pausedCase.hints.length, 1);
  pausedCase.video.paused = true;
  pausedCase.controller.scheduleSkip();
  assert.equal(pausedCase.hints.length, 0);
  assert.equal(pausedCase.controller.confirmUndoPrompt(), false);
  // Dedicated remote button can still undo while paused.
  assert.equal(pausedCase.controller.undoLastSkip(), true);
  assert.equal(pausedCase.video.currentTime, 11);
});

test('undo prompt is suppressed and OK is never intercepted when YTAF settings modal (.ytaf-ui-container) is open', () => {
  // 1. .ytaf-ui-container already open at skip time (even without ytaf-ui-visibility-changed event).
  const openContainer = {
    style: {display: 'block', visibility: 'visible'},
    _computedStyle: {display: 'block', visibility: 'visible'}
  };
  const alreadyOpen = setup('auto', {undoPromptEnabled: true, ytafContainer: openContainer});
  alreadyOpen.controller.scheduleSkip();
  assert.equal(alreadyOpen.video.currentTime, 20);
  assert.equal(alreadyOpen.hints.length, 0);
  assert.equal(alreadyOpen.controller.hasUndoPrompt(), false);
  assert.equal(alreadyOpen.controller.confirmUndoPrompt(), false);

  // 2. .ytaf-ui-container closed at skip time, then opened during the 5s undo window:
  //    confirmUndoPrompt() rejects OK immediately (even before next scheduleSkip tick) and clears prompt.
  const menuContainer = {
    style: {display: 'none', visibility: 'hidden'},
    _computedStyle: {display: 'none', visibility: 'hidden'}
  };
  const openedAfter = setup('auto', {undoPromptEnabled: true, ytafContainer: menuContainer});
  openedAfter.controller.scheduleSkip();
  assert.equal(openedAfter.hints.length, 1);
  assert.equal(openedAfter.controller.hasUndoPrompt(), true);

  menuContainer.style.display = 'block';
  menuContainer.style.visibility = 'visible';
  menuContainer._computedStyle = {display: 'block', visibility: 'visible'};
  assert.equal(openedAfter.controller.confirmUndoPrompt(), false);
  assert.equal(openedAfter.video.currentTime, 20);
  assert.equal(openedAfter.hints.length, 0);
  assert.equal(openedAfter.controller.hasUndoPrompt(), false);

  // 3. Opening .ytaf-ui-container after skip is also cleared on next scheduleSkip() poll.
  const openedBeforePoll = setup('auto', {undoPromptEnabled: true});
  openedBeforePoll.controller.scheduleSkip();
  assert.equal(openedBeforePoll.hints.length, 1);
  openedBeforePoll.setYtafContainer(openContainer);
  openedBeforePoll.controller.scheduleSkip();
  assert.equal(openedBeforePoll.hints.length, 0);
  assert.equal(openedBeforePoll.controller.hasUndoPrompt(), false);
});

test('undo prompt is suppressed and OK is never intercepted when YouTube native settings/quality/dialog menu is open or focused', () => {
  // 1. Visible YouTube TV right-hand Settings/Quality sidesheet inside ytlr-animated-overlay > div.
  const qualitySidesheet = {
    getAttribute: () => null,
    getBoundingClientRect: () => ({left: 1280, right: 1920, top: 0, bottom: 1080, width: 640, height: 1080}),
    getClientRects: () => [{width: 640, height: 1080}],
    _computedStyle: {display: 'block', visibility: 'visible', opacity: '1', backgroundColor: 'rgb(15, 15, 15)'}
  };
  const nativeOpen = setup('auto', {undoPromptEnabled: true, sidesheets: [qualitySidesheet]});
  nativeOpen.controller.scheduleSkip();
  assert.equal(nativeOpen.video.currentTime, 20);
  assert.equal(nativeOpen.hints.length, 0);
  assert.equal(nativeOpen.controller.hasUndoPrompt(), false);

  // 2. Sidesheet opens during the 5s undo window (e.g., Magic Remote click on Gear -> Quality):
  //    OK press inside the menu is NOT intercepted, and next poll dismisses the prompt.
  const openedMidWindow = setup('auto', {undoPromptEnabled: true});
  openedMidWindow.controller.scheduleSkip();
  assert.equal(openedMidWindow.hints.length, 1);
  openedMidWindow.setSidesheets([qualitySidesheet]);
  assert.equal(openedMidWindow.controller.confirmUndoPrompt(), false);
  assert.equal(openedMidWindow.video.currentTime, 20);
  assert.equal(openedMidWindow.hints.length, 0);

  // 3. Transparent fullscreen ytlr-animated-overlay > div during normal playback must NOT suppress prompt.
  const transparentFullscreen = {
    getAttribute: () => null,
    getBoundingClientRect: () => ({left: 0, right: 1920, top: 0, bottom: 1080, width: 1920, height: 1080}),
    getClientRects: () => [{width: 1920, height: 1080}],
    _computedStyle: {display: 'block', visibility: 'visible', opacity: '1', backgroundColor: 'rgba(0, 0, 0, 0)'}
  };
  const normalPlayback = setup('auto', {undoPromptEnabled: true, sidesheets: [transparentFullscreen]});
  normalPlayback.controller.scheduleSkip();
  assert.equal(normalPlayback.hints.length, 1);
  assert.equal(normalPlayback.controller.hasUndoPrompt(), true);

  // 4. OK event whose target is inside a native menu item / settings element is rejected without undoing.
  const menuItemTarget = {
    closest(selector) {
      return selector.includes('[role="menuitem"]') || selector.includes('ytlr-settings-container')
        ? this
        : null;
    }
  };
  assert.equal(normalPlayback.controller.confirmUndoPrompt(menuItemTarget), false);
  assert.equal(normalPlayback.video.currentTime, 20);
  assert.equal(normalPlayback.hints.length, 0);
});

test('undo prompt uses bottom-right .ytaf-sponsorblock-prompt-undo modifier above skip notification toast', () => {
  const {controller, hints} = setup('auto', {undoPromptEnabled: true});
  controller.scheduleSkip();
  assert.equal(hints.length, 1);
  assert.equal(hints[0].className, 'ytaf-sponsorblock-prompt ytaf-sponsorblock-prompt-undo');

  const uiCss = readFileSync(new URL('../src/ui.css', import.meta.url), 'utf8');
  const ruleMatch = /\.ytaf-sponsorblock-prompt-undo\s*\{([^}]+)\}/.exec(uiCss);
  assert.ok(ruleMatch, '.ytaf-sponsorblock-prompt-undo rule must exist in ui.css');
  assert.match(ruleMatch[1], /top:\s*auto/);
  assert.match(ruleMatch[1], /right:\s*34px/);
  assert.match(ruleMatch[1], /bottom:\s*108px/);
});

