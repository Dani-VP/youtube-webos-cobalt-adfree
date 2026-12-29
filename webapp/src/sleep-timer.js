// SPDX-License-Identifier: GPL-3.0-only

import { installSleepTimer } from './sleep-timer-controller.mjs';
import { showNotification } from './ui.js';
import { text as languageText } from './languages/index.js';

let sleepTimerController = null;

export function userScriptStartSleepTimer() {
  if (sleepTimerController) {
    return sleepTimerController;
  }

  if (window.__ytafSleepTimer) {
    sleepTimerController = window.__ytafSleepTimer;
    return sleepTimerController;
  }

  sleepTimerController = installSleepTimer({
    doc: document,
    win: window,
    notify: showNotification,
    getText: (key) => languageText('ui', key)
  });

  if (sleepTimerController) {
    window.__ytafSleepTimer = sleepTimerController;
  }

  return sleepTimerController;
}
