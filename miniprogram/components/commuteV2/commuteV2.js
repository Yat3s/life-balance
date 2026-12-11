import { getWeekdayIndexStr } from "../../common/util";
import {
  navigateToBusInfo,
  navigationToAppConfigWebView,
} from "../../pages/router";
import {
  fetchLastWeekParkingFullTime,
  fetchParkingStatus,
} from "../../repository/dashboardRepo";

const EMPTY_COLOR = "#3679EE";
const BUSY_COLOR = "#FF593B";
const SPACES_PER_INDICATOR = 45;
const MIN_INDICATOR_DISPLAY_USED_PERCENT = 97;
const SMALL_GARAGE_LOW_THRESHOLD = 3;
const B25_ALTERNATIVE_HIGHLIGHT_THRESHOLD = 50;
const PARKING_CACHE_KEY = "parking-space:last-known:v1";

const SMALL_GARAGE_CONFIG = [
  { key: "b3", label: "B3 小地库", shortLabel: "B3", maxSpaces: 20 },
  { key: "b5", label: "B5 小地库", shortLabel: "B5", maxSpaces: 20 },
];

function unwrapParkingResponse(response) {
  if (!response || typeof response !== "object") {
    throw new Error("Invalid parking response");
  }
  if (Object.prototype.hasOwnProperty.call(response, "code")) {
    if (response.code !== 0 || !response.data) {
      throw new Error(response.message || "Parking service error");
    }
    return response.data;
  }
  return response;
}

function parseOptionalCount(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0) return null;
  return num;
}

