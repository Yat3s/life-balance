const {
  diffDays,
  getShanghaiParts,
  weekdayFromDateStr,
  isWeekday,
  formatMinOfDay,
} = require('./parking-time');

const MODEL_NAME = 'uncensored_shift_ewm_v1';
const TARGET_LOCATION = 'SIP-B25-B26';

const START_MIN = 7 * 60; // 07:00
const REF_START_IDX = 30; // 07:30
const REF_END_IDX = 140; // 09:20
const END_MIN = 12 * 60 + 30; // 12:30
const GRID_LEN = END_MIN - START_MIN + 1; // 331

const HISTORY_LOOKBACK_DAYS = 90;
const HALF_LIFE_DAYS = 42.0;
const BACKTEST_HISTORY_DAYS = HISTORY_LOOKBACK_DAYS + 45;
const BACKTEST_EVAL_DAYS = 20;
const BACKTEST_MIN_TRAIN_DAYS = 15;
const BACKTEST_CHECKPOINTS = [8 * 60 + 30, 9 * 60, 9 * 60 + 15, 9 * 60 + 30, 9 * 60 + 45];
const MIN_RESIDUALS = 15;
const MAX_RESIDUALS = 20;
const MAX_SMOOTHED_STEP_DROP = 60.0;
const LOCAL_RATE_WINDOW_MINS = 10;
const LOCAL_RATE_MIN_SPAN_SECS = 5 * 60;
const LOCAL_RATE_MAX_SPAN_SECS = 13 * 60;
const LOCAL_RATE_HISTORY_SECS = 15 * 60;
const LOCAL_RATE_BLEND_ALPHA = 0.6;
const LOCAL_RATE_DECAY_TAU_MINS = 15.0;

function dowGroup(weekday) {
  if (weekday >= 1 && weekday <= 3) return 0; // Mon-Wed
  if (weekday === 4) return 1; // Thu
  return 2; // Fri (and weekend fallback)
}

function clamp(v, lo, hi) {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

function median(vals) {
  if (!vals || vals.length === 0) return null;
  const copy = vals.slice().sort((a, b) => a - b);
  const n = copy.length;
  if (n % 2 === 1) {
    return copy[Math.floor(n / 2)];
  }
  return 0.5 * (copy[n / 2 - 1] + copy[n / 2]);
}

function weightedQuantile(vals, weights, q) {
  if (!vals || !weights || vals.length === 0 || vals.length !== weights.length) {
    return null;
  }
  const pairs = [];
  for (let i = 0; i < vals.length; i++) {
    const v = vals[i];
    const w = weights[i];
    if (Number.isFinite(v) && Number.isFinite(w) && w > 0) {
      pairs.push([v, w]);
    }
  }
  if (pairs.length === 0) return null;
  pairs.sort((a, b) => a[0] - b[0]);

  let totalW = 0;
  for (let i = 0; i < pairs.length; i++) totalW += pairs[i][1];
  if (totalW <= 0) return null;

  const qClamped = clamp(q, 0, 1);
  let cumBefore = 0;
  let prevC = 0;
  let prevV = pairs[0][0];

  for (let i = 0; i < pairs.length; i++) {
    const v = pairs[i][0];
    const w = pairs[i][1];
    const c = (cumBefore + 0.5 * w) / totalW;
    if (i === 0 && qClamped <= c) {
      return v;
    }
    if (i > 0 && qClamped <= c) {
      const denom = c - prevC;
      if (denom <= 1e-12) return v;
      const frac = (qClamped - prevC) / denom;
      return prevV + frac * (v - prevV);
    }
    prevC = c;
    prevV = v;
    cumBefore += w;
  }
  return pairs[pairs.length - 1][0];
}

function percentile(vals, p) {
  if (!vals || vals.length === 0) return null;
  const copy = vals.slice().sort((a, b) => a - b);
  const idx = clamp(p, 0, 1) * (copy.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return copy[lo];
  return copy[lo] + (idx - lo) * (copy[hi] - copy[lo]);
}

function interpolateGrid(grid, maxGap, maxEdge) {
  const n = grid.length;
  const out = new Array(n).fill(NaN);
  let lastIdx = null;

  for (let i = 0; i < n; i++) {
    const v = grid[i];
    if (v !== null && v !== undefined && Number.isFinite(v)) {
      out[i] = v;
      if (lastIdx !== null) {
        const gap = i - lastIdx - 1;
        if (gap > 0 && gap <= maxGap) {
          const v0 = out[lastIdx];
          for (let k = 1; k <= gap; k++) {
            out[lastIdx + k] = v0 + (v - v0) * (k / (gap + 1));
          }
        }
      } else if (i <= maxEdge) {
        for (let k = 0; k < i; k++) {
          out[k] = v;
        }
      }
      lastIdx = i;
    }
  }

  if (lastIdx !== null && n - 1 - lastIdx <= maxEdge) {
    const v = out[lastIdx];
    for (let k = lastIdx + 1; k < n; k++) {
      out[k] = v;
    }
  }

  let missing = 0;
  let firstValid = null;
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(out[i])) {
      missing++;
    } else if (firstValid === null) {
      firstValid = out[i];
    }
  }
  if (missing > 10 || firstValid === null) {
    return null;
  }

  let carry = firstValid;
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(out[i])) {
      out[i] = carry;
    } else {
      carry = out[i];
    }
  }
  return out;
}

