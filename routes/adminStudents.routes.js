"use strict";

/**
 * Phase 1 - bounded Admin student retrieval with literal search and filters.
 *
 * GET /api/v1/admin/students
 *
 * This is a NEW, additive endpoint. It deliberately does not touch
 * `/admin/users`: that route has fourteen live consumers with four different
 * response assumptions (context/issue-register.md section 5a), and changing it
 * is how the original truncation bug became invisible.
 *
 * Contract:
 *   - Admin-only. `verifyAdmin` already performs `verifyToken` and
 *     `requireVerifiedIdentity`, so it is used directly and the live account
 *     read happens exactly once.
 *   - The population is fixed server-side to `{ role: "user" }`. A client
 *     cannot widen it with `role`.
 *   - Bounded pagination: page >= 1, pageSize in ALLOWED_PAGE_SIZES (max 100).
 *     Nothing is silently clamped; bad input is a 400.
 *   - `search` is a literal, case-insensitive substring over name, email,
 *     transactionId and contactNo. Passport number is NOT searchable (DEC-021)
 *     even though it stays in the response for the details modal.
 *   - `status` is one of active | checked | completed (or all / omitted).
 *   - `accountState` is all | blocked | unblocked and reproduces the Admin
 *     table's JavaScript truthiness of `isDeleted`, not MongoDB `$toBool`.
 *   - ONE effective filter object is shared by the filtered count and the page
 *     query, so the two can never disagree.
 *   - The Router is created INSIDE the factory (P1-C correction): every mount
 *     gets its own handlers, so two applications in one process can neither
 *     accumulate duplicate routes nor answer through another app's injected
 *     collection.
 *   - Exact count, explicit inclusion projection, deterministic `_id: -1`
 *     order, server-side timeouts.
 *
 * GET /api/v1/admin/students/stats  (P1-D)
 *
 * Population-wide registration statistics for the two dashboard KPIs that the
 * dashboard currently derives from a truncated client-side list.
 *
 * Definitions are frozen by DEC-008 and are NOT renamed here (LUM-I03, Phase 6):
 *   - `totalStudents` is the exact `{ role: "user" }` count;
 *   - the daily/monthly figures count student REGISTRATIONS by effective
 *     registration date, despite "Booking Requests" in the UI label.
 *
 * The effective registration date reproduces the dashboard's own
 * `getCreatedDate()` rule: a truthy, parseable `createdAt` wins, otherwise the
 * identifier's embedded timestamp is used. That rule is evaluated in JavaScript
 * rather than as an aggregation because no aggregation operator can reproduce
 * JavaScript `Date` parsing or the `parseInt(hex.slice(0, 8), 16)` identifier
 * fallback without `$function`, which this project forbids. The cursor is
 * projected to two fields, streamed in bounded batches and bounded by
 * maxTimeMS: it never materialises the collection in memory and never returns a
 * student document. Full aggregation/index work belongs to Phase 3 (LUM-I09).
 */

const { Router } = require("express");
const { verifyAdmin } = require("../middleware/auth");

// The only page sizes the Admin UI can select (tableAdmin.tsx:636-640) plus
// two larger bounded steps for future UI work. Never a fixed single size.
const ALLOWED_PAGE_SIZES = Object.freeze([5, 10, 20, 30, 50, 100]);
const DEFAULT_PAGE_SIZE = 20;
const DEFAULT_PAGE = 1;

// Fixed server-side population. `role` is never read from the request.
const STUDENT_POPULATION = Object.freeze({ role: "user" });

// Explicit inclusion allowlist. Anything not listed here can never reach the
// browser, even if a user document grows a new field later.
const STUDENT_PROJECTION = Object.freeze({
  _id: 1,
  name: 1,
  email: 1,
  contactNo: 1,
  transactionId: 1,
  passportNumber: 1,
  status: 1,
  isDeleted: 1,
  createdAt: 1,
  mock: 1,
  totalMock: 1,
  mockType: 1,
  testType: 1,
  testSystem: 1,
  role: 1,
});

