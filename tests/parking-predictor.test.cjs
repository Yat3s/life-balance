const assert = require('node:assert/strict');
const test = require('node:test');

const {
  START_MIN,
  REF_START_IDX,
  GRID_LEN,
  weightedQuantile,
  buildDayCurvesFromDocs,
  trainModel,
  predictAt,
  createLiveTracker,
  runCausalBacktest,
} = require('../cloudfunctions/parkingFunctions/parking-predictor');
const { addDays, getShanghaiParts } = require('../cloudfunctions/parkingFunctions/parking-time');

function shanghaiMs(y, m, d, hh, mm, ss = 0) {
  return Date.UTC(y, m - 1, d, hh - 8, mm, ss);
}

test('weightedQuantile is unbiased for equal weights', () => {
  const m1 = weightedQuantile([0, 4, 6], [1, 1, 1], 0.5);
  assert.ok(Math.abs(m1 - 4.0) < 1e-9, `got ${m1}`);
  const m2 = weightedQuantile([1, 3, 5, 7], [1, 1, 1, 1], 0.5);
  assert.ok(Math.abs(m2 - 4.0) < 1e-9, `got ${m2}`);
});

test('synthetic shift predictions match Rust golden vectors', () => {
  const days = [];
  const baseDate = '2026-09-07'; // Monday
  for (let w = 0; w < 10; w++) {
    const dt = addDays(baseDate, w * 7);
    const curve = new Array(GRID_LEN).fill(480.0);
    for (let t = REF_START_IDX; t < GRID_LEN; t++) {
      curve[t] = Math.max(0.0, 480.0 - 4.0 * (t - REF_START_IDX));
    }
    days.push({
      date: dt,
      weekday: 1,
      curve,
      fullMin: START_MIN + REF_START_IDX + 120,
    });
  }
  const targetDate = addDays(baseDate, 10 * 7);
  const model = trainModel(days, targetDate);
  assert.ok(model, 'model should train');

  const vectors = [
    {
      args: [1, 540, 100.0, null, null],
      expected: {
        isFull: false, p20FullMin: 565.0, p80FullMin: 565.0,
        predictedFullMin: 565.0, remainingMins: 25.0, willFillProb: 1.0,
      },
    },
    {
      args: [1, 580, 60.0, null, 5.0],
      expected: {
        isFull: false, p20FullMin: null, p80FullMin: null,
        predictedFullMin: null, remainingMins: null, willFillProb: 0.0,
      },
    },
    {
      args: [1, 540, 100.0, null, -1.0],
      expected: {
        isFull: false, p20FullMin: 565.0, p80FullMin: 565.0,
        predictedFullMin: 565.0, remainingMins: 25.0, willFillProb: 1.0,
      },
    },
    {
      args: [1, 540, 0.0, null, null],
      expected: {
        isFull: true, p20FullMin: 540.0, p80FullMin: 540.0,
        predictedFullMin: 540.0, remainingMins: 0.0, willFillProb: 1.0,
      },
    },
    {
      args: [1, 560, 8.0, 550, null],
      expected: {
        isFull: true, p20FullMin: 550.0, p80FullMin: 550.0,
        predictedFullMin: 550.0, remainingMins: 0.0, willFillProb: 1.0,
      },
    },
    {
      args: [1, 745, 120.0, null, null],
      expected: {
        isFull: false, p20FullMin: null, p80FullMin: null,
        predictedFullMin: null, remainingMins: null, willFillProb: 0.0,
      },
    },
  ];

  for (const { args, expected } of vectors) {
    const pred = predictAt(model, ...args);
    const label = `predictAt(${JSON.stringify(args)})`;
    assert.ok(pred, `${label} should return a prediction`);
    for (const [field, value] of Object.entries(expected)) {
      const actual = pred[field];
      if (typeof value === 'number') {
        assert.ok(
          Number.isFinite(actual) && Math.abs(actual - value) <= 1e-6,
          `${label}.${field}: expected ${value}, got ${actual}`
        );
      } else {
        assert.strictEqual(actual, value, `${label}.${field}`);
      }
    }
  }
});

test('live tracker despikes glitches and locks full time', () => {
  const tracker = createLiveTracker();
  const t0 = getShanghaiParts(shanghaiMs(2026, 11, 25, 9, 30, 0));
  const t1 = getShanghaiParts(shanghaiMs(2026, 11, 25, 9, 30, 30));
  const t2 = getShanghaiParts(shanghaiMs(2026, 11, 25, 9, 31, 0));

  assert.equal(tracker.record(t0, 60), 60);
  tracker.record(t1, 490);
  assert.equal(tracker.record(t2, 56), 60);
  assert.equal(tracker.state.lockedFullMin, null);

  const t3 = getShanghaiParts(shanghaiMs(2026, 11, 25, 9, 37, 0));
  tracker.record(t3, 0);
  assert.equal(tracker.state.lockedFullMin, 9 * 60 + 37);

  // Round-trip serialization preserves locked state
  const restored = createLiveTracker(tracker.toJSON());
  assert.equal(restored.state.lockedFullMin, 9 * 60 + 37);
});