function buildSingleDayCurve(dateStr, weekday, grid, replay = null) {
  let validCount = 0;
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] !== null && grid[i] !== undefined && Number.isFinite(grid[i])) {
      validCount++;
    }
  }
  if (validCount < 200) return null;

  const raw = interpolateGrid(grid, 10, 5);
  if (!raw) return null;

  // Causal 3-minute median despike (no future leakage)
  const smoothed = new Array(GRID_LEN);
  for (let i = 0; i < GRID_LEN; i++) {
    const lo = Math.max(0, i - 2);
    const win = raw.slice(lo, i + 1);
    const med = median(win);
    smoothed[i] = med === null ? raw[i] : med;
  }

  let minFree = Infinity;
  for (let i = 0; i < GRID_LEN; i++) {
    if (raw[i] < minFree) minFree = raw[i];
  }
  const dropTotal = smoothed[REF_START_IDX] - minFree;
  if (dropTotal < 150.0) {
    return null; // skip holidays / dead days
  }

  let maxStepDrop = 0.0;
  for (let i = 1; i < GRID_LEN; i++) {
    const stepDrop = smoothed[i - 1] - smoothed[i];
    if (stepDrop > maxStepDrop) maxStepDrop = stepDrop;
  }
  if (maxStepDrop > MAX_SMOOTHED_STEP_DROP) {
    return null; // skip stuck-sensor / scraper-stall cliff days
  }

  const fullIdx = replay ? -1 : raw.findIndex((v) => v <= 0.0);

  return {
    date: dateStr,
    weekday,
    curve: smoothed,
    fullMin: replay ? replay.fullMin : fullIdx < 0 ? null : START_MIN + fullIdx,
    live: replay ? replay.live : [],
  };
}

function replaySamples(date, samples, grid) {
  const tracker = createLiveTracker();
  const live = new Array(GRID_LEN).fill(null);
  let fullMin = null;
  const entries = Object.entries(samples)
    .map(([ms, free]) => [Number(ms), free])
    .filter(([ms, free]) => Number.isFinite(ms) && Number.isFinite(free))
    .sort((a, b) => a[0] - b[0]);
  for (const [ms, free] of entries) {
    const sh = getShanghaiParts(ms);
    const minute = sh.minOfDay;
    if (sh.dateStr !== date || minute < START_MIN - 1 || minute > END_MIN) continue;
    if (minute >= START_MIN && free <= 0 && fullMin === null) fullMin = minute;
    if (minute >= START_MIN + REF_START_IDX) {
      live[minute - START_MIN] = [
        tracker.record(sh, Math.trunc(free)),
        tracker.recentDropRatePerMin(sh.epochSecs),
      ];
    }
    // Match the legacy Flux window end label for the template, not replay or truth.
    if (minute < END_MIN) {
      const i = minute + 1 - START_MIN;
      grid[i] = grid[i] === null ? free : Math.min(grid[i], free);
    }
  }
  return { fullMin, live };
}

