const assert = require('node:assert/strict');
const test = require('node:test');

const {
  locationForAreaCode,
  parseUpstreamPayload,
  updateLastNonZeroCache,
  spacesFromNonZeroCache,
  fetchUpstreamParking,
} = require('../cloudfunctions/parkingFunctions/parking-upstream');
const {
  CURVES_COLLECTION,
  STATE_COLLECTION,
  LEGACY_FULL_COLLECTION,
  DOC_LIVE_SNAPSHOT,
  DOC_MODEL_B25,
  createParkingService,
} = require('../cloudfunctions/parkingFunctions/parking-service');
const { GRID_LEN, REF_START_IDX } = require('../cloudfunctions/parkingFunctions/parking-predictor');
const { addDays } = require('../cloudfunctions/parkingFunctions/parking-time');

function shanghaiMs(y, m, d, hh, mm, ss = 0) {
  return Date.UTC(y, m - 1, d, hh - 8, mm, ss);
}

function createFakeDb() {
  const store = new Map();
  let seq = 0;
  function getCol(name) {
    if (!store.has(name)) store.set(name, new Map());
    return store.get(name);
  }
  const command = {
    gte: (val) => ({ $gte: val }),
    lt: (val) => ({ $lt: val }),
  };

  function matchQuery(doc, query) {
    for (const [k, cond] of Object.entries(query)) {
      const v = doc[k];
      if (cond && typeof cond === 'object' && '$gte' in cond) {
        if (!(v >= cond.$gte)) return false;
      } else if (cond && typeof cond === 'object' && '$lt' in cond) {
        if (!(v < cond.$lt)) return false;
      } else if (v !== cond) {
        return false;
      }
    }
    return true;
  }

  function applyPatch(doc, patch) {
    for (const [k, v] of Object.entries(patch)) {
      if (k.includes('.')) {
        const parts = k.split('.');
        let cur = doc;
        for (let i = 0; i < parts.length - 1; i++) {
          if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
          cur = cur[parts[i]];
        }
        cur[parts[parts.length - 1]] = v;
      } else {
        doc[k] = v;
      }
    }
  }

  return {
    store,
    command,
    collection(name) {
      const col = getCol(name);
      return {
        doc(id) {
          return {
            async get() {
              if (!col.has(id)) throw new Error(`Not found: ${name}/${id}`);
              return { data: JSON.parse(JSON.stringify(col.get(id))) };
            },
            async set({ data }) {
              col.set(id, { _id: id, ...JSON.parse(JSON.stringify(data)) });
              return { stats: { updated: 1 } };
            },
            async update({ data }) {
              const cur = col.get(id);
              if (!cur) throw new Error(`Not found: ${name}/${id}`);
              applyPatch(cur, JSON.parse(JSON.stringify(data)));
              return { stats: { updated: 1 } };
            },
          };
        },
        async add({ data }) {
          const id = `auto_${++seq}`;
          col.set(id, { _id: id, ...JSON.parse(JSON.stringify(data)) });
          return { _id: id };
        },
        where(query) {
          let lim = 100;
          const builder = {
            limit(n) {
              lim = n;
              return builder;
            },
            async get() {
              const matched = [];
              for (const doc of col.values()) {
                if (matchQuery(doc, query)) matched.push(JSON.parse(JSON.stringify(doc)));
              }
              return { data: matched.slice(0, lim) };
            },
            async remove() {
              let removed = 0;
              for (const [id, doc] of [...col.entries()]) {
                if (matchQuery(doc, query)) {
                  col.delete(id);
                  removed++;
                }
              }
              return { stats: { removed } };
            },
          };
          return builder;
        },
      };
    },
  };
}

