'use strict';

/**
 * Application configuration constants.
 * Centralizing limits, thresholds, and strings avoids magic values.
 */
const DEFAULT_INTERVAL_MS = 500;
const MIN_INTERVAL_MS = 100;
const MAX_INTERVAL_MS = 2000;
const MAX_LOG_ENTRIES = 500;

// Left-open warning triggers after N consecutive open readings OR elapsed open ms.
const LEFT_OPEN_STREAK_THRESHOLD = 3;
const LEFT_OPEN_DURATION_MS = 5000;

// Audio tone configuration (Web Audio API).
const BEEP_COOLDOWN_MS = 1000;
const OPEN_BEEP_FREQUENCY_HZ = 880;
const OPEN_BEEP_DURATION_SEC = 0.14;
const WARNING_BEEP_FREQUENCY_HZ = 440;
const WARNING_BEEP_DURATION_SEC = 0.28;
const BEEP_PEAK_GAIN = 0.15;
const BEEP_FADE_SEC = 0.02;

const API_ENDPOINTS = {
  HEALTH: '/api/health',
  EVENTS: '/api/events',
  START: '/api/monitoring/start',
  STOP: '/api/monitoring/stop',
  SIMULATION: '/api/simulation',
  RESET: '/api/reset',
};

const CSS_CLASSES = {
  STATE_IDLE: 'state-idle',
  STATE_CLOSED: 'state-closed',
  STATE_OPEN: 'state-open',
  STATE_ALERT: 'state-alert',
  CONNECTION_ONLINE: 'connection-online',
  CONNECTION_OFFLINE: 'connection-offline',
  LOG_ENTRY: 'log-entry',
  LOG_OPEN: 'log-entry--open',
  LOG_WARNING: 'log-entry--warning',
  LOG_SYSTEM: 'log-entry--system',
};

const STATE_CSS_CLASSES = [
  CSS_CLASSES.STATE_IDLE,
  CSS_CLASSES.STATE_CLOSED,
  CSS_CLASSES.STATE_OPEN,
  CSS_CLASSES.STATE_ALERT,
];

const DOOR_DISPLAY = {
  idle: { icon: '\u23F8\uFE0F', text: 'IDLE', ariaLabel: 'Current mailbox door state: Idle', className: CSS_CLASSES.STATE_IDLE },
  closed: { icon: '\uD83D\uDCEB', text: 'CLOSED', ariaLabel: 'Current mailbox door state: Closed', className: CSS_CLASSES.STATE_CLOSED },
  open: { icon: '\uD83D\uDEAA', text: 'OPEN', ariaLabel: 'Current mailbox door state: Open', className: CSS_CLASSES.STATE_OPEN },
  alert: { icon: '\u26A0\uFE0F', text: 'LEFT OPEN', ariaLabel: 'Current mailbox door state: Left Open Warning', className: CSS_CLASSES.STATE_ALERT },
};

const MESSAGES = {
  IDLE_INITIAL: 'Monitoring idle. Press Start Monitoring to begin.',
  IDLE_STOPPED: 'Monitoring stopped. Mailbox is idle.',
  MONITORING_ACTIVE: 'Monitoring active. Waiting for next mailbox reading.',
  DOOR_OPENED: 'Mailbox door opened - you may have mail!',
  DOOR_CLOSED_AFTER_WARNING: 'Mailbox door closed. Monitoring active.',
  DOOR_LEFT_OPEN_WARNING: 'Warning: the mailbox door has been left open!',
  LOG_RESET: 'Log reset',
  LOG_STOPPED: 'Monitoring stopped',
  AUDIO_UNAVAILABLE: 'Web Audio API is unavailable or blocked; continuing with visual alerts only.',
  BACKEND_CONNECTED: 'Mode: Backend Connected (SSE)',
  BACKEND_OFFLINE: 'Mode: Offline Simulator',
};

/**
 * State machine table for control buttons and the interval input.
 * A single lookup table keeps button state transitions predictable and centralized.
 */
const BUTTON_STATES = {
  initial: { startDisabled: false, stopDisabled: true, resetDisabled: false, intervalDisabled: false },
  monitoring: { startDisabled: true, stopDisabled: false, resetDisabled: false, intervalDisabled: true },
  stopped: { startDisabled: false, stopDisabled: true, resetDisabled: false, intervalDisabled: false },
};