function buildDayCurvesFromDocs(docs) {
  if (!Array.isArray(docs)) return [];
  const sorted = docs
    .filter((doc) => doc && typeof doc.date === 'string')
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  const days = [];
  for (const doc of sorted) {
    const wd = Number.isInteger(doc.weekday) ? doc.weekday : weekdayFromDateStr(doc.date);
    if (!isWeekday(wd)) continue;
    const grid = new Array(GRID_LEN).fill(null);
    let replay = null;
    if (doc.samples && typeof doc.samples === 'object' && Object.keys(doc.samples).length > 0) {
      replay = replaySamples(doc.date, doc.samples, grid);
    } else if (doc.slots && typeof doc.slots === 'object') {
      for (const key of Object.keys(doc.slots)) {
        const idx = Number(key);
        const val = Number(doc.slots[key]);
        if (Number.isInteger(idx) && idx >= 0 && idx < GRID_LEN && Number.isFinite(val)) {
          grid[idx] = grid[idx] === null ? val : Math.min(grid[idx], val);
        }
      }
    }
    const dayCurve = buildSingleDayCurve(doc.date, wd, grid, replay);
    if (dayCurve) {
      days.push(dayCurve);
    }
  }
  return days;
}

function computeTimeWeightsAndOcc(days, refDateStr) {
  const ln2 = Math.LN2;
  const weights = days.map((d) => {
    const age = Math.max(0, diffDays(refDateStr, d.date));
    return Math.exp((-ln2 * age) / HALF_LIFE_DAYS);
  });
  const occRefs = days.map((d) => Math.max(d.curve[REF_START_IDX] - d.curve[REF_END_IDX], 20.0));
  const med = weightedQuantile(occRefs, weights, 0.5);
  const medRef = Math.max(med === null ? 100.0 : med, 20.0);
  return { weights, occRefs, medRef };
}

function buildGroupTemplate(days, fallbackDays, refDateStr) {
  const n = days.length;
  if (n === 0) {
    return {
      rSmooth: new Array(GRID_LEN).fill(0.0),
      sampleDays: 0,
      memberScales: [],
    };
  }

  const { weights, occRefs, medRef } = computeTimeWeightsAndOcc(days, refDateStr);
  const dayScales = occRefs.map((o) => clamp(o / medRef, 0.4, 2.0));
  const fb = computeTimeWeightsAndOcc(fallbackDays, refDateStr);

  const rRaw = new Array(GRID_LEN).fill(0.0);
  for (let t = 1; t < GRID_LEN; t++) {
    const stepVals = [];
    const stepW = [];
    for (let i = 0; i < days.length; i++) {
      const d = days[i];
      if (d.curve[t - 1] > 5.0 && d.curve[t] > 5.0) {
        stepVals.push((d.curve[t - 1] - d.curve[t]) / dayScales[i]);
        stepW.push(weights[i]);
      }
    }
    if (stepVals.length >= 3) {
      const q = weightedQuantile(stepVals, stepW, 0.5);
      rRaw[t] = q === null ? 0.0 : q;
    } else {
      const fbVals = [];
      const fbW = [];
      for (let i = 0; i < fallbackDays.length; i++) {
        const d = fallbackDays[i];
        if (d.curve[t - 1] > 5.0 && d.curve[t] > 5.0) {
          const fbScale = clamp(fb.occRefs[i] / medRef, 0.4, 2.0);
          fbVals.push((d.curve[t - 1] - d.curve[t]) / fbScale);
          fbW.push(fb.weights[i]);
        }
      }
      if (fbVals.length >= 3) {
        const q = weightedQuantile(fbVals, fbW, 0.5);
        rRaw[t] = q === null ? 0.0 : q;
      }
    }
  }

  const rSmooth = new Array(GRID_LEN).fill(0.0);
  for (let t = 0; t < GRID_LEN; t++) {
    const lo = Math.max(0, t - 3);
    const hi = Math.min(GRID_LEN - 1, t + 3);
    let sum = 0.0;
    for (let k = lo; k <= hi; k++) sum += rRaw[k];
    rSmooth[t] = sum / (hi - lo + 1);
  }

  const memberScales = dayScales.map((s, i) => [s, weights[i]]);
  return {
    rSmooth,
    sampleDays: n,
    memberScales,
  };
}

function trainModel(days, refDateStr) {
  return trainForMinutes(days, refDateStr,
    Array.from({ length: GRID_LEN - REF_START_IDX }, (_, i) => START_MIN + REF_START_IDX + i));
}

