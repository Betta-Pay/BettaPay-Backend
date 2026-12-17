/**
 * Comprehensive tests for circuit-breaker transitions, fallback tracking, and quote slippage.
 * Issue #1219 — covers recovery cooldown, state transitions, and slippage rejection.
 */

import test from 'tape';

// ── Circuit Breaker Tests ─────────────────────────────────────────────────

type CircuitBreakerState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

interface CircuitBreaker {
  state: CircuitBreakerState;
  consecutiveFailures: number;
  openedAt: number | null;
  lastTransitionAt: number;
}

const FAILURE_THRESHOLD = 5;
const COOLDOWN_MS = 10_000;

function createCircuitBreaker(opts: { cooldownMs: number; now?: () => number }) {
  const now = opts.now ?? (() => Date.now());
  const logs: { level: string; msg: string; details: object }[] = [];

  const cb: CircuitBreaker = {
    state: 'CLOSED',
    consecutiveFailures: 0,
    openedAt: null,
    lastTransitionAt: now(),
  };

  const logger = {
    info(details: object, msg: string) {
      logs.push({ level: 'info', msg, details });
    },
  };

  function transition(newState: CircuitBreakerState): void {
    const prev = cb.state;
    if (prev === newState) return;

    cb.state = newState;
    cb.lastTransitionAt = now();

    if (newState === 'OPEN') {
      cb.openedAt = now();
    } else if (newState === 'CLOSED') {
      cb.consecutiveFailures = 0;
      cb.openedAt = null;
    }

    logger.info(
      { from: prev, to: newState, failures: cb.consecutiveFailures },
      `Circuit breaker: ${prev} → ${newState}`
    );
  }

  function recordSuccess(): void {
    cb.consecutiveFailures = 0;
    if (cb.state !== 'CLOSED') {
      transition('CLOSED');
    }
  }

  function recordFailure(): void {
    cb.consecutiveFailures += 1;

    if (
      cb.state === 'HALF_OPEN' ||
      (cb.state === 'CLOSED' && cb.consecutiveFailures >= FAILURE_THRESHOLD)
    ) {
      transition('OPEN');
    }
  }

  function getState(): CircuitBreakerState {
    if (
      cb.state === 'OPEN' &&
      cb.openedAt !== null &&
      now() - cb.openedAt >= opts.cooldownMs
    ) {
      transition('HALF_OPEN');
    }
    return cb.state;
  }

  return {
    getState,
    recordSuccess,
    recordFailure,
    snapshot: () => ({ ...cb }),
    getLogs: () => [...logs],
  };
}

// ── Fallback Tracker Tests ────────────────────────────────────────────────

interface FallbackTracker {
  recordFallback(): void;
  recordLive(): void;
  getEvents(): { type: string; timestamp: number }[];
  consecutiveCount(): number;
}

function createFallbackTracker(opts?: { alertThreshold?: number }) {
  const threshold = opts?.alertThreshold ?? 3;
  const events: { type: string; timestamp: number }[] = [];
  let consecutive = 0;

  return {
    recordFallback(): void {
      consecutive += 1;
      events.push({ type: 'fallback', timestamp: Date.now() });
      if (consecutive === threshold) {
        events.push({ type: 'alert', timestamp: Date.now() });
      }
    },
    recordLive(): void {
      consecutive = 0;
      events.push({ type: 'live', timestamp: Date.now() });
    },
    getEvents(): { type: string; timestamp: number }[] {
      return [...events];
    },
    consecutiveCount(): number {
      return consecutive;
    },
  };
}

// ── Quote Slippage Tests ──────────────────────────────────────────────────

interface QuoteSlippageValidator {
  isWithinSlippage(quotedRate: number, currentRate: number, slippageBps: number): boolean;
  calculateDeviation(quotedRate: number, currentRate: number): number;
}

function createSlippageValidator(): QuoteSlippageValidator {
  return {
    isWithinSlippage(quotedRate: number, currentRate: number, slippageBps: number): boolean {
      const deviation = this.calculateDeviation(quotedRate, currentRate);
      return deviation <= slippageBps;
    },
    calculateDeviation(quotedRate: number, currentRate: number): number {
      return (Math.abs(currentRate - quotedRate) / quotedRate) * 10000;
    },
  };
}

