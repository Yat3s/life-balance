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
const {
  addDays, getShanghaiParts, isWeekday, weekdayFromDateStr,
} = require('../cloudfunctions/parkingFunctions/parking-time');

function shanghaiMs(y, m, d, hh, mm, ss = 0) {
  return Date.UTC(y, m - 1, d, hh - 8, mm, ss);
}

test('weightedQuantile is unbiased for equal weights', () => {
  const m1 = weightedQuantile([0, 4, 6], [1, 1, 1], 0.5);
  assert.ok(Math.abs(m1 - 4.0) < 1e-9, `got ${m1}`);
  const m2 = weightedQuantile([1, 3, 5, 7], [1, 1, 1, 1], 0.5);
  assert.ok(Math.abs(m2 - 4.0) < 1e-9, `got ${m2}`);
});

function syntheticShiftDay(date) {
  return {
    date,
    weekday: weekdayFromDateStr(date),
    curve: Array.from({ length: GRID_LEN }, (_, i) =>
      Math.max(0, 480 - 4 * Math.max(0, i - REF_START_IDX))),
    fullMin: 570,
  };
}

function syntheticReplayDays({ start, calendarDays, weekdaysOnly, liveAtMinute, smoothedFree, rate }) {
  return Array.from({ length: calendarDays }, (_, i) => syntheticShiftDay(addDays(start, i)))
    .filter((d) => !weekdaysOnly || isWeekday(d.weekday))
    .map((d) => {
      const live = new Array(GRID_LEN).fill(null);
      live[liveAtMinute - START_MIN] = [smoothedFree, rate];
      return { ...d, live };
    });
}

const warmTraining = {
  calendarDays: 56, liveAtMinute: 540, rate: 4, smoothedFree: 80,
  start: '2026-09-07', weekdaysOnly: true,
};

test('synthetic shift predictions match Rust golden vectors', () => {
  const baseDate = '2026-09-07'; // Monday
  const days = Array.from({ length: 10 }, (_, w) => syntheticShiftDay(addDays(baseDate, w * 7)));
  const model = trainModel(days, addDays(baseDate, 10 * 7));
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
    {
      args: [1, 540, 80, null, 4],
      expected: {
        isFull: false, p20FullMin: 560.0, p80FullMin: 570.0,
        predictedFullMin: 560.0, remainingMins: 20.0, willFillProb: 1.0,
      },
      training: warmTraining,
    },
  ];

  for (const { args, expected, training } of vectors) {
    const trained = training
      ? trainModel(syntheticReplayDays(training), addDays(training.start, training.calendarDays))
      : model;
    assert.ok(trained, 'model should train');
    const pred = predictAt(trained, ...args);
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

test('history replays sorted ticks at their original times and only shifts the template', () => {
  const day = syntheticShiftDay('2026-11-09');
  const start = shanghaiMs(2026, 11, 9, 7, 0);
  const samples = Object.fromEntries(day.curve.map((free, i) => [start + i * 60000, free])
    .filter((_, i) => i !== 120).reverse());
  const [replayed] = buildDayCurvesFromDocs([{ date: day.date, samples }]);
  assert.equal(replayed.fullMin, 570);
  assert.equal(replayed.curve[119], 132);
  assert.deepEqual(replayed.live[119], [130, 4]);
  assert.equal(replayed.live[120], null);

  // A later tick in the same minute replaces the snapshot, but not raw full truth.
  samples[start + 149 * 60000 + 30000] = 0;
  const [withTick] = buildDayCurvesFromDocs([{ date: day.date, samples }]);
  assert.equal(withTick.fullMin, 569);
  // The earlier of two equally close samples is 10.5 minutes back, with smoothed free of 50.
  assert.deepEqual(withTick.live[149], [6, (50 - 6) / 10.5]);
});

test('calibration falls back cold, covers warm replay, and survives model cache serialization', () => {
  const days = syntheticReplayDays(warmTraining);
  const target = addDays(warmTraining.start, warmTraining.calendarDays);
  const warm = trainModel(days, target);
  const cold = trainModel(days.slice(0, 30), target); // 12 eligible residual days
  const { bands, ...legacy } = warm;
  const predict = (model, weekday = 1) => predictAt(model, weekday, 540, 80, null, 4);
  assert.deepEqual(predict(cold), predict(legacy));
  assert.equal(predict(cold).p80FullMin, 560);
  assert.equal(predict(warm, 5).p80FullMin, 560);
  assert.deepEqual(predict(JSON.parse(JSON.stringify(warm))), predict(warm));
  assert.equal(predict(warm).p80FullMin, 570);
  const evaluation = { ...days[0], date: target };
  assert.deepEqual(trainModel([...days, { ...evaluation, fullMin: 700 }], target), { ...legacy, bands });

  const reports = runCausalBacktest(days, 1);
  assert.deepEqual(reports.map((r) => r.checkpointLabel), ['09:00']);
  // The last training day is Friday; score a Monday to exercise a calibrated interval.
  assert.equal(reports[0].calibratedDays, 0);
  const [covered] = runCausalBacktest([...days, evaluation], 1);
  assert.equal(covered.sampleDays, 1);
  assert.equal(covered.intervalDays, 1);
  assert.equal(covered.calibratedDays, 1);
  assert.equal(covered.intervalCoverage, 1);
  assert.equal(covered.meanWidthMins, 10);
  assert.equal(covered.brierScore, 0);
  assert.equal(covered.missingEtaRate, 0);
  evaluation.live = evaluation.live.slice();
  evaluation.live[540 - START_MIN] = [1000, null];
  const [missed] = runCausalBacktest([...days, evaluation], 1);
  assert.equal(missed.intervalCoverage, null);
  assert.equal(missed.missingEtaRate, 1);
  assert.equal(missed.brierScore, 1);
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
      // Slight day-to-day rate variation (2.8..3.6/min).
      const rate = 2.8 + 0.2 * (days.length % 5);
      const curve = new Array(GRID_LEN).fill(480.0);
      for (let t = REF_START_IDX; t < GRID_LEN; t++) {
        curve[t] = Math.max(0.0, 480.0 - rate * (t - REF_START_IDX));
      }
      days.push({
        date: cursor,
        weekday: sh.weekday,
        curve,
        live: curve.map((free, i) => [free, rate]),
        fullMin: START_MIN + REF_START_IDX + Math.ceil(480.0 / rate),
      });
    }
    cursor = addDays(cursor, 1);
  }

  const reports = runCausalBacktest(days, 6);
  assert.equal(reports.length, 5);
  for (const r of reports) {
    assert.equal(r.sampleDays, r.checkpointLabel === '09:45' ? 5 : 6);
    assert.equal(r.fillAcc, 1.0);
    assert.ok(r.maeMins < 5.0, `expected low MAE on synthetic curves, got ${r.maeMins}`);
  }
});