function trainForMinutes(days, refDateStr, minutes) {
  const history = days.filter((d) => {
    const age = diffDays(refDateStr, d.date);
    return age > 0 && age <= HISTORY_LOOKBACK_DAYS;
  }).sort((a, b) => a.date.localeCompare(b.date));
  const model = trainBase(history, refDateStr);
  if (!model) return null;

  const pools = Array.from({ length: GRID_LEN }, () => []);
  for (let idx = BACKTEST_MIN_TRAIN_DAYS; idx < history.length; idx++) {
    const day = history[idx];
    if (day.fullMin == null || day.weekday === 5 || !day.live) continue;
    let prior = null;
    for (const minute of minutes) {
      if (minute >= day.fullMin) break;
      const i = minute - START_MIN;
      const snapshot = day.live[i];
      if (!snapshot || snapshot[0] <= 0) continue;
      // Each residual uses a base model fit strictly before its own day.
      if (!prior) prior = trainBase(history.slice(0, idx), day.date);
      const [free, rate] = snapshot;
      const eta = predictAt(prior, day.weekday, minute, free, null, rate).predictedFullMin;
      if (eta !== null) {
        if (pools[i].length === MAX_RESIDUALS) pools[i].shift();
        pools[i].push(day.fullMin - eta);
      }
    }
  }
  model.bands = pools.map((errors) => errors.length < MIN_RESIDUALS ? null : [
    Math.min(0, percentile(errors, 0.2)), Math.max(0, percentile(errors, 0.8)),
  ]);
  return model;
}

function trainBase(recent, refDateStr) {
  if (recent.length < 5) {
    return null;
  }

  const groups = [];
  for (let g = 0; g < 3; g++) {
    const sub = recent.filter((d) => dowGroup(d.weekday) === g);
    const tpl =
      sub.length >= 4
        ? buildGroupTemplate(sub, recent, refDateStr)
        : buildGroupTemplate(recent, recent, refDateStr);
    groups.push(tpl);
  }

  return {
    modelName: MODEL_NAME,
    targetLocation: TARGET_LOCATION,
    builtDate: refDateStr,
    totalWorkdays: recent.length,
    groups,
  };
}

function firstZeroOffset(sNow, rSmooth, tI, scale, obsRate) {
  const obsV = Number.isFinite(obsRate) && obsRate > 0.0 ? obsRate : null;
  let proj = sNow;
  for (let k = 1; k < GRID_LEN - tI; k++) {
    const idx = tI + k;
    const baseR = idx >= REF_START_IDX ? scale * rSmooth[idx] : 0.0;
    let step;
    if (obsV !== null && idx >= REF_START_IDX && obsV > baseR) {
      const w = LOCAL_RATE_BLEND_ALPHA * Math.exp(-k / LOCAL_RATE_DECAY_TAU_MINS);
      step = w * obsV + (1.0 - w) * baseR;
    } else {
      step = baseR;
    }
    if (step < 0.0) step = 0.0;
    const nextProj = proj - step;
    if (nextProj <= 0.0) {
      const denom = proj - nextProj;
      const frac = denom > 1e-6 ? clamp(proj / denom, 0.0, 1.0) : 0.0;
      return k - 1 + frac;
    }
    proj = nextProj;
  }
  return null;
}

function predictAt(model, weekday, minOfDay, sNow, lockedFullMin = null, obsRate = null) {
  if (!model || !Array.isArray(model.groups) || model.groups.length !== 3) {
    return null;
  }
  if (minOfDay < START_MIN || minOfDay > END_MIN) {
    return null;
  }
  if (lockedFullMin !== null && lockedFullMin !== undefined && Number.isFinite(lockedFullMin)) {
    return {
      willFillProb: 1.0,
      isFull: true,
      predictedFullMin: lockedFullMin,
      p20FullMin: lockedFullMin,
      p80FullMin: lockedFullMin,
      remainingMins: 0.0,
      smoothedFree: Math.max(0.0, sNow),
    };
  }
  if (sNow <= 0.0) {
    return {
      willFillProb: 1.0,
      isFull: true,
      predictedFullMin: minOfDay,
      p20FullMin: minOfDay,
      p80FullMin: minOfDay,
      remainingMins: 0.0,
      smoothedFree: 0.0,
    };
  }

  const grp = model.groups[dowGroup(weekday)];
  const tI = minOfDay - START_MIN;

  const pointOffset = firstZeroOffset(sNow, grp.rSmooth, tI, 1.0, obsRate);
  const pointMin = pointOffset === null ? null : minOfDay + pointOffset;

  const hitMins = [];
  const hitW = [];
  let totalW = 0.0;
  let fillW = 0.0;

  for (let i = 0; i < grp.memberScales.length; i++) {
    const scale = grp.memberScales[i][0];
    const w = grp.memberScales[i][1];
    totalW += w;
    const off = firstZeroOffset(sNow, grp.rSmooth, tI, scale, obsRate);
    if (off !== null) {
      fillW += w;
      hitMins.push(minOfDay + off);
      hitW.push(w);
    }
  }

  let willFillProb;
  if (totalW > 0.0) {
    willFillProb = clamp(fillW / totalW, 0.0, 1.0);
  } else if (pointMin !== null) {
    willFillProb = 1.0;
  } else {
    willFillProb = 0.0;
  }

  let p20 = weightedQuantile(hitMins, hitW, 0.2);
  const p50Ens = weightedQuantile(hitMins, hitW, 0.5);
  let p80 = weightedQuantile(hitMins, hitW, 0.8);

  const predMin = p50Ens !== null ? p50Ens : pointMin;
  const band = model.bands?.[tI];
  if (weekday >= 1 && weekday <= 4 && predMin !== null && band) {
    p20 = Math.max(minOfDay, Math.min(predMin + band[0], p20 ?? predMin));
    p80 = Math.min(END_MIN, Math.max(predMin + band[1], p80 ?? predMin));
  }
  const remainingMins = predMin === null ? null : Math.max(0.0, predMin - minOfDay);

  return {
    willFillProb,
    isFull: false,
    predictedFullMin: predMin,
    p20FullMin: p20,
    p80FullMin: p80,
    remainingMins,
    smoothedFree: sNow,
  };
}