const COUNT_TIMEOUT_MS = 3000;
const LIST_TIMEOUT_MS = 4000;

// P1-D. A statistics request streams the fixed population once; the bound is
// wall-clock on the server side, never a cap on how many students exist.
const STATISTICS_TIMEOUT_MS = 4000;
const STATISTICS_BATCH_SIZE = 1000;

// Asia/Dhaka is a fixed UTC+06:00 offset (Bangladesh has observed no DST since
// 2009). The offset is a literal so the result never depends on the host's
// timezone setting, matching routes/stats.routes.js which already uses +06:00.
const DHAKA_TIME_ZONE = "Asia/Dhaka";
const DHAKA_OFFSET_TEXT = "+06:00";
const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;

// Search over student personal data. Long inputs are rejected, not truncated:
// silently shortening a search would return a different result set than the
// caller asked for.
const MAX_SEARCH_LENGTH = 100;

// Query parameters this slice understands. Everything else is rejected by
// name, so a future parameter cannot be sent early and silently ignored.
const SUPPORTED_PARAMS = new Set(["page", "pageSize", "search", "status", "accountState"]);

// The statistics endpoint deliberately accepts only its own two selectors.
// Pagination, search and list filters are meaningless there and are rejected.
const SUPPORTED_STATS_PARAMS = new Set(["date", "month"]);

const DATE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_KEY_PATTERN = /^\d{4}-\d{2}$/;

// Status values the Admin table can select (tableAdmin.tsx:514-516). "blocked"
// is NOT a status selection: blocked/unblocked is the accountState filter.
const STATUS_FILTERS = Object.freeze(["active", "checked", "completed"]);

const ACCOUNT_STATES = Object.freeze(["all", "blocked", "unblocked"]);

// C0 controls, DEL and C1 controls. Rejected rather than stripped, so the
// caller learns the input was not accepted instead of silently searching for
// something else.
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F-\u009F]/;

const REGEX_METACHARACTERS = /[.*+?^${}()|[\]\\]/g;

class QueryValidationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "QueryValidationError";
    this.code = code;
  }
}

function rejectDuplicatesAndComplexValues(raw, name) {
  if (Array.isArray(raw)) {
    throw new QueryValidationError("INVALID_QUERY", `${name} must be supplied at most once.`);
  }
  if (raw !== null && typeof raw === "object") {
    throw new QueryValidationError("INVALID_QUERY", `${name} must be a single scalar value.`);
  }
  if (typeof raw !== "string") {
    throw new QueryValidationError("INVALID_QUERY", `${name} must be a string.`);
  }
}

function parsePage(raw) {
  if (raw === undefined) return DEFAULT_PAGE;
  rejectDuplicatesAndComplexValues(raw, "page");
  if (!/^\d+$/.test(raw)) {
    throw new QueryValidationError("INVALID_QUERY", "page must be a positive integer.");
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new QueryValidationError("INVALID_QUERY", "page must be a positive safe integer.");
  }
  return value;
}

function parsePageSize(raw) {
  if (raw === undefined) return DEFAULT_PAGE_SIZE;
  rejectDuplicatesAndComplexValues(raw, "pageSize");
  if (!/^\d+$/.test(raw)) {
    throw new QueryValidationError("INVALID_PAGE_SIZE", "pageSize must be a positive integer.");
  }
  const value = Number(raw);
  if (!ALLOWED_PAGE_SIZES.includes(value)) {
    throw new QueryValidationError(
      "INVALID_PAGE_SIZE",
      `pageSize must be one of: ${ALLOWED_PAGE_SIZES.join(", ")}.`
    );
  }
  return value;
}

/**
 * Literal search term. Empty or whitespace-only input means "no predicate";
 * the trimmed value is what both the query and the response metadata use.
 * Outer whitespace is trimmed first because that is the documented contract;
 * control characters that survive trimming (i.e. were not mere padding) are
 * rejected rather than stripped.
 */