/**
 * Single source of truth for application state.
 */
const appState = {
  backendMode: 'offline', // 'offline' | 'server'
  eventSource: null,
  isMonitoring: false,
  doorOpen: false,
  openStreak: 0,
  openStartedAt: null,
  warningSent: false,
  mailbox: null,
  isMuted: false,
  audioContext: null,
  audioWarningLogged: false,
  lastBeepByType: {
    open: 0,
    warning: 0,
  },
};

// Cached DOM element references (populated on DOMContentLoaded).
const dom = {};

/**
 * Interpret a numeric light level using the documented boundary rule:
 * strictly positive (> 0) means the door is open; 0 or negative (<= 0) means closed.
 * @param {number} level
 * @returns {boolean} True when door is open, false when closed.
 */
function interpretLevel(level) {
  return level > 0;
}

/**
 * Update all control button states (and interval field lock) from the state table.
 * @param {'initial'|'monitoring'|'stopped'} state
 */
function setButtonState(state) {
  const config = BUTTON_STATES[state];
  if (!config) return;

  dom.startBtn.disabled = config.startDisabled;
  dom.stopBtn.disabled = config.stopDisabled;
  dom.resetBtn.disabled = config.resetDisabled;
  dom.intervalInput.disabled = config.intervalDisabled;
}

/**
 * Update the header indicator showing whether the app is synced to the Node backend
 * or running purely in the browser via local IOTMailbox callbacks.
 * @param {'server'|'offline'} mode
 */
function updateConnectionBadge(mode) {
  if (!dom.connectionBadge) return;
  const isServer = mode === 'server';
  dom.connectionBadge.classList.remove(
    CSS_CLASSES.CONNECTION_ONLINE,
    CSS_CLASSES.CONNECTION_OFFLINE
  );
  dom.connectionBadge.classList.add(
    isServer ? CSS_CLASSES.CONNECTION_ONLINE : CSS_CLASSES.CONNECTION_OFFLINE
  );
  dom.connectionBadge.textContent = isServer
    ? MESSAGES.BACKEND_CONNECTED
    : MESSAGES.BACKEND_OFFLINE;
}

/**
 * Update the visual door-state badge (icon + text + accessible label).
 * @param {'idle'|'closed'|'open'|'alert'} displayKey
 */
function updateDoorBadge(displayKey) {
  const display = DOOR_DISPLAY[displayKey] || DOOR_DISPLAY.idle;
  dom.doorBadge.classList.remove(...STATE_CSS_CLASSES);
  dom.doorBadge.classList.add(display.className);
  dom.doorBadge.setAttribute('aria-label', display.ariaLabel);
  dom.doorIcon.textContent = display.icon;
  dom.doorStateText.textContent = display.text;
}

/**
 * Display the latest status in the notification panel.
 * Uses polite `role="status"` for regular updates and assertive `role="alert"`
 * for the left-open warning, always showing only the latest message.
 * @param {string} message
 * @param {{ isAlert?: boolean, displayState?: 'idle'|'closed'|'open'|'alert' }} [options]
 */
function notify(message, options = {}) {
  const { isAlert = false, displayState = 'idle' } = options;

  dom.notificationBox.classList.remove(...STATE_CSS_CLASSES);
  dom.notificationBox.classList.add(
    DOOR_DISPLAY[displayState] ? DOOR_DISPLAY[displayState].className : CSS_CLASSES.STATE_IDLE
  );

  if (isAlert) {
    dom.notificationStatus.hidden = true;
    dom.notificationStatus.textContent = '';
    dom.notificationAlert.hidden = false;
    dom.notificationAlert.textContent = message;
  } else {
    dom.notificationAlert.hidden = true;
    dom.notificationAlert.textContent = '';
    dom.notificationStatus.hidden = false;
    dom.notificationStatus.textContent = message;
  }

  updateDoorBadge(displayState);
}

/**
 * Format and append a log line to the Activity Log DOM list, enforcing the
 * 500-entry cap and keeping the scroll pinned to the bottom.
 * @param {string} message
 * @param {'system'|'open'|'warning'} [category='system']
 * @param {string} [timestampOverride]
 */
