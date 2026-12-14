const {
  getShanghaiParts,
  addDays,
  shanghaiMidnightMs,
  isWeekday,
  isInMaintenanceWindow,
  formatMinOfDay,
} = require('./parking-time');
const {
  fetchUpstreamParking,
  updateLastNonZeroCache,
  spacesFromNonZeroCache,
} = require('./parking-upstream');
const {
  START_MIN,
  REF_START_IDX,
  END_MIN,
  HISTORY_LOOKBACK_DAYS,
  BACKTEST_HISTORY_DAYS,
  BACKTEST_EVAL_DAYS,
  buildDayCurvesFromDocs,
  trainModel,
  predictAt,
  createLiveTracker,
  runCausalBacktest,
} = require('./parking-predictor');

const CURVES_COLLECTION = 'parking-curves';
const STATE_COLLECTION = 'parking-state';
const LEGACY_FULL_COLLECTION = 'parking-full';

const DOC_LIVE_SNAPSHOT = 'live_snapshot';
const DOC_MODEL_B25 = 'model_b25';
const DOC_BACKTEST_B25 = 'backtest_b25';

const CACHE_TTL_MS = 60 * 1000;
const MAX_STALE_AGE_MS = 24 * 60 * 60 * 1000;

function formatPredictionOutput(rawPred, model, status) {
  if (!rawPred) {
    return {
      status,
      modelBuiltDate: model ? model.builtDate : null,
      totalWorkdays: model ? model.totalWorkdays : 0,
      willFillProb: null,
      isFull: false,
      predictedFullMin: null,
      predictedFullTime: null,
      p20FullMin: null,
      p20FullTime: null,
      p80FullMin: null,
      p80FullTime: null,
      remainingMins: null,
      smoothedFree: null,
    };
  }
  return {
    status: rawPred.isFull ? 'full' : status,
    modelBuiltDate: model ? model.builtDate : null,
    totalWorkdays: model ? model.totalWorkdays : 0,
    willFillProb: Number(rawPred.willFillProb.toFixed(4)),
    isFull: Boolean(rawPred.isFull),
    predictedFullMin:
      rawPred.predictedFullMin === null ? null : Number(rawPred.predictedFullMin.toFixed(2)),
    predictedFullTime: formatMinOfDay(rawPred.predictedFullMin),
    p20FullMin: rawPred.p20FullMin === null ? null : Number(rawPred.p20FullMin.toFixed(2)),
    p20FullTime: formatMinOfDay(rawPred.p20FullMin),
    p80FullMin: rawPred.p80FullMin === null ? null : Number(rawPred.p80FullMin.toFixed(2)),
    p80FullTime: formatMinOfDay(rawPred.p80FullMin),
    remainingMins:
      rawPred.remainingMins === null ? null : Number(rawPred.remainingMins.toFixed(1)),
    smoothedFree: Number(rawPred.smoothedFree.toFixed(1)),
  };
}