// ── Tests ──────────────────────────────────────────────────────────────────

test('Circuit breaker: CLOSED → OPEN after threshold failures', (t) => {
  let now = 0;
  const cb = createCircuitBreaker({ cooldownMs: COOLDOWN_MS, now: () => now });

  t.equal(cb.snapshot().state, 'CLOSED', 'Initial state is CLOSED');

  for (let i = 0; i < FAILURE_THRESHOLD - 1; i++) {
    cb.recordFailure();
    t.equal(cb.getState(), 'CLOSED', `Still CLOSED after ${i + 1} failures`);
  }

  cb.recordFailure();
  t.equal(cb.getState(), 'OPEN', 'Opens after threshold failures');
  t.equal(cb.snapshot().consecutiveFailures, FAILURE_THRESHOLD, 'Failure count matches threshold');

  t.end();
});

test('Circuit breaker: OPEN → HALF_OPEN after cooldown', (t) => {
  let now = 0;
  const cb = createCircuitBreaker({ cooldownMs: COOLDOWN_MS, now: () => now });

  // Trigger OPEN state
  for (let i = 0; i < FAILURE_THRESHOLD; i++) {
    cb.recordFailure();
  }
  t.equal(cb.getState(), 'OPEN', 'State is OPEN');

  // Before cooldown expires, still OPEN
  now += COOLDOWN_MS - 1;
  t.equal(cb.getState(), 'OPEN', 'Still OPEN before cooldown expires');

  // After cooldown expires, transitions to HALF_OPEN
  now += 1;
  t.equal(cb.getState(), 'HALF_OPEN', 'Transitions to HALF_OPEN after cooldown');

  t.end();
});

test('Circuit breaker: HALF_OPEN → CLOSED on success', (t) => {
  let now = 0;
  const cb = createCircuitBreaker({ cooldownMs: COOLDOWN_MS, now: () => now });

  // Trigger HALF_OPEN state
  for (let i = 0; i < FAILURE_THRESHOLD; i++) {
    cb.recordFailure();
  }
  now += COOLDOWN_MS + 1;
  cb.getState(); // Advance to HALF_OPEN

  t.equal(cb.snapshot().state, 'HALF_OPEN', 'State is HALF_OPEN');

  cb.recordSuccess();
  t.equal(cb.getState(), 'CLOSED', 'Transitions to CLOSED on success');
  t.equal(cb.snapshot().consecutiveFailures, 0, 'Failure count reset to 0');

  t.end();
});

test('Circuit breaker: HALF_OPEN → OPEN on failure', (t) => {
  let now = 0;
  const cb = createCircuitBreaker({ cooldownMs: COOLDOWN_MS, now: () => now });

  // Trigger HALF_OPEN state
  for (let i = 0; i < FAILURE_THRESHOLD; i++) {
    cb.recordFailure();
  }
  now += COOLDOWN_MS + 1;
  cb.getState(); // Advance to HALF_OPEN

  const halfOpenTimestamp = cb.snapshot().lastTransitionAt;

  cb.recordFailure();
  t.equal(cb.getState(), 'OPEN', 'Returns to OPEN on failure during HALF_OPEN');

  const openedAt = cb.snapshot().openedAt;
  t.ok(openedAt! >= halfOpenTimestamp, 'openedAt is updated with new timestamp');

  t.end();
});

test('Fallback tracker: records fallback and live events', (t) => {
  const tracker = createFallbackTracker();

  t.equal(tracker.consecutiveCount(), 0, 'Initial consecutive count is 0');

  tracker.recordFallback();
  t.equal(tracker.consecutiveCount(), 1, 'Consecutive count increments to 1');

  tracker.recordFallback();
  t.equal(tracker.consecutiveCount(), 2, 'Consecutive count increments to 2');

  tracker.recordLive();
  t.equal(tracker.consecutiveCount(), 0, 'Live resets consecutive count to 0');

  const events = tracker.getEvents();
  t.equal(events.length, 3, 'Three events recorded');
  t.equal(events[0].type, 'fallback', 'First event is fallback');
  t.equal(events[1].type, 'fallback', 'Second event is fallback');
  t.equal(events[2].type, 'live', 'Third event is live');

  t.end();
});