function parseSearch(raw) {
  if (raw === undefined) return "";
  rejectDuplicatesAndComplexValues(raw, "search");
  const value = raw.trim();
  if (CONTROL_CHARACTERS.test(value)) {
    throw new QueryValidationError("INVALID_SEARCH", "search must not contain control characters.");
  }
  if (value.length > MAX_SEARCH_LENGTH) {
    throw new QueryValidationError(
      "INVALID_SEARCH",
      `search must be at most ${MAX_SEARCH_LENGTH} characters.`
    );
  }
  return value;
}

/** Exact status match; "all" normalises to "no status predicate" (null). */
function parseStatus(raw) {
  if (raw === undefined) return null;
  rejectDuplicatesAndComplexValues(raw, "status");
  if (raw === "all") return null;
  if (!STATUS_FILTERS.includes(raw)) {
    throw new QueryValidationError(
      "INVALID_STATUS",
      `status must be one of: all, ${STATUS_FILTERS.join(", ")}.`
    );
  }
  return raw;
}

function parseAccountState(raw) {
  if (raw === undefined) return "all";
  rejectDuplicatesAndComplexValues(raw, "accountState");
  if (!ACCOUNT_STATES.includes(raw)) {
    throw new QueryValidationError(
      "INVALID_ACCOUNT_STATE",
      `accountState must be one of: ${ACCOUNT_STATES.join(", ")}.`
    );
  }
  return raw;
}

function validateQueryKeys(query, supported = SUPPORTED_PARAMS) {
  for (const key of Object.keys(query)) {
    if (key === "role") {
      // The population is a server decision; a client-supplied role could only
      // be a widening attempt.
      throw new QueryValidationError(
        "POPULATION_FIXED",
        "role is not accepted: the student population is fixed by the server."
      );
    }
    if (!supported.has(key)) {
      throw new QueryValidationError(
        "UNSUPPORTED_QUERY_PARAMETER",
        `Unsupported query parameter: ${key}.`
      );
    }
  }
}

/** Escape every PCRE metacharacter so user input is matched literally. */
function escapeRegex(value) {
  return value.replace(REGEX_METACHARACTERS, "\\$&");
}

// ---------------------------------------------------------------------------
// P1-D statistics helpers
// ---------------------------------------------------------------------------

const DHAKA_DAY_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: DHAKA_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function pad2(value) {
  return String(value).padStart(2, "0");
}

function pad4(value) {
  return String(value).padStart(4, "0");
}

/**
 * Build a UTC instant from calendar parts WITHOUT Date.UTC's year quirk
 * (`Date.UTC(50, ...)` means 1950). `setUTCFullYear` keeps years 0-99 literal
 * and normalises overflow, so day 32 rolls into the next month.
 */
function utcFromParts(year, month, day) {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);
  return date;
}

function isLeapYear(year) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year, month) {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

function addCalendarDays(dayKey, days) {
  const [year, month, day] = dayKey.split("-").map(Number);
  const moved = utcFromParts(year, month, day + days);
  return `${pad4(moved.getUTCFullYear())}-${pad2(moved.getUTCMonth() + 1)}-${pad2(
    moved.getUTCDate()
  )}`;
}

function addCalendarMonths(monthKey, months) {
  const [year, month] = monthKey.split("-").map(Number);
  const total = year * 12 + (month - 1) + months;
  return `${pad4(Math.floor(total / 12))}-${pad2((total % 12) + 1)}`;
}

/** The Dhaka wall-clock day key ("YYYY-MM-DD") of an instant. */
function dhakaDayKey(instant) {
  return DHAKA_DAY_FORMATTER.format(instant);
}

/** The Dhaka wall-clock month key ("YYYY-MM") of an instant. */
function dhakaMonthKey(instant) {
  return dhakaDayKey(instant).slice(0, 7);
}

/** Inclusive start of a Dhaka calendar day, as an absolute instant. */
function dhakaDayStart(dayKey) {
  const [year, month, day] = dayKey.split("-").map(Number);
  return new Date(utcFromParts(year, month, day).getTime() - DHAKA_OFFSET_MS);
}

/** Inclusive start of a Dhaka calendar month, as an absolute instant. */
function dhakaMonthStart(monthKey) {
  return dhakaDayStart(`${monthKey}-01`);
}

/**
 * One reference instant per request. The default day and the default month are
 * both derived from it, so a request that straddles midnight in Dhaka cannot
 * report a day from one date and a month from another.
 */
function resolveReferenceInstant(clock) {
  const candidate = clock();
  if (candidate instanceof Date && !Number.isNaN(candidate.getTime())) return candidate;
  return new Date();
}

function parseStatisticsDay(raw) {
  if (raw === undefined) return null;
  rejectDuplicatesAndComplexValues(raw, "date");
  if (raw.trim() === "") {
    throw new QueryValidationError("INVALID_DATE", "date must not be empty.");
  }
  if (!DATE_KEY_PATTERN.test(raw)) {
    throw new QueryValidationError("INVALID_DATE", "date must use the YYYY-MM-DD format.");
  }
  const [year, month, day] = raw.split("-").map(Number);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    throw new QueryValidationError("INVALID_DATE", "date must be a real calendar date.");
  }
  return raw;
}