function createParkingService({
  db,
  fetchUpstream = fetchUpstreamParking,
  now = () => Date.now(),
  logger = console,
}) {
  const _ = db.command;
  let cachedModel = null;
  const pendingRefreshes = new Map();

  async function getDoc(collection, id) {
    try {
      const res = await db.collection(collection).doc(id).get();
      return res && res.data ? res.data : null;
    } catch (err) {
      return null;
    }
  }

  async function setDoc(collection, id, data) {
    await db.collection(collection).doc(id).set({ data });
  }

  async function loadModel(todayDateStr) {
    if (cachedModel && cachedModel.builtDate === todayDateStr) {
      return cachedModel;
    }
    const doc = await getDoc(STATE_COLLECTION, DOC_MODEL_B25);
    if (doc && Array.isArray(doc.groups) && doc.groups.length === 3) {
      cachedModel = doc;
      return doc;
    }
    return null;
  }

  async function recordSlot(shParts, b25Free) {
    const slotIdx = shParts.minOfDay - START_MIN;
    if (!isWeekday(shParts.weekday) || slotIdx < 0 || shParts.minOfDay > END_MIN) {
      return;
    }
    const existing = await getDoc(CURVES_COLLECTION, shParts.dateStr);
    const slotKey = String(slotIdx);
    if (!existing) {
      await setDoc(CURVES_COLLECTION, shParts.dateStr, {
        date: shParts.dateStr,
        weekday: shParts.weekday,
        slots: { [slotKey]: b25Free },
        samples: { [shParts.ms]: b25Free },
        updatedAt: shParts.ms,
      });
      return;
    }
    const prevVal = existing.slots && existing.slots[slotKey];
    const nextVal = Number.isFinite(prevVal) ? Math.min(prevVal, b25Free) : b25Free;
    await db
      .collection(CURVES_COLLECTION)
      .doc(shParts.dateStr)
      .update({
        data: {
          [`slots.${slotKey}`]: nextVal,
          [`samples.${shParts.ms}`]: b25Free,
          updatedAt: shParts.ms,
        },
      });
  }

  async function syncLegacyParkingFull(shParts, b25Free) {
    if (!isWeekday(shParts.weekday) || shParts.hour < 7 || shParts.hour > 13) {
      return;
    }
    if (b25Free > 20) return;

    const todayTs = shanghaiMidnightMs(shParts.dateStr);
    if (!Number.isFinite(todayTs)) return;

    try {
      const res = await db
        .collection(LEGACY_FULL_COLLECTION)
        .where({ date: todayTs })
        .limit(1)
        .get();
      const existing = res && Array.isArray(res.data) ? res.data[0] : null;
      const fullTs = b25Free <= 3 ? shParts.ms : null;
      const left10Ts = b25Free <= 10 ? shParts.ms : null;
      const left20Ts = b25Free <= 20 ? shParts.ms : null;

      if (!existing) {
        await db.collection(LEGACY_FULL_COLLECTION).add({
          data: {
            date: todayTs,
            full: fullTs,
            left_10: left10Ts,
            left_20: left20Ts,
          },
        });
        return;
      }

      const patch = {};
      if (!existing.full && fullTs) patch.full = fullTs;
      if (!existing.left_10 && left10Ts) patch.left_10 = left10Ts;
      if (!existing.left_20 && left20Ts) patch.left_20 = left20Ts;
      if (Object.keys(patch).length > 0 && existing._id) {
        await db.collection(LEGACY_FULL_COLLECTION).doc(existing._id).update({ data: patch });
      }
    } catch (err) {
      logger.error('Failed to sync legacy parking-full:', err.message || err);
    }
  }

  function buildResponseFromSnapshot(snapshot, { fromCache, stale }) {
    return {
      b25: snapshot.spaces.b25,
      zhongmeng: snapshot.spaces.zhongmeng,
      b3: snapshot.spaces.b3 === undefined ? null : snapshot.spaces.b3,
      b5: snapshot.spaces.b5 === undefined ? null : snapshot.spaces.b5,
      updatedAt: snapshot.updatedAt,
      fromCache,
      stale,
      maintenance: Boolean(snapshot.maintenance),
      prediction: snapshot.prediction || formatPredictionOutput(null, null, 'idle'),
    };
  }

  async function collectAndSave({ recordCurve = false } = {}) {
    const sh = getShanghaiParts(now());
    const prevSnapshot = await getDoc(STATE_COLLECTION, DOC_LIVE_SNAPSHOT);
    const inMaintenance = isInMaintenanceWindow(sh.hour, sh.minute);

    let spaces = null;
    let lastNonZero = (prevSnapshot && prevSnapshot.lastNonZero) || {};
    let maintenanceUsed = false;

    if (inMaintenance) {
      const cachedSpaces = spacesFromNonZeroCache(lastNonZero);
      if (cachedSpaces) {
        spaces = cachedSpaces;
        maintenanceUsed = true;
      }
    }

    if (!spaces) {
      const upstream = await fetchUpstream();
      spaces = upstream.spaces;
      lastNonZero = updateLastNonZeroCache(lastNonZero, upstream.areas);
    }

    if (recordCurve && !maintenanceUsed) {
      await recordSlot(sh, spaces.b25);
      await syncLegacyParkingFull(sh, spaces.b25);
    }

    const tracker = createLiveTracker(prevSnapshot ? prevSnapshot.tracker : null);
    let prediction = formatPredictionOutput(null, null, 'idle');

    const inPredictionWindow =
      isWeekday(sh.weekday) &&
      sh.minOfDay >= START_MIN + REF_START_IDX &&
      sh.minOfDay <= END_MIN;

    if (inPredictionWindow) {
      const smoothedFree = tracker.record(sh, spaces.b25);
      const obsRate = tracker.recentDropRatePerMin(sh.epochSecs);
      const model = await loadModel(sh.dateStr);
      if (!model) {
        prediction = formatPredictionOutput(null, null, 'warmup');
      } else {
        const rawPred = predictAt(
          model,
          sh.weekday,
          sh.minOfDay,
          smoothedFree,
          tracker.state.lockedFullMin,
          obsRate
        );
        prediction = formatPredictionOutput(rawPred, model, rawPred ? 'active' : 'idle');
      }
    } else if (
      prevSnapshot &&
      prevSnapshot.tracker &&
      prevSnapshot.tracker.activeDate === sh.dateStr &&
      prevSnapshot.prediction &&
      prevSnapshot.prediction.isFull
    ) {
      // Preserve today's locked full status after 12:30 until midnight
      prediction = prevSnapshot.prediction;
    }

    const nextSnapshot = {
      updatedAt: sh.ms,
      date: sh.dateStr,
      spaces,
      lastNonZero,
      maintenance: maintenanceUsed,
      tracker: tracker.toJSON(),
      prediction,
    };

    try {
      await setDoc(STATE_COLLECTION, DOC_LIVE_SNAPSHOT, nextSnapshot);
    } catch (err) {
      logger.error('Failed to persist live_snapshot:', err.message || err);
    }

    return nextSnapshot;
  }

  async function handleMorningCollect() {
    const snapshot = await collectAndSave({ recordCurve: true });
    return buildResponseFromSnapshot(snapshot, { fromCache: false, stale: false });
  }

  async function handleDailyTrain() {
    const sh = getShanghaiParts(now());
    const cutoffDate = addDays(sh.dateStr, -HISTORY_LOOKBACK_DAYS);
    const res = await db
      .collection(CURVES_COLLECTION)
      .where({ date: _.gte(cutoffDate) })
      .limit(100)
      .get();
    const docs = res && Array.isArray(res.data) ? res.data : [];
    const days = buildDayCurvesFromDocs(docs);
    const model = trainModel(days, sh.dateStr);

    if (model) {
      const stored = { ...model, updatedAt: sh.ms };
      await setDoc(STATE_COLLECTION, DOC_MODEL_B25, stored);
      cachedModel = stored;
    }

    // Keep the backtest warm-up window (best-effort).
    const pruneBefore = addDays(sh.dateStr, -BACKTEST_HISTORY_DAYS);
    try {
      await db
        .collection(CURVES_COLLECTION)
        .where({ date: _.lt(pruneBefore) })
        .remove();
    } catch (err) {
      logger.error('Failed to prune old parking-curves:', err.message || err);
    }

    return {
      builtDate: sh.dateStr,
      trained: Boolean(model),
      rawDocs: docs.length,
      validWorkdays: days.length,
      totalWorkdays: model ? model.totalWorkdays : 0,
      groupSamples: model ? model.groups.map((g) => g.sampleDays) : [0, 0, 0],
    };
  }

  async function handleDailyBacktest() {
    const sh = getShanghaiParts(now());
    const cutoffDate = addDays(sh.dateStr, -BACKTEST_HISTORY_DAYS);
    const res = await db
      .collection(CURVES_COLLECTION)
      .where({ date: _.gte(cutoffDate) })
      .limit(100)
      .get();
    const docs = res && Array.isArray(res.data) ? res.data : [];
    const days = buildDayCurvesFromDocs(docs.filter((doc) =>
      sh.minOfDay > END_MIN || doc.date < sh.dateStr));
    const reports = runCausalBacktest(days, BACKTEST_EVAL_DAYS);

    const payload = {
      date: sh.dateStr,
      updatedAt: sh.ms,
      validWorkdays: days.length,
      reports,
    };
    await setDoc(STATE_COLLECTION, DOC_BACKTEST_B25, payload);
    return payload;
  }

  async function handleGetParkingStatus() {
    const nowMs = now();
    const cached = await getDoc(STATE_COLLECTION, DOC_LIVE_SNAPSHOT);
    const hasUsableCache =
      cached &&
      cached.spaces &&
      Number.isInteger(cached.spaces.b25) &&
      Number.isInteger(cached.spaces.zhongmeng) &&
      Number.isFinite(cached.updatedAt) &&
      nowMs - cached.updatedAt >= 0 &&
      nowMs - cached.updatedAt <= MAX_STALE_AGE_MS;

    if (hasUsableCache && nowMs - cached.updatedAt < CACHE_TTL_MS) {
      return buildResponseFromSnapshot(cached, { fromCache: true, stale: false });
    }

    const key = 'live';
    if (!pendingRefreshes.has(key)) {
      const p = collectAndSave({ recordCurve: false }).finally(() => {
        pendingRefreshes.delete(key);
      });
      pendingRefreshes.set(key, p);
    }

    try {
      const fresh = await pendingRefreshes.get(key);
      return buildResponseFromSnapshot(fresh, { fromCache: false, stale: false });
    } catch (err) {
      logger.error('Failed to refresh parking status:', err.message || err);
      if (hasUsableCache) {
        return buildResponseFromSnapshot(cached, { fromCache: true, stale: true });
      }
      throw err;
    }
  }

  async function handleEvent(event = {}) {
    if (event && event.Type === 'Timer') {
      switch (event.TriggerName) {
        case 'morningCollectA':
        case 'morningCollectB':
          return { code: 0, message: 'success', data: await handleMorningCollect() };
        case 'dailyTrain':
          return { code: 0, message: 'success', data: await handleDailyTrain() };
        case 'dailyBacktest':
          return { code: 0, message: 'success', data: await handleDailyBacktest() };
        default:
          return { code: 0, message: 'success', data: await handleMorningCollect() };
      }
    }

    const action = (event && event.action) || 'getParkingStatus';
    switch (action) {
      case 'getParkingStatus':
        return { code: 0, message: 'success', data: await handleGetParkingStatus() };
      case 'collectNow':
        return { code: 0, message: 'success', data: await handleMorningCollect() };
      case 'trainModel':
        return { code: 0, message: 'success', data: await handleDailyTrain() };
      case 'runBacktest':
        return { code: 0, message: 'success', data: await handleDailyBacktest() };
      default:
        return { code: -1, message: `Unknown action: ${action}`, data: null };
    }
  }

  return {
    handleMorningCollect,
    handleDailyTrain,
    handleDailyBacktest,
    handleGetParkingStatus,
    handleEvent,
  };
}

module.exports = {
  CURVES_COLLECTION,
  STATE_COLLECTION,
  LEGACY_FULL_COLLECTION,
  DOC_LIVE_SNAPSHOT,
  DOC_MODEL_B25,
  DOC_BACKTEST_B25,
  CACHE_TTL_MS,
  MAX_STALE_AGE_MS,
  createParkingService,
};