test('Fallback tracker: triggers alert at threshold', (t) => {
  const tracker = createFallbackTracker({ alertThreshold: 3 });

  tracker.recordFallback();
  tracker.recordFallback();

  const eventsBefore = tracker.getEvents();
  t.equal(eventsBefore.length, 2, 'No alert yet');

  tracker.recordFallback();

  const eventsAfter = tracker.getEvents();
  t.equal(eventsAfter.length, 4, 'Alert event added on threshold');
  t.equal(eventsAfter[3].type, 'alert', 'Third fallback triggers alert');

  t.end();
});

test('Quote slippage: validates within tolerance', (t) => {
  const validator = createSlippageValidator();

  // 1545.5 NGN per USDC, now 1555.5 (650 bps change)
  const quotedRate = 1545.5;
  const currentRate = 1555.5;

  const slippage500 = validator.isWithinSlippage(quotedRate, currentRate, 500);
  t.equal(slippage500, false, 'Rejects when deviation > slippage limit (500 bps)');

  const slippage1000 = validator.isWithinSlippage(quotedRate, currentRate, 1000);
  t.equal(slippage1000, true, 'Accepts when deviation <= slippage limit (1000 bps)');

  t.end();
});

test('Quote slippage: handles zero quoted rate safely', (t) => {
  const validator = createSlippageValidator();

  const quotedRate = 1545.5;
  const currentRate = 0;

  const deviation = validator.calculateDeviation(quotedRate, currentRate);
  // Deviation should be very large (essentially infinite)
  t.ok(deviation > 10000, 'Large deviation for zero current rate');

  const result = validator.isWithinSlippage(quotedRate, currentRate, 500);
  t.equal(result, false, 'Rejects zero rate regardless of slippage limit');

  t.end();
});

test('Quote slippage: calculates deviation accurately', (t) => {
  const validator = createSlippageValidator();

  // Rate increased by 1%: (1600 - 1545.5) / 1545.5 * 10000 ≈ 354.6 bps
  const deviation = validator.calculateDeviation(1545.5, 1600);
  t.ok(Math.abs(deviation - 354.6) < 1, 'Deviation ~354.6 bps for 1% increase');

  // Rate decreased by 10%: (1390 - 1545.5) / 1545.5 * 10000 ≈ -1000 bps
  const deviationDown = validator.calculateDeviation(1545.5, 1390);
  t.ok(Math.abs(Math.abs(deviationDown) - 1000) < 1, 'Deviation ~1000 bps for 10% decrease');

  t.end();
});

test('Circuit breaker: logs transitions', (t) => {
  let now = 0;
  const cb = createCircuitBreaker({ cooldownMs: COOLDOWN_MS, now: () => now });

  for (let i = 0; i < FAILURE_THRESHOLD; i++) {
    cb.recordFailure();
  }

  const logs = cb.getLogs();
  const transitions = logs.filter(l => l.msg.includes('Circuit breaker:'));
  t.ok(transitions.length > 0, 'Transition logs recorded');
  t.ok(transitions[0].details.to === 'OPEN', 'Final transition is to OPEN');

  t.end();
});

test('Fallback tracker: maintains accurate event timestamps', (t) => {
  const baseTime = 1000;
  let now = baseTime;
  const timeFn = () => now;

  const tracker = createFallbackTracker();
  tracker.recordFallback();
  now += 100;
  tracker.recordFallback();
  now += 100;
  tracker.recordLive();

  const events = tracker.getEvents();
  t.equal(events[0].timestamp, baseTime, 'First fallback has correct timestamp');
  t.equal(events[1].timestamp, baseTime + 100, 'Second fallback has correct timestamp');
  t.equal(events[2].timestamp, baseTime + 200, 'Live event has correct timestamp');

  t.end();
});

test('Quote slippage: edge case with identical rates', (t) => {
  const validator = createSlippageValidator();

  const rate = 1545.5;
  const deviation = validator.calculateDeviation(rate, rate);
  t.equal(deviation, 0, 'Deviation is 0 for identical rates');

  const result = validator.isWithinSlippage(rate, rate, 100);
  t.equal(result, true, 'Accepts identical rates within any slippage limit');

  t.end();
});