function parseStatisticsMonth(raw) {
  if (raw === undefined) return null;
  rejectDuplicatesAndComplexValues(raw, "month");
  if (raw.trim() === "") {
    throw new QueryValidationError("INVALID_MONTH", "month must not be empty.");
  }
  if (!MONTH_KEY_PATTERN.test(raw)) {
    throw new QueryValidationError("INVALID_MONTH", "month must use the YYYY-MM format.");
  }
  const [, month] = raw.split("-").map(Number);
  if (month < 1 || month > 12) {
    throw new QueryValidationError("INVALID_MONTH", "month must be a real calendar month.");
  }
  return raw;
}

// A date-only string ("YYYY-MM-DD") or a datetime with an explicit zone is
// parsed by `Date` exactly as the browser parses it, independent of host
// timezone. A datetime with NO zone is interpreted as Asia/Dhaka wall-clock
// time, which matches a dashboard browser running in Dhaka; that is a
// documented compatibility assumption, not a browser-independent claim.
const DATE_ONLY_STRING = /^\d{4}-\d{2}-\d{2}$/;
const ZONED_ISO_STRING = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/i;
const NAIVE_ISO_STRING = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?$/;

function validInstant(date) {
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Parse a stored `createdAt` value the way the dashboard's `new Date(v)` would,
 * using the value's server-side BSON form. Returns null when the value cannot
 * produce a usable instant; the caller then applies the identifier fallback.
 *
 * Supported exactly: BSON Date, ISO strings with an explicit zone, ISO
 * date-only strings, ISO date-times with no zone (as Dhaka wall-clock), finite
 * numbers as epoch milliseconds, and booleans. Not supported (null -> fallback,
 * so the endpoint stays deterministic): non-ISO date strings, Decimal128,
 * ObjectId-valued `createdAt`, arrays and objects.
 */
function parseRegistrationDate(raw) {
  if (typeof raw === "string") {
    if (DATE_ONLY_STRING.test(raw) || ZONED_ISO_STRING.test(raw)) {
      return validInstant(new Date(raw));
    }
    if (NAIVE_ISO_STRING.test(raw)) {
      return validInstant(new Date(`${raw.trim().replace(" ", "T")}${DHAKA_OFFSET_TEXT}`));
    }
    return null;
  }
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? validInstant(new Date(raw)) : null;
  }
  if (raw instanceof Date) {
    return validInstant(new Date(raw.getTime()));
  }
  if (typeof raw === "boolean") {
    // `new Date(true)` is 1 ms after the epoch; `false` is falsy and never
    // reaches here because the caller mirrors the dashboard's `if (v)` first.
    return validInstant(new Date(Number(raw)));
  }
  return null;
}

/**
 * The dashboard's identifier fallback: the first eight hex characters of the
 * id string are its creation time in seconds. `parseInt` is used verbatim so a
 * partially-hex id behaves exactly as it does in the browser.
 */
function identifierInstant(id) {
  if (id == null) return null;
  const hex = String(id);
  if (hex.length < 8) return null;
  const seconds = parseInt(hex.slice(0, 8), 16);
  if (Number.isNaN(seconds)) return null;
  return validInstant(new Date(seconds * 1000));
}

