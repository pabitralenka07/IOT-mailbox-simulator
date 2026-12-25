'use strict';

const { EventEmitter } = require('node:events');

const DEFAULT_INTERVAL_MS = 500;
const MIN_INTERVAL_MS = 100;
const MAX_INTERVAL_MS = 2000;
const MAX_LOG_ENTRIES = 500;
const LEFT_OPEN_STREAK_THRESHOLD = 3;
const LEFT_OPEN_DURATION_MS = 5000;

const MESSAGES = {
  IDLE_INITIAL: 'Monitoring idle. Press Start Monitoring to begin.',
  IDLE_STOPPED: 'Monitoring stopped. Mailbox is idle.',
  MONITORING_ACTIVE: 'Monitoring active. Waiting for next mailbox reading.',
  DOOR_OPENED: 'Mailbox door opened - you may have mail!',
  DOOR_CLOSED_AFTER_WARNING: 'Mailbox door closed. Monitoring active.',
  DOOR_LEFT_OPEN_WARNING: 'Warning: the mailbox door has been left open!',
  LOG_RESET: 'Log reset',
  LOG_STOPPED: 'Monitoring stopped',
};

/**
 * Shared boundary rule: strictly positive (> 0) is OPEN; 0 or negative is CLOSED.
 * @param {number} level
 * @returns {boolean}
 */
function interpretLevel(level) {
  return level > 0;
}

/**
 * Validate an interval in milliseconds (integer within 100..2000).
 * @param {unknown} rawValue
 * @returns {{ valid: boolean, value: number|null, error: string }}
 */
function validateInterval(rawValue) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
    return {
      valid: false,
      value: null,
      error: `Interval must be an integer between ${MIN_INTERVAL_MS} and ${MAX_INTERVAL_MS} ms.`,
    };
  }

  const parsed = Number(String(rawValue).trim());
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

