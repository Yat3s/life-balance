const http = require('http');
const https = require('https');

const UPSTREAM_HTTPS_URL = 'https://ms.suzhouparking.kingfaster.com.cn/ParkingSpaceApi/GetData';
const UPSTREAM_HTTP_URL = 'http://ms.suzhouparking.kingfaster.com.cn/ParkingSpaceApi/GetData';
const DEFAULT_TIMEOUT_MS = 8000;

function locationForAreaCode(areaCode) {
  switch (Number(areaCode)) {
    case 12:
      return 'b25';
    case 2:
      return 'zhongmeng';
    case 4:
    case 18:
      return 'b3';
    case 6:
    case 19:
      return 'b5';
    default:
      return null;
  }
}

function requestJson(url, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https://') ? https : http;
    const req = client.get(url, { timeout: timeoutMs }, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        reject(new Error(`Upstream HTTP ${res.statusCode}`));
        return;
      }
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve(JSON.parse(text));
        } catch (err) {
          reject(new Error(`Invalid upstream JSON: ${err.message}`));
        }
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error(`Upstream request timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
  });
}

function isTlsError(err) {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || '');
  return (
    code.startsWith('UNABLE_TO_VERIFY') ||
    code.startsWith('CERT_') ||
    code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    /certificate|tls|ssl/i.test(msg)
  );
}

function parseUpstreamPayload(payload) {
  if (!payload || payload.success !== true || !Array.isArray(payload.msparkingData)) {
    throw new Error('Upstream returned unsuccessful or malformed payload');
  }

  const areas = [];
  const spaces = {
    b25: null,
    zhongmeng: null,
    b3: null,
    b5: null,
  };

  for (const item of payload.msparkingData) {
    if (!item || typeof item !== 'object') continue;
    const areaCode = Number(item.areaCode);
    const freeSpaces = Number(item.areaFreeSpaceNum);
    if (!Number.isInteger(areaCode) || !Number.isFinite(freeSpaces)) continue;
    const clamped = Math.max(0, Math.round(freeSpaces));
    const key = locationForAreaCode(areaCode);
    areas.push({ areaCode, freeSpaces: clamped, key });
    if (key) {
      spaces[key] = clamped;
    }
  }

  if (!Number.isInteger(spaces.b25) || !Number.isInteger(spaces.zhongmeng)) {
    throw new Error('Upstream payload missing required B25 or Zhongmeng counts');
  }

  return {
    areas,
    spaces,
    rawDate: typeof payload.date === 'string' ? payload.date : null,
  };
}

function updateLastNonZeroCache(prevCache, areas) {
  const next = {};
  const activeCodes = new Set(areas.map((a) => String(a.areaCode)));

  if (prevCache && typeof prevCache === 'object') {
    for (const code of Object.keys(prevCache)) {
      if (activeCodes.has(code) && Number.isInteger(prevCache[code]) && prevCache[code] > 0) {
        next[code] = prevCache[code];
      }
    }
  }

  for (const area of areas) {
    if (area.freeSpaces > 0) {
      next[String(area.areaCode)] = area.freeSpaces;
    }
  }

  return next;
}

function spacesFromNonZeroCache(cache) {
  if (!cache || typeof cache !== 'object') return null;
  const spaces = {
    b25: null,
    zhongmeng: null,
    b3: null,
    b5: null,
  };

  for (const code of Object.keys(cache)) {
    const val = Number(cache[code]);
    if (!Number.isInteger(val) || val < 0) continue;
    const key = locationForAreaCode(Number(code));
    if (key) {
      spaces[key] = val;
    }
  }

  if (!Number.isInteger(spaces.b25) || !Number.isInteger(spaces.zhongmeng)) {
    return null;
  }
  return spaces;
}

async function fetchUpstreamParking(options = {}) {
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const requester = options.requestJson || requestJson;
  const httpsUrl = options.httpsUrl || UPSTREAM_HTTPS_URL;
  const httpUrl = options.httpUrl || UPSTREAM_HTTP_URL;

  let payload;
  try {
    payload = await requester(httpsUrl, timeoutMs);
  } catch (err) {
    if (!isTlsError(err) || !httpUrl) {
      throw err;
    }
    payload = await requester(httpUrl, timeoutMs);
  }
  return parseUpstreamPayload(payload);
}

module.exports = {
  UPSTREAM_HTTPS_URL,
  UPSTREAM_HTTP_URL,
  DEFAULT_TIMEOUT_MS,
  locationForAreaCode,
  parseUpstreamPayload,
  updateLastNonZeroCache,
  spacesFromNonZeroCache,
  fetchUpstreamParking,
  isTlsError,
};