/**
 * Effective registration instant, exactly as the dashboard computes it:
 * `createdAt` when truthy and parseable, otherwise the identifier timestamp,
 * otherwise no date at all. A record with no usable date still counts towards
 * `totalStudents`; it only drops out of the daily/monthly buckets.
 */
function effectiveRegistrationDate(doc) {
  if (!doc) return null;
  const raw = doc.createdAt;
  if (raw) {
    const parsed = parseRegistrationDate(raw);
    if (parsed) return parsed;
  }
  return identifierInstant(doc._id);
}

/**
 * One streamed pass over the fixed population. Counting `totalStudents` here
 * (rather than with a separate countDocuments) keeps the three figures from a
 * single read, and there is no cap: the population may be any size. The
 * maxTimeMS bound fails the request rather than returning partial figures.
 */
async function computeRegistrationStatistics(usersCollection, windows) {
  let cursor = null;
  let totalStudents = 0;
  let dayCount = 0;
  let monthCount = 0;

  try {
    cursor = usersCollection
      .find(STUDENT_POPULATION, { projection: { _id: 1, createdAt: 1 } })
      .batchSize(STATISTICS_BATCH_SIZE)
      .maxTimeMS(STATISTICS_TIMEOUT_MS);

    for await (const doc of cursor) {
      totalStudents += 1;
      const at = effectiveRegistrationDate(doc);
      if (!at) continue;
      const ms = at.getTime();
      if (ms >= windows.dayStartMs && ms < windows.dayEndMs) dayCount += 1;
      if (ms >= windows.monthStartMs && ms < windows.monthEndMs) monthCount += 1;
    }
  } finally {
    // Release the server-side cursor even when iteration throws mid-stream.
    if (cursor && typeof cursor.close === "function") {
      await cursor.close().catch(() => {});
    }
  }

  return { totalStudents, dayCount, monthCount };
}

/**
 * JavaScript-truthiness test for a field, used both by the Admin table's
 * `Boolean(isDeleted)` reproduction and by the contact-number string coercion
 * `String(value || "")`. Falsy: false, "", 0 / -0, NaN, null, missing.
 * Decimal128 is excluded from the numeric-zero test because it reaches the
 * browser as an object (`{ "$numberDecimal": "0" }`), which is truthy.
 */
function jsFalsyExpression(valueExpression) {
  const isDecimal = { $eq: [{ $type: valueExpression }, "decimal"] };
  const numericZeroOrNaN = {
    $and: [
      { $not: [isDecimal] },
      { $or: [{ $eq: [valueExpression, 0] }, { $eq: [valueExpression, NaN] }] },
    ],
  };
  return {
    $or: [
      { $eq: [valueExpression, false] },
      { $eq: [valueExpression, ""] },
      numericZeroOrNaN,
    ],
  };
}

/**
 * Literal substring search across the four fields the Admin table searches
 * client-side (tableAdmin.tsx:209-222). Passport number is not included.
 *
 * `contactNo` is stringified the way the Admin table does it:
 * `String(contactNo || "")`. Falsy values (0, -0, false, "", null, missing,
 * NaN) therefore become the empty string and are never matched by a search for
 * "0", "false" or "nan". Without that guard `$convert` would render them as
 * "0" / "false" / "NaN" and the server would return rows the table never
 * shows for the same search (P1-C corrective follow-up).
 *
 * `$toString` is deliberately not used for the non-falsy branch: it aborts the
 * whole query on an array or object, and historical records are not
 * type-constrained. Remaining divergence from JavaScript string conversion, for
 * representations the dashboard itself cannot display meaningfully: an empty
 * array becomes "" (JavaScript: ""), a non-empty array or a plain object
 * becomes "" (JavaScript: "a,b" / "[object Object]"), and Decimal128 becomes
 * its numeric text (JavaScript sees an object). Those are documented as
 * unsupported rather than silently approximated.
 */