function createLiveTracker(saved = null) {
  const state = {
    activeDate: saved && typeof saved.activeDate === 'string' ? saved.activeDate : null,
    recentSamples:
      saved && Array.isArray(saved.recentSamples)
        ? saved.recentSamples.map((p) => [Number(p[0]), Number(p[1])])
        : [],
    smoothedHistory:
      saved && Array.isArray(saved.smoothedHistory)
        ? saved.smoothedHistory.map((p) => [Number(p[0]), Number(p[1])])
        : [],
    lockedFullMin:
      saved && Number.isInteger(saved.lockedFullMin) ? saved.lockedFullMin : null,
  };

  return {
    state,
    record(shParts, freeSpaces) {
      const today = shParts.dateStr;
      if (state.activeDate !== today) {
        state.activeDate = today;
        state.recentSamples = [];
        state.smoothedHistory = [];
        state.lockedFullMin = null;
      }
      const ts = shParts.epochSecs;
      state.recentSamples.push([ts, Number(freeSpaces)]);
      while (state.recentSamples.length > 0 && ts - state.recentSamples[0][0] > 180) {
        state.recentSamples.shift();
      }
      const vals = state.recentSamples.map((p) => p[1]);
      const med = median(vals);
      const smoothed = med === null ? Number(freeSpaces) : med;

      state.smoothedHistory.push([ts, smoothed]);
      while (
        state.smoothedHistory.length > 0 &&
        ts - state.smoothedHistory[0][0] > LOCAL_RATE_HISTORY_SECS
      ) {
        state.smoothedHistory.shift();
      }

      if (freeSpaces <= 0 && state.lockedFullMin === null && shParts.minOfDay >= START_MIN) {
        state.lockedFullMin = shParts.minOfDay;
      }
      return smoothed;
    },
    recentDropRatePerMin(nowTs) {
      if (state.smoothedHistory.length === 0) return null;
      const latestVal = state.smoothedHistory[state.smoothedHistory.length - 1][1];
      const targetTs = nowTs - LOCAL_RATE_WINDOW_MINS * 60;
      let best = null;
      let bestDist = Infinity;
      for (let i = 0; i < state.smoothedHistory.length; i++) {
        const entry = state.smoothedHistory[i];
        const span = nowTs - entry[0];
        if (span >= LOCAL_RATE_MIN_SPAN_SECS && span <= LOCAL_RATE_MAX_SPAN_SECS) {
          const dist = Math.abs(entry[0] - targetTs);
          if (dist < bestDist) {
            bestDist = dist;
            best = entry;
          }
        }
      }
      if (!best) return null;
      const dtMins = (nowTs - best[0]) / 60.0;
      if (dtMins <= 0.0) return null;
      return Math.max(0.0, (best[1] - latestVal) / dtMins);
    },
    toJSON() {
      return {
        activeDate: state.activeDate,
        recentSamples: state.recentSamples,
        smoothedHistory: state.smoothedHistory,
        lockedFullMin: state.lockedFullMin,
      };
    },
  };
}

