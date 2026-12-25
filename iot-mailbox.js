/**
 * Monitor the light levels inside an IOT enabled snail mailbox to detect
 * when the mailbox door has been opened and closed.
 * @class IOTMailbox
 */
class IOTMailbox {
  /**
   * Creates an instance of IOTMailbox.
   * @param {number} [signalInterval=500] Timer interval for checking mailbox status.
   * @param {function} signalCallback Function to invoke when the timer interval expires.
   * @memberof IOTMailbox
   */
  constructor(signalInterval = 500, signalCallback) {
    this.signalInterval = signalInterval;
    this.signalCallback = signalCallback;
    this.intervalID = null;
    this.lastLightLevel = 0;
  }

  /**
   * Start monitoring of the mailbox and invoke the caller specified callback
   * function when the interval expires.
   * @memberof IOTMailbox
   */
  startMonitoring = () => {
    // DEFECT 3 FIX: Guard against duplicate calls so a second startMonitoring()
    // call cannot overwrite this.intervalID and leak an orphaned setInterval timer.
    if (this.intervalID !== null) return;
    console.log(`Starting monitoring of mailbox...`);
    this.intervalID = window.setInterval(this.signalStateChange, this.signalInterval);
  }

  /**
   * Stop monitoring the mailbox status
   * @memberof IOTMailbox
   */
  stopMonitoring = () => {
    if (this.intervalID === null) return;
    window.clearInterval(this.intervalID);
    this.intervalID = null;
    console.log(`Mailbox monitoring stopped...`);
  }

  /**
   * Pass the current light level inside the mailbox to the users callback
   * function. The positive light levels indicate the door is open while
   * negative levels indicate it is closed. Depending on the sampling interval
   * the mailbox door could be in any postion from fully closed to fully open.
   * This means the light level varies from interval-to-interval.
   *
   * DEFECT 5 NOTE: A reading of exactly 0 is ambiguous in the original prose.
   * By convention across this app, strictly positive readings (`level > 0`)
   * indicate an OPEN door, and `level <= 0` (including 0) indicates CLOSED.
   * @memberof IOTMailbox
   */
  signalStateChange = () => {
    // DEFECT 2 FIX: Math.random().toFixed(2) returns a string, whereas multiplying
    // by -1 in the closed branch coerces it to a number. Wrap the positive branch
    // with Number() so both branches consistently emit a numeric light level.
    const lightLevel = this.lastLightLevel >= 0
      ? Number(Math.random().toFixed(2)) * -1
      : Number(Math.random().toFixed(2));
    console.log(`Mailbox state changed - lightLevel: ${lightLevel}`);
    // DEFECT 1 FIX: Pass the local `lightLevel` constant instead of `this.lightLevel`
    // (which was never assigned and always evaluated to `undefined`).
    this.signalCallback(lightLevel);
    this.lastLightLevel = lightLevel;
  }
}

/**
 * Subclass of IOTMailbox that adds an optional "hold door open" simulation mode.
 *
 * DEFECT 4 FIX: Because IOTMailbox strictly alternates positive and negative
 * readings on every tick, "door left open" can never occur naturally with the base
 * class alone. SimulatedIOTMailbox preserves IOTMailbox untouched and emits
 * consecutive positive readings (> 0) when holdOpen is enabled.
 * @class SimulatedIOTMailbox
 * @extends {IOTMailbox}
 */
class SimulatedIOTMailbox extends IOTMailbox {
  /**
   * Creates an instance of SimulatedIOTMailbox.
   * @param {number} [signalInterval=500] Timer interval for checking mailbox status.
   * @param {function} signalCallback Function to invoke when the timer interval expires.
   * @param {boolean} [holdOpen=false] When true, emit consecutive positive readings.
   */
  constructor(signalInterval = 500, signalCallback, holdOpen = false) {
    super(signalInterval, signalCallback);
    this.holdOpen = Boolean(holdOpen);
  }

  /**
   * Enable or disable hold-open mode dynamically.
   * @param {boolean} holdOpen
   */
  setHoldOpen = (holdOpen) => {
    this.holdOpen = Boolean(holdOpen);
  }

  /**
   * Emit either a strictly positive reading (when holdOpen is active) or the
   * standard alternating reading from IOTMailbox.
   * @override
   */
  signalStateChange = () => {
    const lightLevel = this.holdOpen
      // Guarantee strictly > 0 (0.05..1.00) so a random 0.00 never looks closed.
      ? Number((0.05 + Math.random() * 0.95).toFixed(2))
      : (this.lastLightLevel >= 0
        ? Number(Math.random().toFixed(2)) * -1
        : Number(Math.random().toFixed(2)));
    console.log(`Mailbox state changed - lightLevel: ${lightLevel}`);
    this.signalCallback(lightLevel);
    this.lastLightLevel = lightLevel;
  }
}