function buildSearchClause(search) {
  const pattern = escapeRegex(search);
  const contactValue = { $ifNull: ["$contactNo", null] };
  return {
    $or: [
      { name: { $regex: pattern, $options: "i" } },
      { email: { $regex: pattern, $options: "i" } },
      { transactionId: { $regex: pattern, $options: "i" } },
      {
        $expr: {
          $regexMatch: {
            input: {
              $cond: [
                jsFalsyExpression(contactValue),
                "",
                {
                  $convert: {
                    input: "$contactNo",
                    to: "string",
                    onError: "",
                    onNull: "",
                  },
                },
              ],
            },
            regex: pattern,
            options: "i",
          },
        },
      },
    ],
  };
}

/**
 * The Admin table decides "Blocked" with `Boolean(user.isDeleted)` on the JSON
 * it received (tableAdmin.tsx:203-207). This expression reproduces that for
 * every BSON representation, verified empirically on MongoDB 8.0.32:
 *
 *   not blocked : false, null, missing, 0 / -0, "", NaN
 *   blocked     : true, non-zero numbers, non-empty strings, arrays, objects,
 *                 dates, ObjectIds, binary
 *
 * Decimal128 is the one exception: it reaches the browser as
 * `{ "$numberDecimal": "0" }`, which is an object, so the UI treats even
 * decimal zero as blocked. Decimal is therefore excluded from the numeric-zero
 * test. `$toBool` is deliberately not used - it treats "" as true, which would
 * invert the Admin table's behaviour for an empty-string value.
 */
function accountStateExpression(accountState) {
  const isFalsy = jsFalsyExpression({ $ifNull: ["$isDeleted", false] });
  return accountState === "blocked" ? { $not: [isFalsy] } : isFalsy;
}

/**
 * Build ONE effective filter. Independent categories are ANDed; the four
 * searchable fields are ORed. The same object is used for the filtered count
 * and the page query.
 */
function buildFilter({ search, status, accountState }) {
  const clauses = [STUDENT_POPULATION];

  if (status !== null) clauses.push({ status });
  if (accountState !== "all") clauses.push({ $expr: accountStateExpression(accountState) });
  if (search) clauses.push(buildSearchClause(search));

  if (clauses.length === 1) return { filter: STUDENT_POPULATION, filtered: false };
  return { filter: { $and: clauses }, filtered: true };
}

