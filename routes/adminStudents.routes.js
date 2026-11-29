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
 * Statistics belong to P1-D and are intentionally absent here.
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

// Search over student personal data. Long inputs are rejected, not truncated:
// silently shortening a search would return a different result set than the
// caller asked for.
const MAX_SEARCH_LENGTH = 100;

// Query parameters this slice understands. Everything else is rejected by
// name, so a future parameter cannot be sent early and silently ignored.
const SUPPORTED_PARAMS = new Set(["page", "pageSize", "search", "status", "accountState"]);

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

function validateQueryKeys(query) {
  for (const key of Object.keys(query)) {
    if (key === "role") {
      // The population is a server decision; a client-supplied role could only
      // be a widening attempt.
      throw new QueryValidationError(
        "POPULATION_FIXED",
        "role is not accepted: the student population is fixed by the server."
      );
    }
    if (!SUPPORTED_PARAMS.has(key)) {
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

/**
 * Literal substring search across the four fields the Admin table searches
 * client-side (tableAdmin.tsx:209-222). Passport number is not included.
 *
 * `contactNo` is stored as either a number or a string depending on how it was
 * captured, so it is stringified in the database with explicit onError/onNull
 * handling. `$toString` is deliberately not used: it aborts the whole query on
 * an array or object, and historical records are not type-constrained.
 */
function buildSearchClause(search) {
  const pattern = escapeRegex(search);
  return {
    $or: [
      { name: { $regex: pattern, $options: "i" } },
      { email: { $regex: pattern, $options: "i" } },
      { transactionId: { $regex: pattern, $options: "i" } },
      {
        $expr: {
          $regexMatch: {
            input: {
              $convert: {
                input: "$contactNo",
                to: "string",
                onError: "",
                onNull: "",
              },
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
  const value = { $ifNull: ["$isDeleted", false] };
  const isDecimal = { $eq: [{ $type: value }, "decimal"] };
  const numericZeroOrNaN = {
    $and: [
      { $not: [isDecimal] },
      { $or: [{ $eq: [value, 0] }, { $eq: [value, NaN] }] },
    ],
  };
  const isFalsy = {
    $or: [
      { $eq: [value, false] },
      { $eq: [value, ""] },
      numericZeroOrNaN,
    ],
  };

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

module.exports = ({ usersCollection }) => {
  // P1-C correction: the Router belongs to THIS factory call. A module-level
  // Router accumulated a handler every time the app was built in the same
  // process, and the first registration silently answered for every later app.
  const router = Router();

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