test('upstream parser maps B25, Zhongmeng, B3 and B5 (including legacy codes)', () => {
  assert.equal(locationForAreaCode(12), 'b25');
  assert.equal(locationForAreaCode(2), 'zhongmeng');
  assert.equal(locationForAreaCode(4), 'b3');
  assert.equal(locationForAreaCode(18), 'b3');
  assert.equal(locationForAreaCode(6), 'b5');
  assert.equal(locationForAreaCode(19), 'b5');

  const parsed = parseUpstreamPayload({
    success: true,
    msparkingData: [
      { type: 1, areaCode: 12, areaFreeSpaceNum: 42 },
      { type: 3, areaCode: 2, areaFreeSpaceNum: 47 },
      { type: 5, areaCode: 18, areaFreeSpaceNum: 15 },
      { type: 5, areaCode: 19, areaFreeSpaceNum: 13 },
    ],
    date: '2026.12.10    星期四',
  });
  assert.deepEqual(parsed.spaces, { b25: 42, zhongmeng: 47, b3: 15, b5: 13 });
});

test('non-zero cache drops retired codes and retains last non-zero for maintenance window', () => {
  const c1 = updateLastNonZeroCache({}, [
    { areaCode: 12, freeSpaces: 30 },
    { areaCode: 4, freeSpaces: 8 },
    { areaCode: 6, freeSpaces: 10 },
  ]);
  const c2 = updateLastNonZeroCache(c1, [
    { areaCode: 12, freeSpaces: 0 },
    { areaCode: 2, freeSpaces: 50 },
    { areaCode: 18, freeSpaces: 17 },
    { areaCode: 19, freeSpaces: 14 },
  ]);
  assert.deepEqual(Object.keys(c2).sort(), ['12', '18', '19', '2']);
  assert.equal(c2['12'], 30);
  assert.deepEqual(spacesFromNonZeroCache(c2), { b25: 30, zhongmeng: 50, b3: 17, b5: 14 });
});

test('fetchUpstreamParking falls back to HTTP only on TLS errors', async () => {
  const urls = [];
  const res = await fetchUpstreamParking({
    requestJson: async (url) => {
      urls.push(url);
      if (url.startsWith('https://')) {
        const err = new Error('unable to verify the first certificate');
        err.code = 'UNABLE_TO_VERIFY_LEAF_SIGNATURE';
        throw err;
      }
      return {
        success: true,
        msparkingData: [
          { areaCode: 12, areaFreeSpaceNum: 100 },
          { areaCode: 2, areaFreeSpaceNum: 80 },
        ],
      };
    },
  });
  assert.equal(urls.length, 2);
  assert.ok(urls[0].startsWith('https://'));
  assert.ok(urls[1].startsWith('http://'));
  assert.equal(res.spaces.b25, 100);
});

test('service caches live snapshot for 60s, coalesces concurrent fetches, and degrades to stale cache', async () => {
  const db = createFakeDb();
  let clock = shanghaiMs(2026, 12, 10, 15, 0, 0);
  let fetchCount = 0;
  let shouldFail = false;

  const service = createParkingService({
    db,
    now: () => clock,
    logger: { error() {} },
    fetchUpstream: async () => {
      fetchCount++;
      if (shouldFail) throw new Error('Upstream timeout');
      await new Promise((r) => setTimeout(r, 10));
      return {
        areas: [
          { areaCode: 12, freeSpaces: 120, key: 'b25' },
          { areaCode: 2, freeSpaces: 88, key: 'zhongmeng' },
          { areaCode: 18, freeSpaces: 16, key: 'b3' },
          { areaCode: 19, freeSpaces: 12, key: 'b5' },
        ],
        spaces: { b25: 120, zhongmeng: 88, b3: 16, b5: 12 },
      };
    },
  });

  // Two simultaneous requests share one upstream fetch
  const [r1, r2] = await Promise.all([
    service.handleGetParkingStatus(),
    service.handleGetParkingStatus(),
  ]);
  assert.equal(fetchCount, 1);
  assert.equal(r1.b25, 120);
  assert.equal(r2.b3, 16);
  assert.equal(r1.fromCache, false);

  // Within 60s, cached snapshot is returned without calling upstream
  clock += 30 * 1000;
  const r3 = await service.handleGetParkingStatus();
  assert.equal(fetchCount, 1);
  assert.equal(r3.fromCache, true);
  assert.equal(r3.stale, false);

  // After 60s, if upstream fails, stale cache is returned
  clock += 60 * 1000;
  shouldFail = true;
  const r4 = await service.handleGetParkingStatus();
  assert.equal(fetchCount, 2);
  assert.equal(r4.fromCache, true);
  assert.equal(r4.stale, true);
  assert.equal(r4.b25, 120);
});