test('prediction stays within p20..p80 on flat midday plateau', () => {
  const rSmooth = new Array(GRID_LEN).fill(0.0);
  for (let t = REF_START_IDX; t < GRID_LEN; t++) {
    const dt = t - REF_START_IDX;
    rSmooth[t] = dt === 0 ? 0.0 : dt <= 180 ? 400.0 / 180.0 : 0.1;
  }
  const tpl = {
    rSmooth,
    sampleDays: 6,
    memberScales: [
      [0.85, 1.0],
      [0.92, 1.0],
      [1.0, 1.0],
      [1.06, 1.0],
      [1.1, 1.0],
      [1.15, 1.0],
    ],
  };
  const model = {
    builtDate: '2026-11-26',
    totalWorkdays: 6,
    groups: [tpl, tpl, tpl],
  };

  const pred = predictAt(model, 4, 7 * 60 + 30, 405.0, null, null);
  assert.ok(pred);
  assert.ok(
    pred.p20FullMin <= pred.predictedFullMin && pred.predictedFullMin <= pred.p80FullMin,
    `expected p20 (${pred.p20FullMin}) <= pred (${pred.predictedFullMin}) <= p80 (${pred.p80FullMin})`
  );
});

test('buildDayCurvesFromDocs rejects stuck-sensor cliff days and holidays', () => {
  const goodSlots = {};
  const stuckSlots = {};
  const holidaySlots = {};
  for (let i = 0; i < GRID_LEN; i++) {
    goodSlots[String(i)] = Math.max(0, 480 - 2.5 * Math.max(0, i - 30));
    stuckSlots[String(i)] = i < 119 ? 492 : Math.max(0, 320 - 5.0 * (i - 119));
    holidaySlots[String(i)] = 480 - 0.1 * i; // drop < 150
  }

  const curves = buildDayCurvesFromDocs([
    { date: '2026-11-12', weekday: 4, slots: goodSlots },
    { date: '2026-10-29', weekday: 4, slots: stuckSlots },
    { date: '2026-10-01', weekday: 4, slots: holidaySlots },
  ]);
  assert.equal(curves.length, 1);
  assert.equal(curves[0].date, '2026-11-12');
});

test('live tracker computes recent drop rate after 5 minutes', () => {
  const tracker = createLiveTracker();
  const baseMs = shanghaiMs(2026, 12, 7, 9, 30, 0);
  for (let m = 0; m <= 11; m++) {
    const sh = getShanghaiParts(baseMs + m * 60 * 1000);
    tracker.record(sh, 200 - 6 * m);
    if (m < 5) {
      assert.equal(tracker.recentDropRatePerMin(sh.epochSecs), null);
    }
  }
  const nowSh = getShanghaiParts(baseMs + 11 * 60 * 1000);
  const rate = tracker.recentDropRatePerMin(nowSh.epochSecs);
  assert.ok(rate !== null && Math.abs(rate - 6.0) < 0.7, `expected ~6.0/min, got ${rate}`);
});

test('positive-only local rate blend catches censored tail without hurting ramp', () => {
  const rSmooth = new Array(GRID_LEN).fill(0.0);
  for (let t = REF_START_IDX; t < GRID_LEN; t++) rSmooth[t] = 2.0;
  const tpl = { rSmooth, sampleDays: 5, memberScales: [[1.0, 1.0]] };
  const model = { builtDate: '2026-12-07', totalWorkdays: 5, groups: [tpl, tpl, tpl] };

  const base = predictAt(model, 1, 9 * 60 + 45, 60.0, null, null).predictedFullMin;
  const slow = predictAt(model, 1, 9 * 60 + 45, 60.0, null, 1.0).predictedFullMin;
  assert.ok(Math.abs(slow - base) < 1e-6, `slow=${slow} base=${base}`);

  const fast = predictAt(model, 1, 9 * 60 + 45, 60.0, null, 8.0).predictedFullMin;
  assert.ok(fast < base - 10.0, `expected fast (${fast}) < base - 10 (${base - 10})`);
});

test('causal backtest evaluates rolling checkpoints strictly from earlier days', () => {
  const days = [];
  let cursor = '2026-09-07';
  while (days.length < 22) {
    const sh = getShanghaiParts(shanghaiMs(
      Number(cursor.slice(0, 4)),
      Number(cursor.slice(5, 7)),
      Number(cursor.slice(8, 10)),
      9,
      0
    ));
    if (sh.weekday <= 5) {
      // Slight day-to-day rate variation (2.8..3.6/min) so all 4 checkpoints have remaining spaces
      const rate = 2.8 + 0.2 * (days.length % 5);
      const curve = new Array(GRID_LEN).fill(480.0);
      for (let t = REF_START_IDX; t < GRID_LEN; t++) {
        curve[t] = Math.max(0.0, 480.0 - rate * (t - REF_START_IDX));
      }
      days.push({
        date: cursor,
        weekday: sh.weekday,
        curve,
        fullMin: START_MIN + REF_START_IDX + Math.ceil(480.0 / rate),
      });
    }
    cursor = addDays(cursor, 1);
  }

  const reports = runCausalBacktest(days, 6);
  assert.equal(reports.length, 4);
  for (const r of reports) {
    assert.equal(r.sampleDays, 6);
    assert.equal(r.fillAcc, 1.0);
    assert.ok(r.maeMins < 5.0, `expected low MAE on synthetic curves, got ${r.maeMins}`);
  }
});