function formatTimestamp(date = new Date()) {
  return date.toLocaleTimeString([], {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function createInitialPersistedState() {
  return {
    intervalMs: DEFAULT_INTERVAL_MS,
    simulateLeftOpen: false,
    logs: [],
    stats: {
      totalReadings: 0,
      deliveriesCount: 0,
      warningsCount: 0,
      lastReadingAt: null,
      lastLightLevel: null,
    },
  };
}

/**
 * Server-side IoT Mailbox monitoring & telemetry service.
 * Emits real-time domain events ('event') for SSE subscribers and persists
 * logs/stats through the injected storage adapter.
 */
class MailboxService extends EventEmitter {
  /**
   * @param {{ store?: { load: Function, save: Function, flush: Function } }} [options]
   */
  constructor(options = {}) {
    super();
    this.store = options.store || null;
    this.timerId = null;

    this.state = {
      isMonitoring: false,
      intervalMs: DEFAULT_INTERVAL_MS,
      simulateLeftOpen: false,
      doorOpen: false,
      openStreak: 0,
      openStartedAt: null,
      warningSent: false,
      lastGeneratedLevel: 0,
      notification: {
        message: MESSAGES.IDLE_INITIAL,
        isAlert: false,
        displayState: 'idle',
      },
      logs: [],
      stats: {
        totalReadings: 0,
        deliveriesCount: 0,
        warningsCount: 0,
        lastReadingAt: null,
        lastLightLevel: null,
      },
    };
  }

  /**
   * Load persisted history & settings on startup.
   * Monitoring always starts paused after a server restart so stale timers do
   * not emit readings unexpectedly before a client connects.
   */
  async init() {
    if (!this.store) return;

    const saved = await this.store.load(createInitialPersistedState());
    const intervalCheck = validateInterval(saved.intervalMs);

    this.state.intervalMs = intervalCheck.valid ? intervalCheck.value : DEFAULT_INTERVAL_MS;
    this.state.simulateLeftOpen = Boolean(saved.simulateLeftOpen);
    this.state.logs = Array.isArray(saved.logs) ? saved.logs.slice(-MAX_LOG_ENTRIES) : [];
    if (saved.stats && typeof saved.stats === 'object') {
      this.state.stats = {
        totalReadings: Number(saved.stats.totalReadings) || 0,
        deliveriesCount: Number(saved.stats.deliveriesCount) || 0,
        warningsCount: Number(saved.stats.warningsCount) || 0,
        lastReadingAt: saved.stats.lastReadingAt || null,
        lastLightLevel:
          typeof saved.stats.lastLightLevel === 'number' ? saved.stats.lastLightLevel : null,
      };
    }
  }

  getSnapshot() {
    return {
      isMonitoring: this.state.isMonitoring,
      intervalMs: this.state.intervalMs,
      simulateLeftOpen: this.state.simulateLeftOpen,
      doorOpen: this.state.doorOpen,
      openStreak: this.state.openStreak,
      warningSent: this.state.warningSent,
      notification: { ...this.state.notification },
      stats: { ...this.state.stats },
      logs: this.state.logs.slice(),
    };
  }

  persist() {
    if (!this.store) return;
    this.store.save({
      intervalMs: this.state.intervalMs,
      simulateLeftOpen: this.state.simulateLeftOpen,
      logs: this.state.logs,
      stats: this.state.stats,
    });
  }

  appendLog(message, category = 'system') {
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: formatTimestamp(),
      isoTime: new Date().toISOString(),
      message,
      category,
    };
    this.state.logs.push(entry);
    if (this.state.logs.length > MAX_LOG_ENTRIES) {
      this.state.logs.splice(0, this.state.logs.length - MAX_LOG_ENTRIES);
    }
    return entry;
  }

  setNotification(message, isAlert, displayState) {
    this.state.notification = { message, isAlert, displayState };
    return this.state.notification;
  }

  emitDomainEvent(type, payload) {
    this.emit('event', { type, payload });
  }

  /**
   * Generate the next simulated sensor reading (mirrors IOTMailbox / SimulatedIOTMailbox).
   */
  generateReading() {
    const level = this.state.simulateLeftOpen
      ? Number((0.05 + Math.random() * 0.95).toFixed(2))
      : (this.state.lastGeneratedLevel >= 0
        ? Number(Math.random().toFixed(2)) * -1
        : Number(Math.random().toFixed(2)));

    this.state.lastGeneratedLevel = level;
    return this.ingestReading(level, 'simulator');
  }

  /**
   * Process a single light-level reading from either the built-in simulator or
   * an external IoT device / webhook (`POST /api/readings`).
   *
   * @param {unknown} rawLightLevel
   * @param {string} [source='external']
   * @returns {{ accepted: boolean, error?: string, reading?: object }}
   */
  ingestReading(rawLightLevel, source = 'external') {
    if (rawLightLevel === undefined || rawLightLevel === null || rawLightLevel === '') {
      const logEntry = this.appendLog(
        `Ignored invalid light level reading (${source}): ${String(rawLightLevel)}`,
        'warning'
      );
      this.persist();
      this.emitDomainEvent('log', { logEntry, snapshot: this.getSnapshot() });
      return { accepted: false, error: 'Light level is required and must be a finite number.' };
    }

    const numericLevel = Number(rawLightLevel);
    if (!Number.isFinite(numericLevel)) {
      const logEntry = this.appendLog(
        `Ignored non-numeric light level reading (${source}): ${String(rawLightLevel)}`,
        'warning'
      );
      this.persist();
      this.emitDomainEvent('log', { logEntry, snapshot: this.getSnapshot() });
      return { accepted: false, error: 'Light level must be a finite number.' };
    }

    const cleanLevel = numericLevel === 0 ? 0 : Number(numericLevel.toFixed(2));
    const isOpen = interpretLevel(cleanLevel);
    const wasOpen = this.state.doorOpen;
    const stateLabel = isOpen ? 'OPEN' : 'CLOSED';
    const sourceSuffix = source === 'simulator' ? '' : ` [${source}]`;

    this.state.stats.totalReadings += 1;
    this.state.stats.lastReadingAt = new Date().toISOString();
    this.state.stats.lastLightLevel = cleanLevel;

    const readingLog = this.appendLog(
      `Light level: ${cleanLevel.toFixed(2)} \u2192 door ${stateLabel}${sourceSuffix}`,
      isOpen ? 'open' : 'system'
    );

    let transition = 'none';
    let leftOpenWarning = false;
    let warningLog = null;

    if (isOpen) {
      if (!wasOpen) {
        transition = 'opened';
        this.state.doorOpen = true;
        this.state.openStreak = 1;
        this.state.openStartedAt = Date.now();
        this.state.warningSent = false;
        this.state.stats.deliveriesCount += 1;
        this.setNotification(MESSAGES.DOOR_OPENED, false, 'open');
      } else {
        this.state.openStreak += 1;
        const elapsedMs = this.state.openStartedAt ? Date.now() - this.state.openStartedAt : 0;
        const exceeded =
          this.state.openStreak >= LEFT_OPEN_STREAK_THRESHOLD ||
          elapsedMs >= LEFT_OPEN_DURATION_MS;

        if (!this.state.warningSent && exceeded) {
          leftOpenWarning = true;
          this.state.warningSent = true;
          this.state.stats.warningsCount += 1;
          this.setNotification(MESSAGES.DOOR_LEFT_OPEN_WARNING, true, 'alert');
          warningLog = this.appendLog(MESSAGES.DOOR_LEFT_OPEN_WARNING, 'warning');
        }
      }
    } else {
      const hadWarning = this.state.warningSent;
      if (wasOpen) transition = 'closed';
      this.state.doorOpen = false;
      this.state.openStreak = 0;
      this.state.openStartedAt = null;
      this.state.warningSent = false;

      if (hadWarning) {
        this.setNotification(MESSAGES.DOOR_CLOSED_AFTER_WARNING, false, 'closed');
      } else if (this.state.notification.displayState !== 'open') {
        this.setNotification(this.state.notification.message, false, 'closed');
      }
    }

    this.persist();

    const reading = {
      lightLevel: cleanLevel,
      isOpen,
      source,
      transition,
      leftOpenWarning,
      logEntry: readingLog,
      warningLog,
      snapshot: this.getSnapshot(),
    };

    this.emitDomainEvent('reading', reading);
    return { accepted: true, reading };
  }

  /**
   * Start server-side monitoring loop. Guards against duplicate timers.
   * @param {{ intervalMs?: number, simulateLeftOpen?: boolean }} [options]
   */
  startMonitoring(options = {}) {
    if (this.state.isMonitoring) {
      return { ok: true, alreadyRunning: true, snapshot: this.getSnapshot() };
    }

    const requestedInterval =
      options.intervalMs !== undefined ? options.intervalMs : this.state.intervalMs;
    const validation = validateInterval(requestedInterval);
    if (!validation.valid) {
      return { ok: false, error: validation.error };
    }

    if (options.simulateLeftOpen !== undefined) {
      this.state.simulateLeftOpen = Boolean(options.simulateLeftOpen);
    }

    this.state.intervalMs = validation.value;
    this.state.isMonitoring = true;
    this.state.doorOpen = false;
    this.state.openStreak = 0;
    this.state.openStartedAt = null;
    this.state.warningSent = false;

    this.setNotification(MESSAGES.MONITORING_ACTIVE, false, 'closed');
    const logEntry = this.appendLog(`Monitoring started (interval: ${validation.value} ms)`);
    this.persist();

    this.timerId = setInterval(() => {
      this.generateReading();
    }, validation.value);

    const snapshot = this.getSnapshot();
    this.emitDomainEvent('system', {
      action: 'started',
      logEntry,
      snapshot,
    });

    return { ok: true, alreadyRunning: false, snapshot };
  }

  /**
   * Stop server-side monitoring loop. No-op if already idle.
   */
  stopMonitoring() {
    if (!this.state.isMonitoring) {
      return { ok: true, alreadyStopped: true, snapshot: this.getSnapshot() };
    }

    if (this.timerId !== null) {
      clearInterval(this.timerId);
      this.timerId = null;
    }

    this.state.isMonitoring = false;
    this.state.doorOpen = false;
    this.state.openStreak = 0;
    this.state.openStartedAt = null;
    this.state.warningSent = false;

    const logEntry = this.appendLog(MESSAGES.LOG_STOPPED);
    this.setNotification(MESSAGES.IDLE_STOPPED, false, 'idle');
    this.persist();

    const snapshot = this.getSnapshot();
    this.emitDomainEvent('system', {
      action: 'stopped',
      logEntry,
      snapshot,
    });

    return { ok: true, alreadyStopped: false, snapshot };
  }

  /**
   * Toggle "simulate door left open" mode while idle or actively monitoring.
   * @param {boolean} enabled
   */
  setSimulationMode(enabled) {
    this.state.simulateLeftOpen = Boolean(enabled);
    let logEntry = null;

    if (this.state.isMonitoring) {
      logEntry = this.appendLog(
        this.state.simulateLeftOpen
          ? 'Simulation mode enabled: holding mailbox door open'
          : 'Simulation mode disabled: resuming alternating door readings'
      );
    }

    this.persist();
    const snapshot = this.getSnapshot();
    this.emitDomainEvent('system', {
      action: 'simulation-updated',
      logEntry,
      snapshot,
    });

    return { ok: true, snapshot };
  }

  /**
   * Stop monitoring, clear history & stats, and restore default configuration.
   */
  reset() {
    if (this.timerId !== null) {
      clearInterval(this.timerId);
      this.timerId = null;
    }

    this.state.isMonitoring = false;
    this.state.intervalMs = DEFAULT_INTERVAL_MS;
    this.state.simulateLeftOpen = false;
    this.state.doorOpen = false;
    this.state.openStreak = 0;
    this.state.openStartedAt = null;
    this.state.warningSent = false;
    this.state.lastGeneratedLevel = 0;
    this.state.logs = [];
    this.state.stats = {
      totalReadings: 0,
      deliveriesCount: 0,
      warningsCount: 0,
      lastReadingAt: null,
      lastLightLevel: null,
    };

    this.setNotification(MESSAGES.IDLE_INITIAL, false, 'idle');
    const logEntry = this.appendLog(MESSAGES.LOG_RESET);
    this.persist();

    const snapshot = this.getSnapshot();
    this.emitDomainEvent('system', {
      action: 'reset',
      logEntry,
      snapshot,
    });

    return { ok: true, snapshot };
  }

  /**
   * Cleanly release timers and wait for pending storage writes during shutdown.
   */
  async shutdown() {
    if (this.timerId !== null) {
      clearInterval(this.timerId);
      this.timerId = null;
    }
    this.state.isMonitoring = false;
    if (this.store) {
      await this.store.flush();
    }
  }
}

module.exports = {
  MailboxService,
  interpretLevel,
  validateInterval,
  DEFAULT_INTERVAL_MS,
  MIN_INTERVAL_MS,
  MAX_INTERVAL_MS,
  MAX_LOG_ENTRIES,
  LEFT_OPEN_STREAK_THRESHOLD,
  LEFT_OPEN_DURATION_MS,
};
