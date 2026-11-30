/* Shared local-time formatting for every desktop page.
 *
 * Host timestamps arrive as RFC 3339 strings (usually UTC, "…Z") or epoch numbers.
 * Never slice the raw string for display: "2026-11-21T20:06" is not the user's local
 * time. Every list, tooltip and detail view formats through this module so the same
 * record shows the same time on the home page, the sidebar and the task center.
 */
(function (root) {
  "use strict";

  const pad = (value) => String(value).padStart(2, "0");

  function toDate(value) {
    if (value == null || value === "") return null;
    if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
    const numeric = typeof value === "number" || (typeof value === "string" && /^\d+(\.\d+)?$/.test(value.trim()));
    if (numeric) {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) return null;
      // Epoch seconds (10 digits) and milliseconds (13 digits) both occur in host payloads.
      const date = new Date(n < 1e11 ? n * 1000 : n);
      return Number.isFinite(date.getTime()) ? date : null;
    }
    const date = new Date(String(value).trim());
    return Number.isFinite(date.getTime()) ? date : null;
  }

  function sameDay(a, b) {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  }

  function clock(date, seconds) {
    return pad(date.getHours()) + ":" + pad(date.getMinutes()) + (seconds ? ":" + pad(date.getSeconds()) : "");
  }

  /** Full local timestamp for tooltips and detail rows: 2026/11/22 04:06:15. */
  function full(value) {
    const date = toDate(value);
    if (!date) return "";
    return date.getFullYear() + "/" + pad(date.getMonth() + 1) + "/" + pad(date.getDate()) + " " + clock(date, true);
  }

  /** Compact local time for list rows: 04:06 · 昨天 20:06 · 11月21日 20:06 · 2025年3月2日. */
  function short(value, now) {
    const date = toDate(value);
    if (!date) return "";
    const ref = toDate(now) || new Date();
    if (sameDay(date, ref)) return clock(date);
    const yesterday = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() - 1);
    if (sameDay(date, yesterday)) return "昨天 " + clock(date);
    if (date.getFullYear() === ref.getFullYear()) return (date.getMonth() + 1) + "月" + date.getDate() + "日 " + clock(date);
    return date.getFullYear() + "年" + (date.getMonth() + 1) + "月" + date.getDate() + "日";
  }

  /** Relative wording for recent progress; falls back to short() after a day. */
  function relative(value, now) {
    const date = toDate(value);
    if (!date) return "";
    const ref = toDate(now) || new Date();
    const seconds = Math.round((ref.getTime() - date.getTime()) / 1000);
    if (seconds < -60) return short(date, ref);
    if (seconds < 45) return "刚刚";
    if (seconds < 3600) return Math.max(1, Math.round(seconds / 60)) + " 分钟前";
    if (seconds < 6 * 3600 && sameDay(date, ref)) return Math.round(seconds / 3600) + " 小时前";
    return short(date, ref);
  }

  function format(value, style, now) {
    if (style === "full") return full(value);
    if (style === "relative") return relative(value, now);
    if (style === "clock") { const date = toDate(value); return date ? clock(date) : ""; }
    return short(value, now);
  }

  /** ISO string for <time datetime>, or "" when the value is not a valid time. */
  function iso(value) {
    const date = toDate(value);
    return date ? date.toISOString() : "";
  }

  const api = Object.freeze({ toDate, format, full, short, relative, iso });
  root.OwoLocalTime = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