function appendLogEntry(message, category = 'system', timestampOverride) {
  const timestamp = timestampOverride || new Date().toLocaleTimeString([], {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

  const item = document.createElement('li');
  item.classList.add(CSS_CLASSES.LOG_ENTRY);

  if (category === 'open') {
    item.classList.add(CSS_CLASSES.LOG_OPEN);
  } else if (category === 'warning') {
    item.classList.add(CSS_CLASSES.LOG_WARNING);
  } else {
    item.classList.add(CSS_CLASSES.LOG_SYSTEM);
  }

  item.textContent = `[${timestamp}] ${message}`;
  dom.logList.appendChild(item);

  while (dom.logList.childElementCount > MAX_LOG_ENTRIES) {
    dom.logList.removeChild(dom.logList.firstElementChild);
  }

  dom.logCount.textContent = `${dom.logList.childElementCount} / ${MAX_LOG_ENTRIES} entries`;
  dom.logList.scrollTop = dom.logList.scrollHeight;
}

/**
 * Append a timestamped entry to the activity log.
 * @param {string} message
 * @param {'system'|'open'|'warning'} [category='system']
 */
function logMessage(message, category = 'system') {
  appendLogEntry(message, category);
}

/**
 * Validate the interval field (must be an integer between 100 and 2000 ms).
 * @param {string} rawValue
 * @returns {{ valid: boolean, value: number|null, error: string }}
 */
function validateInterval(rawValue) {
  const trimmed = String(rawValue).trim();
  if (trimmed === '') {
    return {
      valid: false,
      value: null,
      error: `Enter an interval between ${MIN_INTERVAL_MS} and ${MAX_INTERVAL_MS} ms.`,
    };
  }

  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed)) {
    return {
      valid: false,
      value: null,
      error: 'Interval must be a whole number (integer) in milliseconds.',
    };
  }

  if (parsed < MIN_INTERVAL_MS || parsed > MAX_INTERVAL_MS) {
    return {
      valid: false,
      value: null,
      error: `Interval must be between ${MIN_INTERVAL_MS} and ${MAX_INTERVAL_MS} ms.`,
    };
  }

  return { valid: true, value: parsed, error: '' };
}

/**
 * Render or clear the inline interval validation error.
 * @param {string} errorMessage
 */
function setIntervalError(errorMessage) {
  if (errorMessage) {
    dom.intervalInput.setAttribute('aria-invalid', 'true');
    dom.intervalError.hidden = false;
    dom.intervalError.textContent = errorMessage;
  } else {
    dom.intervalInput.removeAttribute('aria-invalid');
    dom.intervalError.hidden = true;
    dom.intervalError.textContent = '';
  }
}

/**
 * Log an audio availability problem once without interrupting monitoring.
 */
function logAudioUnavailableOnce() {
  if (appState.audioWarningLogged) return;
  appState.audioWarningLogged = true;
  logMessage(MESSAGES.AUDIO_UNAVAILABLE, 'warning');
}

/**
 * Initialize or resume the Web Audio API context inside a user gesture handler
 * so browsers allow subsequent callback-triggered tones.
 */
function unlockAudioContext() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) {
    logAudioUnavailableOnce();
    return;
  }

  try {
    if (!appState.audioContext) {
      appState.audioContext = new AudioCtx();
    }
    if (appState.audioContext.state === 'suspended') {
      appState.audioContext.resume().catch(() => {
        logAudioUnavailableOnce();
      });
    }
  } catch {
    logAudioUnavailableOnce();
  }
}

/**
 * Play a short synthesized tone with a fade-in/fade-out envelope to prevent clicks.
 * Respects mute state and a per-type cooldown so tones never overlap or spam.
 * @param {'open'|'warning'} type
 */