function formatHHmm(timestamp) {
  const date =
    timestamp !== null && timestamp !== undefined && Number.isFinite(Number(timestamp))
      ? new Date(Number(timestamp))
      : new Date();
  if (Number.isNaN(date.getTime())) return "";
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function buildPredictionView(prediction) {
  const empty = {
    tone: "",
    headline: "",
    detail: "",
    fullText: "",
    probPercent: null,
  };
  if (!prediction || typeof prediction !== "object") return empty;

  if (prediction.status === "full" || prediction.isFull) {
    const fullText = prediction.predictedFullTime
      ? `今日 B25 已于 ${prediction.predictedFullTime} 停满`
      : "今日 B25 已停满";
    return {
      tone: "full",
      headline: prediction.predictedFullTime
        ? `B25 已于 ${prediction.predictedFullTime} 停满`
        : "今日 B25 已停满",
      detail: "",
      fullText,
      probPercent: 100,
    };
  }

  if (prediction.status !== "active") return empty;

  const prob = Number(prediction.willFillProb);
  const probPercent = Number.isFinite(prob) ? Math.round(prob * 100) : null;

  if (Number.isFinite(prob) && prob < 0.5) {
    const detailParts = [`停满概率 ${probPercent}%`];
    if (prediction.predictedFullTime) {
      detailParts.push(`若满约 ${prediction.predictedFullTime}`);
    }
    const fullText = prediction.predictedFullTime
      ? `预计今日 B25 车位充足（停满概率 ${probPercent}%，若满约 ${prediction.predictedFullTime}）`
      : `预计今日 B25 车位充足（停满概率 ${probPercent}%）`;
    return {
      tone: "ok",
      headline: "B25 今日车位充足",
      detail: detailParts.join(" · "),
      fullText,
      probPercent,
    };
  }

  if (prediction.predictedFullTime) {
    const textDetails = [];
    const compactDetails = [];
    if (Number.isFinite(Number(prediction.remainingMins))) {
      const mins = Math.max(0, Math.round(Number(prediction.remainingMins)));
      textDetails.push(`约剩 ${mins} 分钟`);
      compactDetails.push(`剩 ${mins} 分`);
    }
    if (prediction.p20FullTime && prediction.p80FullTime) {
      textDetails.push(`区间 ${prediction.p20FullTime}–${prediction.p80FullTime}`);
      compactDetails.push(`${prediction.p20FullTime}–${prediction.p80FullTime}`);
    }
    const fullText = textDetails.length
      ? `预计 B25 ${prediction.predictedFullTime} 停满（${textDetails.join("，")}）`
      : `预计 B25 ${prediction.predictedFullTime} 停满`;
    return {
      tone: "warn",
      headline: `预计 B25 ${prediction.predictedFullTime} 停满`,
      detail: compactDetails.join(" · "),
      fullText,
      probPercent,
    };
  }

  return empty;
}

function getSpaceStatusLevel(remaining, remainingPercent) {
  if (remaining === 0 || remainingPercent <= 10) return "low";
  if (remainingPercent <= 25) return "warn";
  return "ok";
}

Component({
  options: {
    addGlobalClass: true,
  },
  data: {
    parkingConfig: {
      b25: { maxSpaces: 508 },
      zhongmeng: { maxSpaces: 205 },
    },
    loadingParkingSpace: true,
    hasParkingData: false,
    parkingInitialized: false,
    hasSmallGarageData: false,
    smallGarages: [],
    predictionText: "",
    predictionBanner: {
      tone: "",
      headline: "",
      detail: "",
      probPercent: null,
    },
    updatedAtText: "",
    highlightAlternative: false,
    parkingSpace: {
      b25: {
        remaining: 508,
        usedPercent: 0,
        remainingPercent: 100,
        statusLevel: "ok",
        initialColor: EMPTY_COLOR,
        finalColor: EMPTY_COLOR,
        remainingIndicatorCount: 0,
        indicators: [],
      },
      zhongmeng: {
        remaining: 205,
        usedPercent: 0,
        remainingPercent: 100,
        statusLevel: "ok",
        initialColor: EMPTY_COLOR,
        finalColor: EMPTY_COLOR,
        remainingIndicatorCount: 0,
        indicators: [],
      },
    },
  },

  lifetimes: {
    attached() {
      this._parkingDetached = false;
      this._parkingRequestId = 0;
      this.initIndicators();
      this.restoreParkingCache();
      this.fetchParkingData();
      this.fetchParkingSpacePredictionData();
    },
    detached() {
      this._parkingDetached = true;
    },
  },

  methods: {
    restoreParkingCache() {
      try {
        const cached = wx.getStorageSync(PARKING_CACHE_KEY);
        if (cached) {
          const parkingSpace = this.buildParkingData(cached);
          const smallGarages = this.buildSmallGarages(cached);
          this.setData({
            parkingSpace,
            hasParkingData: true,
            smallGarages,
            hasSmallGarageData: smallGarages.length > 0,
            highlightAlternative:
              parkingSpace.b25.remaining <= B25_ALTERNATIVE_HIGHLIGHT_THRESHOLD,
          });
        }
      } catch (error) {
        console.error("Failed to restore parking spaces:", error);
      }
      // Mount the reels only after restoring the starting value, avoiding a capacity flash.
      this.setData({ parkingInitialized: true });
    },

    buildSmallGarages(parkingSpaceData) {
      const items = [];
      SMALL_GARAGE_CONFIG.forEach((cfg) => {
        const remaining = parseOptionalCount(parkingSpaceData?.[cfg.key]);
        if (remaining !== null) {
          items.push({
            key: cfg.key,
            label: cfg.label,
            shortLabel: cfg.shortLabel,
            maxSpaces: cfg.maxSpaces,
            remaining,
            isLow: remaining <= SMALL_GARAGE_LOW_THRESHOLD,
          });
        }
      });
      return items;
    },

    buildParkingData(parkingSpaceData) {
      const updatedParkingData = {};
      Object.keys(this.data.parkingConfig).forEach((key) => {
        const maxSpaces = this.data.parkingConfig[key].maxSpaces;
        const indicatorCount = this.data.parkingSpace[key].indicatorCount;
        const rawRemaining = parkingSpaceData?.[key];
        const remaining = Number(rawRemaining);
        if (
          rawRemaining === null || rawRemaining === undefined || rawRemaining === "" ||
          !Number.isInteger(remaining) || remaining < 0
        ) {
          throw new Error("Invalid parking count");
        }
        const used = maxSpaces - remaining;
        const usedPercent =
          Math.floor((used / maxSpaces) * 100) >=
            MIN_INDICATOR_DISPLAY_USED_PERCENT &&
          Math.floor((used / maxSpaces) * 100) < 100
            ? MIN_INDICATOR_DISPLAY_USED_PERCENT
            : Math.floor((used / maxSpaces) * 100);
        const remainingPercent = Math.min(
          100,
          Math.max(0, Math.floor((remaining / maxSpaces) * 100))
        );

        updatedParkingData[key] = {
          remaining,
          used,
          usedPercent,
          remainingPercent,
          statusLevel: getSpaceStatusLevel(remaining, remainingPercent),
          initialColor: EMPTY_COLOR,
          finalColor: usedPercent >= 90 ? BUSY_COLOR : EMPTY_COLOR,
          indicatorCount,
        };
      });
      return updatedParkingData;
    },

    initIndicators() {
      const { parkingConfig } = this.data;
      const b25IndicatorCount = Math.round(
        parkingConfig.b25.maxSpaces / SPACES_PER_INDICATOR
      );
      const zhongmengIndicatorCount = Math.round(
        parkingConfig.zhongmeng.maxSpaces / SPACES_PER_INDICATOR
      );
      this.setData({
        "parkingSpace.b25.indicatorCount": b25IndicatorCount,
        "parkingSpace.zhongmeng.indicatorCount": zhongmengIndicatorCount,
      });
    },
    refresh() {
      this.initIndicators();
      this.setData({
        loadingParkingSpace: true,
      });
      this.fetchParkingData();
    },

    toShuttleBusDetail() {
      navigateToBusInfo();
    },

    toParkingTip() {
      navigationToAppConfigWebView("parkingTip");
    },

    toShuttleTip() {
      navigationToAppConfigWebView("shuttleTip");
    },

    fetchParkingSpacePredictionData() {
      fetchLastWeekParkingFullTime().then((res) => {
        if (this._parkingDetached) return;
        let lastParkingFullTimeStr = "";
        let dayStrPrefix = "上周" + getWeekdayIndexStr(new Date());
        if (res) {
          const lastParkingFullTime = new Date(res).hhmm();
          lastParkingFullTimeStr = `${dayStrPrefix} B25 停满时间：${lastParkingFullTime}`;
        } else {
          lastParkingFullTimeStr = `${dayStrPrefix} B25 车位充足`;
        }
        this.setData({
          lastParkingFullTimeStr,
        });
      });
    },

    fetchParkingData() {
      const requestId = ++this._parkingRequestId;
      return fetchParkingStatus().then((response) => {
        if (this._parkingDetached || requestId !== this._parkingRequestId) return;
        const parkingSpaceData = unwrapParkingResponse(response);
        const updatedParkingData = this.buildParkingData(parkingSpaceData);
        const smallGarages = this.buildSmallGarages(parkingSpaceData);
        const predictionView = buildPredictionView(parkingSpaceData.prediction);
        const updatedAtText = formatHHmm(parkingSpaceData.updatedAt);
        const highlightAlternative =
          updatedParkingData.b25.remaining <= B25_ALTERNATIVE_HIGHLIGHT_THRESHOLD ||
          predictionView.tone === "warn" ||
          predictionView.tone === "full";

        this.setData({
          parkingSpace: updatedParkingData,
          smallGarages,
          hasSmallGarageData: smallGarages.length > 0,
          predictionText: predictionView.fullText,
          predictionBanner: {
            tone: predictionView.tone,
            headline: predictionView.headline,
            detail: predictionView.detail,
            probPercent: predictionView.probPercent,
          },
          updatedAtText,
          highlightAlternative,
          loadingParkingSpace: false,
          hasParkingData: true,
        });
        try {
          const cachePayload = {
            b25: updatedParkingData.b25.remaining,
            zhongmeng: updatedParkingData.zhongmeng.remaining,
          };
          smallGarages.forEach((item) => {
            cachePayload[item.key] = item.remaining;
          });
          wx.setStorageSync(PARKING_CACHE_KEY, cachePayload);
        } catch (error) {
          console.error("Failed to cache parking spaces:", error);
        }
      }).catch((error) => {
        if (this._parkingDetached || requestId !== this._parkingRequestId) return;
        console.error("Failed to fetch parking spaces:", error);
        this.setData({ loadingParkingSpace: false });
      });
    },
  },
});
