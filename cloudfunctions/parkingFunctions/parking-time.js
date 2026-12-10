const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function pad2(n) {
  return String(n).padStart(2, '0');
}

function getShanghaiParts(ms = Date.now()) {
  const shifted = new Date(ms + SHANGHAI_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();
  const second = shifted.getUTCSeconds();
  const jsDay = shifted.getUTCDay(); // 0=Sun..6=Sat
  const weekday = jsDay === 0 ? 7 : jsDay; // 1=Mon..7=Sun
  const dateStr = `${year}-${pad2(month)}-${pad2(day)}`;
  return {
    ms,
    epochSecs: Math.floor(ms / 1000),
    year,
    month,
    day,
    dateStr,
    weekday,
    hour,
    minute,
    second,
    minOfDay: hour * 60 + minute,
  };
}

function dateStrToDayNumber(dateStr) {
  const parts = String(dateStr).split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isInteger(n))) {
    return NaN;
  }
  return Math.floor(Date.UTC(parts[0], parts[1] - 1, parts[2]) / DAY_MS);
}

function diffDays(refDateStr, dateStr) {
  return dateStrToDayNumber(refDateStr) - dateStrToDayNumber(dateStr);
}

function addDays(dateStr, deltaDays) {
  const dayNum = dateStrToDayNumber(dateStr);
  if (!Number.isFinite(dayNum)) return dateStr;
  const d = new Date((dayNum + deltaDays) * DAY_MS);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function weekdayFromDateStr(dateStr) {
  const parts = String(dateStr).split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isInteger(n))) {
    return 0;
  }
  const jsDay = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2])).getUTCDay();
  return jsDay === 0 ? 7 : jsDay;
}

function shanghaiMidnightMs(dateStr) {
  const dayNum = dateStrToDayNumber(dateStr);
  if (!Number.isFinite(dayNum)) return NaN;
  return dayNum * DAY_MS - SHANGHAI_OFFSET_MS;
}

function isWeekday(weekday) {
  return weekday >= 1 && weekday <= 5;
}

function isInMaintenanceWindow(hour, minute) {
  return (hour === 23 && minute >= 50) || (hour === 0 && minute < 20);
}

function formatMinOfDay(min) {
  if (!Number.isFinite(min)) return null;
  const total = Math.max(0, Math.round(min));
  const h = Math.floor(total / 60) % 24;
  const m = total % 60;
  return `${pad2(h)}:${pad2(m)}`;
}

module.exports = {
  SHANGHAI_OFFSET_MS,
  DAY_MS,
  getShanghaiParts,
  dateStrToDayNumber,
  diffDays,
  addDays,
  weekdayFromDateStr,
  shanghaiMidnightMs,
  isWeekday,
  isInMaintenanceWindow,
  formatMinOfDay,
};