function playBeep(type) {
  if (appState.isMuted) return;

  const nowMs = Date.now();
  const lastPlayed = appState.lastBeepByType[type] || 0;
  if (nowMs - lastPlayed < BEEP_COOLDOWN_MS) return;

  const ctx = appState.audioContext;
  if (!ctx || ctx.state !== 'running') {
    logAudioUnavailableOnce();
    return;
  }

  try {
    const isWarning = type === 'warning';
    const frequency = isWarning ? WARNING_BEEP_FREQUENCY_HZ : OPEN_BEEP_FREQUENCY_HZ;
    const duration = isWarning ? WARNING_BEEP_DURATION_SEC : OPEN_BEEP_DURATION_SEC;

    const oscillator = ctx.createOscillator();
    const gainNode = ctx.createGain();
    const startTime = ctx.currentTime;
    const endTime = startTime + duration;

    oscillator.type = isWarning ? 'triangle' : 'sine';
    oscillator.frequency.setValueAtTime(frequency, startTime);

    // Quick gain fade-in and fade-out prevents audible speaker clicks.
    gainNode.gain.setValueAtTime(0.0001, startTime);
    gainNode.gain.linearRampToValueAtTime(BEEP_PEAK_GAIN, startTime + BEEP_FADE_SEC);
    gainNode.gain.linearRampToValueAtTime(0.0001, endTime);

    oscillator.connect(gainNode);
    gainNode.connect(ctx.destination);

    oscillator.start(startTime);
    oscillator.stop(endTime);
    appState.lastBeepByType[type] = nowMs;
  } catch {
    logAudioUnavailableOnce();
  }
}

/**
 * Standalone callback passed to IOTMailbox in offline simulator mode.
 *
 * Why standalone? When IOTMailbox runs `this.signalCallback(lightLevel)`, it invokes
 * the function as a property on the mailbox instance (`this` inside a method would
 * point to the mailbox, or `undefined` in strict mode if detached). Keeping
 * handleSignal as a standalone function that reads `appState` directly ensures it
 * never loses its context regardless of how the mailbox invokes it.
 *
 * @param {number|string|undefined} lightLevel
 */
function handleSignal(lightLevel) {
  if (!appState.isMonitoring) return;

  // Defense-in-depth coercion (Defect 2): coerce string values such as "0.42"
  // into numbers, while rejecting empty strings, null, undefined, and NaN.
  if (lightLevel === undefined || lightLevel === null || lightLevel === '') {
    logMessage(`Ignored invalid light level reading: ${String(lightLevel)}`, 'warning');
    return;
  }

  const numericLevel = Number(lightLevel);
  if (!Number.isFinite(numericLevel)) {
    logMessage(`Ignored non-numeric light level reading: ${String(lightLevel)}`, 'warning');
    return;
  }

  // Normalize IEEE-754 negative zero (-0) to 0 so logs show "0.00" instead of "-0.00".
  const cleanLevel = numericLevel === 0 ? 0 : numericLevel;
  const isOpen = interpretLevel(cleanLevel);
  const wasOpen = appState.doorOpen;
  const stateLabel = isOpen ? 'OPEN' : 'CLOSED';

  logMessage(
    `Light level: ${cleanLevel.toFixed(2)} \u2192 door ${stateLabel}`,
    isOpen ? 'open' : 'system'
  );

  if (isOpen) {
    if (!wasOpen) {
      appState.doorOpen = true;
      appState.openStreak = 1;
      appState.openStartedAt = Date.now();
      appState.warningSent = false;

      notify(MESSAGES.DOOR_OPENED, { isAlert: false, displayState: 'open' });
      playBeep('open');
    } else {
      appState.openStreak += 1;
      const openDurationMs = appState.openStartedAt ? Date.now() - appState.openStartedAt : 0;
      const exceededStreak = appState.openStreak >= LEFT_OPEN_STREAK_THRESHOLD;
      const exceededDuration = openDurationMs >= LEFT_OPEN_DURATION_MS;

      if (!appState.warningSent && (exceededStreak || exceededDuration)) {
        appState.warningSent = true;
        notify(MESSAGES.DOOR_LEFT_OPEN_WARNING, { isAlert: true, displayState: 'alert' });
        logMessage(MESSAGES.DOOR_LEFT_OPEN_WARNING, 'warning');
        playBeep('warning');
      }
    }
  } else {
    const hadWarning = appState.warningSent;
    appState.doorOpen = false;
    appState.openStreak = 0;
    appState.openStartedAt = null;
    appState.warningSent = false;

    if (hadWarning) {
      notify(MESSAGES.DOOR_CLOSED_AFTER_WARNING, { isAlert: false, displayState: 'closed' });
    } else {
      updateDoorBadge('closed');
    }
  }
}

