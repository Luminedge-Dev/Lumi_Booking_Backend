"use strict";

/**
 * P1-B - bounded Admin student retrieval.
 *
 * GET /api/v1/admin/students
 *
 * This is a NEW, additive endpoint. It deliberately does not touch
 * `/admin/users`: that route has fourteen live consumers with four different
 * response assumptions (context/issue-register.md section 5a), and changing it
 * is how the original truncation bug became invisible.
 *
 * Contract (P1-B scope only):
 *   - Admin-only. `verifyAdmin` already performs `verifyToken` and
 *     `requireVerifiedIdentity`, so it is used directly and the live account
 *     read happens exactly once.
 *   - The population is fixed server-side to `{ role: "user" }`. A client
 *     cannot widen it with `role`.
 *   - Bounded pagination: page >= 1, pageSize in ALLOWED_PAGE_SIZES (max 100).
 *     Nothing is silently clamped; bad input is a 400.
 *   - No search, status or accountState yet (P1-C). Those parameters are
 *     rejected explicitly rather than accepted and ignored.
 *   - Exact count, explicit inclusion projection, deterministic `_id: -1`
 *     order, server-side timeouts.
 *
 * Statistics belong to P1-D and are intentionally absent here.
 */

const { Router } = require("express");
const { verifyAdmin } = require("../middleware/auth");

const router = Router();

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

// Query parameters this slice understands. Everything else is rejected by
// name, so a future parameter (search/status/accountState) cannot be sent
// early and silently ignored.
const SUPPORTED_PARAMS = new Set(["page", "pageSize"]);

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

module.exports = ({ usersCollection }) => {
  router.get("/admin/students", verifyAdmin, async (req, res) => {
    try {
      validateQueryKeys(req.query);
      const page = parsePage(req.query.page);
      const pageSize = parsePageSize(req.query.pageSize);
      const offset = (page - 1) * pageSize;

      // Validate offset arithmetic BEFORE handing it to the driver. A page
      // number large enough to overflow a safe integer is a client error, not
      // an empty page.
      if (!Number.isSafeInteger(offset)) {
        throw new QueryValidationError("INVALID_QUERY", "page is too large.");
      }

      // One exact count serves both totals in P1-B because there are no
      // optional filters yet. P1-C adds a filtered count that reuses the list
      // predicate exactly.
      const total = await usersCollection.countDocuments(STUDENT_POPULATION, {
        maxTimeMS: COUNT_TIMEOUT_MS,
      });

      const totalPages = Math.max(1, Math.ceil(total / pageSize));

      // Out-of-range pages are answered from the count: no large-offset find
      // is issued just to discover there is nothing there.
      let users = [];
      if (offset < total) {
        users = await usersCollection
          .find(STUDENT_POPULATION, { projection: STUDENT_PROJECTION })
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
        totalPopulation: total,
        filters: { search: "", status: null, accountState: "all" },
        generatedAt: new Date().toISOString(),
      });
    } catch (err) {
      if (err instanceof QueryValidationError) {
        return res.status(400).json({ message: err.message, code: err.code });
      }

      // Mongo execution timeout (code 50). Deliberately does not advise a
      // "smaller page": the cost is the population count, not the row count.
      if (err?.code === 50) {
        return res.status(504).json({ message: "Query timed out.", code: "QUERY_TIMEOUT" });
      }

      // Safe diagnostic only: never log queries, tokens or student data.
      console.error("Admin students list failed:", err?.name || "Error", err?.code ?? "");
      return res.status(500).json({ message: "Internal server error", code: "INTERNAL_ERROR" });
    }
  });

  return router;
};