function runCausalBacktest(days, evalDays = BACKTEST_EVAL_DAYS) {
  if (!Array.isArray(days) || days.length <= BACKTEST_MIN_TRAIN_DAYS) {
    return [];
  }
  const startIdx = Math.max(BACKTEST_MIN_TRAIN_DAYS, days.length - evalDays);
  const rows = new Map(BACKTEST_CHECKPOINTS.map((cp) => [cp, []]));
  for (let idx = startIdx; idx < days.length; idx++) {
    const day = days[idx];
    if (!day.live?.some(Boolean)) continue;
    const model = trainForMinutes(days.slice(0, idx), day.date, BACKTEST_CHECKPOINTS);
    if (!model || model.totalWorkdays < BACKTEST_MIN_TRAIN_DAYS) continue;
    for (const cp of BACKTEST_CHECKPOINTS) {
      const i = cp - START_MIN;
      const snapshot = day.live[i];
      if (!snapshot || snapshot[0] <= 0 || (day.fullMin != null && day.fullMin <= cp)) continue;
      const [free, rate] = snapshot;
      const pred = predictAt(model, day.weekday, cp, free, null, rate);
      const calibrated = day.weekday !== 5 && model.bands[i] !== null;
      rows.get(cp).push({ actual: day.fullMin, pred, calibrated });
    }
  }

  const reports = [];
  for (const [cp, samples] of rows) {
    const fillTotal = samples.length;
    if (fillTotal === 0) continue;
    const absErrs = [];
    const signedErrs = [];
    let fillHits = 0;
    let actualDays = 0;
    let intervalDays = 0;
    let calibratedDays = 0;
    let covered = 0;
    let brier = 0;
    let width = 0;
    for (const { actual, pred, calibrated } of samples) {
      const actualFilled = actual != null;
      actualDays += Number(actualFilled);
      brier += (pred.willFillProb - Number(actualFilled)) ** 2;
      const { p20FullMin, p80FullMin } = pred;
      if (actualFilled && p20FullMin !== null && p80FullMin !== null) {
        intervalDays++;
        calibratedDays += Number(calibrated);
        width += p80FullMin - p20FullMin;
        covered += Number(actual >= p20FullMin && actual <= p80FullMin);
      }
      if ((pred.willFillProb >= 0.5) === actualFilled) {
        fillHits++;
      }

      if (actualFilled && pred.predictedFullMin !== null) {
        const err = pred.predictedFullMin - actual;
        signedErrs.push(err);
        absErrs.push(Math.abs(err));
      }
    }

    const filledDays = absErrs.length;
    const maeMins =
      filledDays > 0 ? absErrs.reduce((a, b) => a + b, 0) / filledDays : 0.0;
    const biasMins =
      filledDays > 0 ? signedErrs.reduce((a, b) => a + b, 0) / filledDays : 0.0;
    const medaeMins = filledDays > 0 ? median(absErrs) : 0.0;
    const p90AbsErrMins = filledDays > 0 ? percentile(absErrs, 0.9) : 0.0;
    const fillAcc = fillHits / fillTotal;

    reports.push({
      checkpointLabel: formatMinOfDay(cp),
      sampleDays: fillTotal,
      filledDays,
      maeMins,
      medaeMins,
      biasMins,
      p90AbsErrMins,
      fillAcc,
      brierScore: brier / fillTotal,
      intervalDays,
      calibratedDays,
      intervalCoverage: intervalDays ? covered / intervalDays : null,
      meanWidthMins: intervalDays ? width / intervalDays : null,
      missingEtaRate: actualDays ? (actualDays - filledDays) / actualDays : null,
    });
  }

  return reports;
}

module.exports = {
  MODEL_NAME,
  TARGET_LOCATION,
  START_MIN,
  REF_START_IDX,
  REF_END_IDX,
  END_MIN,
  GRID_LEN,
  HISTORY_LOOKBACK_DAYS,
  HALF_LIFE_DAYS,
  BACKTEST_HISTORY_DAYS,
  BACKTEST_EVAL_DAYS,
  BACKTEST_MIN_TRAIN_DAYS,
  BACKTEST_CHECKPOINTS,
  dowGroup,
  median,
  weightedQuantile,
  percentile,
  interpolateGrid,
  buildDayCurvesFromDocs,
  trainModel,
  predictAt,
  createLiveTracker,
  runCausalBacktest,
};