/**
 * Synchronize client UI state from a server snapshot payload.
 * @param {object} snapshot
 * @param {{ replaceLogs?: boolean }} [options]
 */
function applyServerSnapshot(snapshot, options = {}) {
  if (!snapshot) return;

  appState.isMonitoring = Boolean(snapshot.isMonitoring);
  appState.doorOpen = Boolean(snapshot.doorOpen);
  appState.openStreak = Number(snapshot.openStreak) || 0;
  appState.warningSent = Boolean(snapshot.warningSent);

  if (!appState.isMonitoring && snapshot.intervalMs !== undefined) {
    dom.intervalInput.value = String(snapshot.intervalMs);
  }
  dom.simulateOpenCheckbox.checked = Boolean(snapshot.simulateLeftOpen);

  if (appState.isMonitoring) {
    setButtonState('monitoring');
  } else if (Array.isArray(snapshot.logs) && snapshot.logs.length > 0) {
    setButtonState('stopped');
  } else {
    setButtonState('initial');
  }

  if (snapshot.notification) {
    notify(snapshot.notification.message, {
      isAlert: Boolean(snapshot.notification.isAlert),
      displayState: snapshot.notification.displayState || 'idle',
    });
  }

  if (options.replaceLogs && Array.isArray(snapshot.logs)) {
    dom.logList.textContent = '';
    dom.logCount.textContent = `0 / ${MAX_LOG_ENTRIES} entries`;
    for (const entry of snapshot.logs) {
      appendLogEntry(entry.message, entry.category, entry.timestamp);
    }
  }
}

/**
 * Handle an SSE `reading` event emitted by the Node backend.
 * @param {object} payload
 */
function handleServerReading(payload) {
  if (!payload) return;

  if (payload.logEntry) {
    appendLogEntry(payload.logEntry.message, payload.logEntry.category, payload.logEntry.timestamp);
  }
  if (payload.warningLog) {
    appendLogEntry(
      payload.warningLog.message,
      payload.warningLog.category,
      payload.warningLog.timestamp
    );
  }

  applyServerSnapshot(payload.snapshot);

  if (payload.transition === 'opened') {
    playBeep('open');
  } else if (payload.leftOpenWarning) {
    playBeep('warning');
  }
}

/**
 * Handle an SSE `system` event (start, stop, simulation toggle, reset).
 * @param {object} payload
 */
function handleServerSystemEvent(payload) {
  if (!payload) return;

  if (payload.action === 'reset') {
    applyServerSnapshot(payload.snapshot, { replaceLogs: true });
    setButtonState('initial');
    return;
  }

  if (payload.logEntry) {
    appendLogEntry(payload.logEntry.message, payload.logEntry.category, payload.logEntry.timestamp);
  }
  applyServerSnapshot(payload.snapshot);
}

/**
 * Send a JSON POST request to the backend API.
 * @param {string} url
 * @param {object} [body]
 */