module.exports = ({ usersCollection, now }) => {
  // P1-C correction: the Router belongs to THIS factory call. A module-level
  // Router accumulated a handler every time the app was built in the same
  // process, and the first registration silently answered for every later app.
  const router = Router();

  // Optional clock injection. Production passes nothing (app.js), so this is
  // the real clock; tests pin it to make the default day/month deterministic.
  const clock = typeof now === "function" ? now : () => new Date();

  // Registered before the list route purely for readability: the paths are
  // distinct, so neither can shadow the other.
  router.get("/admin/students/stats", verifyAdmin, async (req, res) => {
    try {
      validateQueryKeys(req.query, SUPPORTED_STATS_PARAMS);

      // ONE reference instant for the whole request (see resolveReferenceInstant).
      const reference = resolveReferenceInstant(clock);
      const requestedDay = parseStatisticsDay(req.query.date);
      const requestedMonth = parseStatisticsMonth(req.query.month);
      const dayKey = requestedDay ?? dhakaDayKey(reference);
      const monthKey = requestedMonth ?? dhakaMonthKey(reference);

      // Half-open windows: [start, nextStart). Dhaka has a fixed +06:00 offset,
      // so neither boundary depends on the host machine's timezone.
      const windows = {
        dayStartMs: dhakaDayStart(dayKey).getTime(),
        dayEndMs: dhakaDayStart(addCalendarDays(dayKey, 1)).getTime(),
        monthStartMs: dhakaMonthStart(monthKey).getTime(),
        monthEndMs: dhakaMonthStart(addCalendarMonths(monthKey, 1)).getTime(),
      };

      const { totalStudents, dayCount, monthCount } =
        await computeRegistrationStatistics(usersCollection, windows);

      // Counts only: no student record, identifier or contact detail is ever
      // part of this payload.
      res.set("Cache-Control", "private, no-store");
      res.set("Pragma", "no-cache");

      return res.json({
        totalStudents,
        day: { date: dayKey, count: dayCount, timeZone: DHAKA_TIME_ZONE },
        month: { month: monthKey, count: monthCount, timeZone: DHAKA_TIME_ZONE },
        generatedAt: reference.toISOString(),
      });
    } catch (err) {
      if (err instanceof QueryValidationError) {
        return res.status(400).json({ message: err.message, code: err.code });
      }

      // Mongo execution timeout (code 50). Partial statistics are never
      // returned as if they were complete.
      if (err?.code === 50) {
        return res.status(504).json({ message: "Query timed out.", code: "QUERY_TIMEOUT" });
      }

      console.error("Admin student statistics failed:", err?.name || "Error", err?.code ?? "");
      return res.status(500).json({ message: "Internal server error", code: "INTERNAL_ERROR" });
    }
  });

  router.get("/admin/students", verifyAdmin, async (req, res) => {
    try {
      validateQueryKeys(req.query);
      const page = parsePage(req.query.page);
      const pageSize = parsePageSize(req.query.pageSize);
      const search = parseSearch(req.query.search);
      const status = parseStatus(req.query.status);
      const accountState = parseAccountState(req.query.accountState);

      const offset = (page - 1) * pageSize;

      // Validate offset arithmetic BEFORE handing it to the driver. A page
      // number large enough to overflow a safe integer is a client error, not
      // an empty page.
      if (!Number.isSafeInteger(offset)) {
        throw new QueryValidationError("INVALID_QUERY", "page is too large.");
      }

      const { filter, filtered } = buildFilter({ search, status, accountState });

      // The population count is independent of search and filters: it is what
      // the card reports, so it is always exact and always the same number.
      const totalPopulation = await usersCollection.countDocuments(STUDENT_POPULATION, {
        maxTimeMS: COUNT_TIMEOUT_MS,
      });

      // With no active filter the two counts are identical by definition, so
      // the single population count serves both. With a filter, the exact
      // matching count comes from the SAME predicate the page query uses.
      const total = filtered
        ? await usersCollection.countDocuments(filter, { maxTimeMS: COUNT_TIMEOUT_MS })
        : totalPopulation;

      const totalPages = Math.max(1, Math.ceil(total / pageSize));

      // Out-of-range pages are answered from the filtered count: no
      // large-offset find is issued just to discover there is nothing there.
      let users = [];
      if (offset < total) {
        users = await usersCollection
          .find(filter, { projection: STUDENT_PROJECTION })
          .sort({ _id: -1 })
          .skip(offset)
          .limit(pageSize)
          .maxTimeMS(LIST_TIMEOUT_MS)
          .toArray();
      }

      // Student records are personal data: never cache them in a shared proxy
      // or browser cache. This is route-local and does not change global
      // caching behaviour.
      res.set("Cache-Control", "private, no-store");
      res.set("Pragma", "no-cache");

      return res.json({
        users,
        page,
        pageSize,
        total,
        totalPages,
        hasMore: page < totalPages,
        totalPopulation,
        filters: { search, status, accountState },
        generatedAt: new Date().toISOString(),
      });
    } catch (err) {
      if (err instanceof QueryValidationError) {
        // The message never contains the supplied value, so a rejected search
        // term cannot leak into a log or an error page.
        return res.status(400).json({ message: err.message, code: err.code });
      }

      // Mongo execution timeout (code 50). Deliberately does not advise a
      // "smaller page": the cost is the count, not the row count.
      if (err?.code === 50) {
        return res.status(504).json({ message: "Query timed out.", code: "QUERY_TIMEOUT" });
      }

      // Safe diagnostic only: never log queries, tokens, search terms or
      // student data.
      console.error("Admin students list failed:", err?.name || "Error", err?.code ?? "");
      return res.status(500).json({ message: "Internal server error", code: "INTERNAL_ERROR" });
    }
  });

  return router;
};