test('seeded curves train model and morning timer produces live prediction + legacy parking-full', async () => {
  const db = createFakeDb();
  // Seed 10 historical Mondays into parking-curves (Plan B simulation)
  const baseDate = '2026-09-21';
  for (let w = 0; w < 10; w++) {
    const dt = addDays(baseDate, w * 7);
    const slots = {};
    for (let i = 0; i < GRID_LEN; i++) {
      slots[String(i)] = Math.max(0, Math.round(480 - 4 * Math.max(0, i - REF_START_IDX)));
    }
    await db.collection(CURVES_COLLECTION).doc(dt).set({
      data: { date: dt, weekday: 1, slots, updatedAt: shanghaiMs(2026, 12, 1, 12, 0) },
    });
  }

  let clock = shanghaiMs(2026, 12, 7, 6, 30, 0); // Monday 06:30
  let currentB25 = 100;
  const service = createParkingService({
    db,
    now: () => clock,
    logger: { error() {} },
    fetchUpstream: async () => ({
      areas: [
        { areaCode: 12, freeSpaces: currentB25, key: 'b25' },
        { areaCode: 2, freeSpaces: 60, key: 'zhongmeng' },
        { areaCode: 18, freeSpaces: 14, key: 'b3' },
        { areaCode: 19, freeSpaces: 11, key: 'b5' },
      ],
      spaces: { b25: currentB25, zhongmeng: 60, b3: 14, b5: 11 },
    }),
  });

  // Trigger dailyTrain at 06:30
  const trainRes = await service.handleEvent({ Type: 'Timer', TriggerName: 'dailyTrain' });
  assert.equal(trainRes.code, 0);
  assert.equal(trainRes.data.trained, true);
  assert.ok(db.store.get(STATE_COLLECTION).has(DOC_MODEL_B25));

  // Trigger morningCollectA at 09:00 with 100 spaces left
  clock = shanghaiMs(2026, 12, 7, 9, 0, 0);
  const colRes = await service.handleEvent({ Type: 'Timer', TriggerName: 'morningCollectA' });
  assert.equal(colRes.code, 0);
  assert.equal(colRes.data.prediction.status, 'active');
  assert.ok(colRes.data.prediction.willFillProb > 0.9);
  assert.ok(Math.abs(colRes.data.prediction.predictedFullMin - 565) <= 3);
  assert.ok(db.store.get(STATE_COLLECTION).has(DOC_LIVE_SNAPSHOT));

  const firstTick = clock;
  clock += 30000;
  currentB25 = 104;
  const secondTick = await service.handleEvent({ Type: 'Timer', TriggerName: 'morningCollectA' });
  assert.equal(secondTick.code, 0);
  const curveDoc = db.store.get(CURVES_COLLECTION).get('2026-12-07');
  assert.equal(curveDoc.slots['120'], 100);
  assert.deepEqual(curveDoc.samples, { [firstTick]: 100, [clock]: 104 });

  // Trigger again when B25 drops to 0 -> locks full time and syncs legacy parking-full
  clock = shanghaiMs(2026, 12, 7, 9, 25, 0);
  currentB25 = 0;
  const fullRes = await service.handleEvent({ Type: 'Timer', TriggerName: 'morningCollectA' });
  assert.equal(fullRes.data.prediction.status, 'full');
  assert.equal(fullRes.data.prediction.isFull, true);
  assert.equal(fullRes.data.prediction.predictedFullTime, '09:25');
  assert.equal(db.store.get(LEGACY_FULL_COLLECTION).size, 1);
});