async function postJson(url, body = {}) {
  const response = await window.fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Request failed (${response.status})`);
  }
  return data;
}

/**
 * Switch cleanly to offline local simulation if the backend is unavailable.
 * @param {string} [reason]
 */
function fallbackToOfflineMode(reason) {
  if (appState.eventSource) {
    appState.eventSource.close();
    appState.eventSource = null;
  }
  if (appState.backendMode !== 'offline') {
    appState.backendMode = 'offline';
    appState.isMonitoring = false;
    setButtonState('stopped');
    updateConnectionBadge('offline');
    if (reason) {
      logMessage(reason, 'warning');
    }
  }
}

/**
 * Probe the backend health endpoint and connect the SSE stream when served via HTTP.
 */
async function connectBackendIfAvailable() {
  const protocol = window.location && window.location.protocol;
  if (protocol === 'file:' || typeof window.fetch !== 'function' || typeof window.EventSource !== 'function') {
    updateConnectionBadge('offline');
    return;
  }

  try {
    const healthRes = await window.fetch(API_ENDPOINTS.HEALTH, { cache: 'no-store' });
    if (!healthRes.ok) {
      updateConnectionBadge('offline');
      return;
    }

    const eventSource = new window.EventSource(API_ENDPOINTS.EVENTS);
    appState.eventSource = eventSource;
    appState.backendMode = 'server';
    updateConnectionBadge('server');

    eventSource.addEventListener('snapshot', (event) => {
      const data = JSON.parse(event.data);
      applyServerSnapshot(data.snapshot, { replaceLogs: true });
    });

    eventSource.addEventListener('reading', (event) => {
      handleServerReading(JSON.parse(event.data));
    });

    eventSource.addEventListener('system', (event) => {
      handleServerSystemEvent(JSON.parse(event.data));
    });

    eventSource.addEventListener('log', (event) => {
      const data = JSON.parse(event.data);
      if (data.logEntry) {
        appendLogEntry(data.logEntry.message, data.logEntry.category, data.logEntry.timestamp);
      }
      applyServerSnapshot(data.snapshot);
    });

    eventSource.onerror = () => {
      if (eventSource.readyState === window.EventSource.CLOSED) {
        fallbackToOfflineMode('Backend SSE stream closed; switched to offline simulator mode.');
      }
    };
  } catch {
    updateConnectionBadge('offline');
  }
}

/**
 * Create or reuse the appropriate mailbox instance for offline mode.
 * @param {number} intervalMs
 * @param {boolean} simulateLeftOpen
 * @returns {IOTMailbox}
 */
function getOrCreateMailbox(intervalMs, simulateLeftOpen) {
  if (simulateLeftOpen) {
    if (appState.mailbox instanceof SimulatedIOTMailbox) {
      appState.mailbox.signalInterval = intervalMs;
      appState.mailbox.setHoldOpen(true);
      return appState.mailbox;
    }
    return new SimulatedIOTMailbox(intervalMs, handleSignal, true);
  }

  if (appState.mailbox && !(appState.mailbox instanceof SimulatedIOTMailbox)) {
    appState.mailbox.signalInterval = intervalMs;
    return appState.mailbox;
  }

  return new IOTMailbox(intervalMs, handleSignal);
}

/**
 * Handle Start Monitoring click.
 */
async function handleStartClick() {
  if (appState.isMonitoring) return;

  const validation = validateInterval(dom.intervalInput.value);
  if (!validation.valid) {
    setIntervalError(validation.error);
    dom.intervalInput.focus();
    return;
  }

  setIntervalError('');
  unlockAudioContext();
  const simulateLeftOpen = dom.simulateOpenCheckbox.checked;

  if (appState.backendMode === 'server') {
    try {
      await postJson(API_ENDPOINTS.START, {
        intervalMs: validation.value,
        simulateLeftOpen,
      });
      return;
    } catch (error) {
      fallbackToOfflineMode(`Backend unreachable (${error.message}); starting locally.`);
    }
  }

  appState.mailbox = getOrCreateMailbox(validation.value, simulateLeftOpen);
  appState.isMonitoring = true;
  appState.doorOpen = false;
  appState.openStreak = 0;
  appState.openStartedAt = null;
  appState.warningSent = false;

  setButtonState('monitoring');
  notify(MESSAGES.MONITORING_ACTIVE, { isAlert: false, displayState: 'closed' });
  logMessage(`Monitoring started (interval: ${validation.value} ms)`);
  appState.mailbox.startMonitoring();
}

/**
 * Handle Stop Monitoring click. No-op when not currently monitoring.
 */
async function handleStopClick() {
  if (!appState.isMonitoring) return;

  if (appState.backendMode === 'server') {
    try {
      await postJson(API_ENDPOINTS.STOP);
      return;
    } catch (error) {
      fallbackToOfflineMode(`Backend unreachable (${error.message}); stopped locally.`);
    }
  }

  if (appState.mailbox) {
    appState.mailbox.stopMonitoring();
  }

  appState.isMonitoring = false;
  appState.doorOpen = false;
  appState.openStreak = 0;
  appState.openStartedAt = null;
  appState.warningSent = false;

  setButtonState('stopped');
  logMessage(MESSAGES.LOG_STOPPED);
  notify(MESSAGES.IDLE_STOPPED, { isAlert: false, displayState: 'idle' });
}

/**
 * Reset the entire application back to its initial state.
 */
async function resetApp() {
  if (appState.backendMode === 'server') {
    try {
      appState.isMuted = false;
      appState.audioWarningLogged = false;
      appState.lastBeepByType = { open: 0, warning: 0 };
      dom.muteCheckbox.checked = false;
      setIntervalError('');
      await postJson(API_ENDPOINTS.RESET);
      return;
    } catch (error) {
      fallbackToOfflineMode(`Backend unreachable (${error.message}); resetting locally.`);
    }
  }

  if (appState.mailbox) {
    appState.mailbox.stopMonitoring();
  }

  appState.isMonitoring = false;
  appState.doorOpen = false;
  appState.openStreak = 0;
  appState.openStartedAt = null;
  appState.warningSent = false;
  appState.mailbox = null;
  appState.isMuted = false;
  appState.audioWarningLogged = false;
  appState.lastBeepByType = { open: 0, warning: 0 };

  dom.intervalInput.value = String(DEFAULT_INTERVAL_MS);
  setIntervalError('');
  dom.simulateOpenCheckbox.checked = false;
  dom.muteCheckbox.checked = false;

  dom.logList.textContent = '';
  dom.logCount.textContent = `0 / ${MAX_LOG_ENTRIES} entries`;

  setButtonState('initial');
  notify(MESSAGES.IDLE_INITIAL, { isAlert: false, displayState: 'idle' });
  logMessage(MESSAGES.LOG_RESET);
}

/**
 * Switch simulation mode seamlessly even if toggled while monitoring is active.
 */
async function handleSimulationToggle() {
  const simulateLeftOpen = dom.simulateOpenCheckbox.checked;

  if (appState.backendMode === 'server') {
    try {
      await postJson(API_ENDPOINTS.SIMULATION, { simulateLeftOpen });
      return;
    } catch (error) {
      fallbackToOfflineMode(`Backend unreachable (${error.message}); using local simulation.`);
    }
  }

  if (!appState.isMonitoring) return;

  const currentInterval = appState.mailbox ? appState.mailbox.signalInterval : DEFAULT_INTERVAL_MS;
  if (appState.mailbox) {
    appState.mailbox.stopMonitoring();
  }
  appState.mailbox = getOrCreateMailbox(currentInterval, simulateLeftOpen);
  appState.mailbox.startMonitoring();
  logMessage(
    simulateLeftOpen
      ? 'Simulation mode enabled: holding mailbox door open'
      : 'Simulation mode disabled: resuming alternating door readings'
  );
}

/**
 * Update mute state immediately when the user toggles audio alerts.
 */
function handleMuteToggle() {
  appState.isMuted = dom.muteCheckbox.checked;
}

/**
 * Cache DOM references and register all event listeners without inline handlers.
 */
function initApp() {
  dom.connectionBadge = document.getElementById('connection-badge');
  dom.startBtn = document.getElementById('start-btn');
  dom.stopBtn = document.getElementById('stop-btn');
  dom.resetBtn = document.getElementById('reset-btn');
  dom.intervalInput = document.getElementById('interval-input');
  dom.intervalError = document.getElementById('interval-error');
  dom.simulateOpenCheckbox = document.getElementById('simulate-open-checkbox');
  dom.muteCheckbox = document.getElementById('mute-checkbox');
  dom.doorBadge = document.getElementById('door-badge');
  dom.doorIcon = document.getElementById('door-icon');
  dom.doorStateText = document.getElementById('door-state-text');
  dom.notificationBox = document.getElementById('notification-box');
  dom.notificationStatus = document.getElementById('notification-status');
  dom.notificationAlert = document.getElementById('notification-alert');
  dom.logList = document.getElementById('log-list');
  dom.logCount = document.getElementById('log-count');

  dom.startBtn.addEventListener('click', handleStartClick);
  dom.stopBtn.addEventListener('click', handleStopClick);
  dom.resetBtn.addEventListener('click', resetApp);
  dom.simulateOpenCheckbox.addEventListener('change', handleSimulationToggle);
  dom.muteCheckbox.addEventListener('change', handleMuteToggle);
  dom.intervalInput.addEventListener('input', () => {
    if (dom.intervalInput.getAttribute('aria-invalid') === 'true') {
      const check = validateInterval(dom.intervalInput.value);
      if (check.valid) setIntervalError('');
    }
  });

  setButtonState('initial');
  notify(MESSAGES.IDLE_INITIAL, { isAlert: false, displayState: 'idle' });
  connectBackendIfAvailable();
}

document.addEventListener('DOMContentLoaded', initApp);
