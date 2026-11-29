"use strict";

/**
 * P1-C focused tests - literal search, status/account-state filtering and exact
 * filtered counts on GET /api/v1/admin/students.
 *
 * Safety: the same hardened harness every suite uses
 * (tests/support/hotfixTestDb.js). The target must be a disposable loopback
 * replica set on a non-27017 port, supplied through HOTFIX_TEST_MONGODB_URI.
 * The suite drops only the disposable database it created.
 *
 * Compatibility note: the "reference" predicates below are a transcription of
 * the Admin table's client-side filters (tableAdmin.tsx:199-222) applied to the
 * JSON the browser would receive. The server must return the same rows, which
 * is what "preserve existing Admin semantics" means in practice.
 */

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");

const {
  resolveTestMongoUri,
  disposableDbName,
  stripInheritedMongoEnv,
  connectDisposable,
} = require("../support/hotfixTestDb");

const {
  buildPopulation,
  buildStaff,
  buildSearchFixtures,
  buildSearchStaff,
  buildContactFalsyFixtures,
  insertInBatches,
  objectIdFor,
} = require("./fixtures/students");

const SAFE_LOOPBACK_URI = resolveTestMongoUri();
const TEST_DB_NAME = disposableDbName("p1c");

// Strip inherited production connection settings BEFORE application modules load.
stripInheritedMongoEnv();
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = crypto.randomBytes(32).toString("hex");
delete process.env.CORS_ORIGINS;

const createApp = require("../../app");
const adminStudentsRoutes = require("../../routes/adminStudents.routes");
const { initAuth } = require("../../middleware/auth");
const JWT_SECRET = process.env.JWT_SECRET;

const ALLOWED_FIELDS = [
  "_id",
  "name",
  "email",
  "contactNo",
  "transactionId",
  "passportNumber",
  "status",
  "isDeleted",
  "createdAt",
  "mock",
  "totalMock",
  "mockType",
  "testType",
  "testSystem",
  "role",
].sort();

const FORBIDDEN_FIELDS = [
  "password",
  "secretToken",
  "sex",
  "dateOfBirth",
  "profileEditNote",
  "profileChangeRequestStatus",
  "resultsBySchedule",
  "feedbackStatusBySchedule",
  "adminSectionBySchedule",
  "trfEmailsBySchedule",
  "mocks",
];

// ---------------------------------------------------------------------------
// Auth accounts (fixed ids so tokens are deterministic)
// ---------------------------------------------------------------------------

const ADMIN_ID = objectIdFor(800001);

function account(id, role, overrides = {}) {
  return {
    _id: id,
    name: `Synthetic ${role}`,
    email: `${role}.${String(id).slice(-6)}@example.test`,
    role,
    status: "active",
    isDeleted: false,
    password: "$2b$10$synthetic.account",
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  };
}

const AUTH = {
  admin: account(ADMIN_ID, "admin"),
  student: account(objectIdFor(800002), "user"),
  bdm: account(objectIdFor(800003), "bdm"),
  teacher: account(objectIdFor(800004), "teacher"),
  blockedAdmin: account(objectIdFor(800005), "admin", { status: "blocked" }),
  deletedAdmin: account(objectIdFor(800006), "admin", { isDeleted: true }),
  demoted: account(objectIdFor(800007), "user"),
  stale: account(objectIdFor(800008), "admin", {
    passwordChangedAt: new Date(Date.now() + 120000),
  }),
};

function mint(userId, overrides = {}, options = {}) {
  return jwt.sign(
    { userId: String(userId), role: "admin", email: "synthetic@example.test", ...overrides },
    JWT_SECRET,
    { expiresIn: "1h", ...options }
  );
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

let client;
let db;
let usersCollection;
let proxiedCollection;
let collections;
let server;
let baseUrl;

const faults = {
  countError: null,
  countErrorOnCall: null,
  findError: null,
  countCalls: 0,
  findCalls: 0,
};

function resetFaults() {
  faults.countError = null;
  faults.countErrorOnCall = null;
  faults.findError = null;
  faults.countCalls = 0;
  faults.findCalls = 0;
}

/**
 * Test double for controlled failure injection. Delegates everything to the
 * real collection; `countDocuments`/`find` can be made to throw either on every
 * call or on a specific 1-based call (population count = 1, filtered count = 2).
 */
function withFaults(collection, state) {
  return new Proxy(collection, {
    get(target, prop) {
      if (prop === "countDocuments") {
        return async (...args) => {
          state.countCalls += 1;
          const onCall = state.countErrorOnCall?.[state.countCalls];
          if (onCall) throw onCall;
          if (state.countError) throw state.countError;
          return target.countDocuments(...args);
        };
      }
      if (prop === "find") {
        return (...args) => {
          state.findCalls += 1;
          if (state.findError) throw state.findError;
          return target.find(...args);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function listen(app) {
  const srv = await new Promise((resolve, reject) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
    s.on("error", reject);
  });
  return { srv, url: `http://127.0.0.1:${srv.address().port}` };
}

before(async () => {
  ({ client, db } = await connectDisposable(SAFE_LOOPBACK_URI, TEST_DB_NAME));
  usersCollection = db.collection("users");

  collections = {
    usersCollection,
    coursesCollection: db.collection("courses"),
    schedulesCollection: db.collection("schedules"),
    bookingMockCollection: db.collection("bookingMock"),
    reminderDeliveriesCollection: db.collection("reminderDeliveries"),
    client,
  };

  // One app, one route registration per factory call. The users collection is
  // a delegating proxy so database failures can be injected deterministically.
  proxiedCollection = withFaults(usersCollection, faults);
  const main = await listen(createApp({ ...collections, usersCollection: proxiedCollection }));
  server = main.srv;
  baseUrl = main.url;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (client) {
    try {
      if (db) await db.dropDatabase();
    } catch (err) {
      console.error("WARNING: could not drop disposable test database:", err.message);
    }
    await client.close();
  }
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function request(path, { token, url = baseUrl } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${url}${path}`, { headers });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body, headers: res.headers };
}

const adminToken = () => mint(ADMIN_ID);

/** Replace the database contents with the search fixtures plus the accounts. */
async function seedSearchWorld() {
  await usersCollection.deleteMany({});
  const fixtures = buildSearchFixtures();
  await usersCollection.insertMany(fixtures, { ordered: false });
  await usersCollection.insertMany([AUTH.admin, ...buildSearchStaff()], { ordered: false });
  // Read back so the reference predicate sees exactly what the endpoint will
  // serve: the driver promotes an int64 that fits in a safe integer to a plain
  // number, which changes what the browser (and therefore `Boolean(...)`) sees.
  return usersCollection.find({ role: "user" }).toArray();
}

/** Replace the database contents with `size` students plus the accounts. */
async function seedPopulation(size, sentinelIndexes) {
  await usersCollection.deleteMany({});
  const population = buildPopulation(size, { sentinelIndexes });
  await insertInBatches(usersCollection, population.students);
  await usersCollection.insertMany([AUTH.admin, ...buildStaff()], { ordered: false });
  return population;
}

/** What the browser actually receives. */
function toWire(doc) {
  return JSON.parse(JSON.stringify(doc));
}

/**
 * The Admin table's own filter chain, applied to wire-shaped rows.
 * Transcribed from tableAdmin.tsx:199-222.
 */
function uiMatches(doc, { search = "", status = null, accountState = "all" } = {}) {
  if (status && String(doc.status) !== status) return false;
  if (accountState === "blocked" && !doc.isDeleted) return false;
  if (accountState === "unblocked" && doc.isDeleted) return false;

  const q = String(search || "").trim().toLowerCase();
  if (q) {
    const name = (doc.name || "").toLowerCase();
    const email = (doc.email || "").toLowerCase();
    const txn = (doc.transactionId || "").toLowerCase();
    const phone = String(doc.contactNo || "").toLowerCase();
    if (!(name.includes(q) || email.includes(q) || txn.includes(q) || phone.includes(q))) {
      return false;
    }
  }
  return true;
}

function urlFor(params, { page, pageSize } = {}) {
  const usp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) usp.set(key, String(value));
  }
  if (page !== undefined) usp.set("page", String(page));
  if (pageSize !== undefined) usp.set("pageSize", String(pageSize));
  return `/api/v1/admin/students?${usp.toString()}`;
}

/** Fetch every matching row, page by page (bounded; used only on small sets). */
async function fetchAllIds(params = {}, pageSize = 100) {
  const ids = [];
  let page = 1;
  let totalPages = 1;
  for (let guard = 0; guard < 100; guard += 1) {
    const res = await request(urlFor(params, { page, pageSize }), { token: adminToken() });
    assert.equal(res.status, 200, `page ${page} of ${JSON.stringify(params)}`);
    totalPages = res.body.totalPages;
    for (const u of res.body.users) ids.push(String(u._id));
    if (page >= totalPages) break;
    page += 1;
  }
  return ids;
}

async function totalFor(params) {
  const res = await request(urlFor(params, { pageSize: 100 }), { token: adminToken() });
  assert.equal(res.status, 200, JSON.stringify(params));
  return res;
}

function sortedIds(docs) {
  return docs.map((d) => String(d._id)).sort();
}

// ---------------------------------------------------------------------------
// Search - required examples
// ---------------------------------------------------------------------------

test("P1-C: search matches name, email, transaction id and contact number substrings", async () => {
  const fixtures = await seedSearchWorld();
  const alpha = fixtures.find((f) => f.name === "Synthetic Student Alpha");
  const beta = fixtures.find((f) => f.transactionId === "TXN-2026-XYZ999");
  const gamma = fixtures.find((f) => f.contactNo === "0012345");

  // The four required name examples must include the Alpha student.
  for (const term of ["synthetic", "STUDENT", "dent Al", "Alpha"]) {
    const res = await totalFor({ search: term });
    assert.equal(res.status, 200, term);
    assert.ok(
      res.body.users.some((u) => String(u._id) === String(alpha._id)),
      `search "${term}" must match the Alpha student`
    );
    assert.ok(res.body.total >= 1, `search "${term}" must report a matching count`);
  }

  // Email substring.
  const byEmail = await totalFor({ search: "beta.student" });
  assert.deepEqual(sortedIds(byEmail.body.users), [String(beta._id)]);

  // Transaction id, case-insensitively.
  for (const term of ["ABC123", "abc", "2026"]) {
    const res = await totalFor({ search: term });
    assert.ok(
      res.body.users.some((u) => String(u._id) === String(alpha._id)),
      `search "${term}" must match the transaction id`
    );
  }

  // Numeric contact number.
  const numeric = await totalFor({ search: "1700000001" });
  assert.deepEqual(sortedIds(numeric.body.users), [String(alpha._id)]);

  // String contact number, formatted and by a substring.
  for (const term of ["01700-000002", "000002"]) {
    const res = await totalFor({ search: term });
    assert.deepEqual(sortedIds(res.body.users), [String(beta._id)], term);
  }

  // Leading zeros in a stored string are preserved and searchable.
  for (const term of ["0012345", "12345"]) {
    const res = await totalFor({ search: term });
    assert.deepEqual(sortedIds(res.body.users), [String(gamma._id)], term);
  }

  // The response reports the effective, trimmed search term.
  const echoed = await totalFor({ search: "  Alpha  " });
  assert.equal(echoed.body.filters.search, "Alpha");
  assert.equal(echoed.body.filters.status, null);
  assert.equal(echoed.body.filters.accountState, "all");
});

test("P1-C: contact-number search matches the Admin table's String(v || \"\") coercion", async () => {
  await usersCollection.deleteMany({});
  const { falsy, controls, divergences } = buildContactFalsyFixtures();
  await usersCollection.insertMany([...falsy, ...controls, ...divergences], { ordered: false });
  await usersCollection.insertMany([AUTH.admin, ...buildStaff()], { ordered: false });

  // The wire form is what the Admin table actually coerces, so the reference is
  // computed from read-back documents, not from the inserted objects.
  const wire = (await usersCollection.find({ role: "user" }).toArray()).map(toWire);
  const supportedIds = new Set([...falsy, ...controls].map((d) => String(d._id)));

  // Every term, including the three that the pre-fix `$convert` rendered
  // ("0", "false", "NaN"), must agree row-for-row with the table's own
  // predicate. Divergence records are excluded and asserted separately.
  for (const term of ["0", "false", "nan", "1700", "01700", "0012345"]) {
    const res = await totalFor({ search: term });
    assert.equal(res.status, 200, term);

    const actual = sortedIds(res.body.users).filter((id) => supportedIds.has(id));
    const expected = wire
      .filter((d) => supportedIds.has(String(d._id)) && uiMatches(d, { search: term }))
      .map((d) => String(d._id))
      .sort();

    assert.deepEqual(actual, expected, `search "${term}" must match the Admin table`);
  }

  // Falsy values must never be reachable through their stringified form.
  for (const term of ["0", "false", "nan"]) {
    const res = await totalFor({ search: term });
    const ids = res.body.users.map((u) => String(u._id));
    for (const doc of falsy) {
      assert.equal(
        ids.includes(String(doc._id)),
        false,
        `${doc.name} (contactNo ${String(doc.contactNo)}) must not match "${term}"`
      );
    }
  }

  // Non-falsy representations stay searchable, including leading zeros.
  for (const [term, expectedName] of [
    ["1700000001", "Contact Probe India"],
    ["01700-000002", "Contact Probe Juliett"],
    ["12345", "Contact Probe Kilo"],
  ]) {
    const res = await totalFor({ search: term });
    assert.equal(res.status, 200, term);
    assert.ok(
      res.body.users.some((u) => u.name === expectedName),
      `${expectedName} must stay searchable through "${term}"`
    );
  }

  // Documented divergence (unsupported representation): MongoDB renders
  // Decimal128("0") as "0", while the browser receives an object and would
  // search "[object Object]". Pinned so a future change cannot move it silently.
  const decimal = await totalFor({ search: "0" });
  assert.ok(
    decimal.body.users.some((u) => String(u._id) === String(divergences[0]._id)),
    "Decimal128 contactNo is indexed as its numeric text (documented divergence)"
  );
});

test("P1-C: regular-expression metacharacters are matched literally", async () => {
  const fixtures = await seedSearchWorld();
  const meta = fixtures.find((f) => f.transactionId === "TXN.2026+ABC?123");

  // If "." were a wildcard this would also match every "TXN-2026-…" id.
  const dot = await totalFor({ search: "TXN.2026" });
  assert.equal(dot.status, 200);
  assert.deepEqual(sortedIds(dot.body.users), [String(meta._id)]);

  // A leading "*" is an invalid regex, not a literal, unless escaped.
  const star = await totalFor({ search: "*Plus*" });
  assert.equal(star.status, 200);
  assert.deepEqual(sortedIds(star.body.users), [String(meta._id)]);

  // A character class would match single letters if it were interpreted.
  const bracket = await totalFor({ search: "[Beta]" });
  assert.equal(bracket.status, 200);
  assert.deepEqual(sortedIds(bracket.body.users), [String(meta._id)]);

  // "?" alone is an invalid quantifier unless escaped.
  const question = await totalFor({ search: "?" });
  assert.equal(question.status, 200);
  assert.deepEqual(sortedIds(question.body.users), [String(meta._id)]);

  // Parentheses are literal too: only the metacharacter fixture has them.
  const paren = await totalFor({ search: "(Alpha)" });
  assert.equal(paren.status, 200);
  assert.deepEqual(sortedIds(paren.body.users), [String(meta._id)]);

  // A backslash must not be able to terminate the pattern.
  const backslash = await totalFor({ search: "\\" });
  assert.equal(backslash.status, 200);
  assert.equal(backslash.body.total, 0);
});

test("P1-C: empty and whitespace-only search add no predicate", async () => {
  const fixtures = await seedSearchWorld();

  for (const qs of ["?search=", "?search=%20%20%20", "?search=%09%20%09"]) {
    const res = await request(`/api/v1/admin/students${qs}&pageSize=100`, {
      token: adminToken(),
    });
    assert.equal(res.status, 200, qs);
    assert.equal(res.body.total, fixtures.length, qs);
    assert.equal(res.body.totalPopulation, fixtures.length, qs);
    assert.equal(res.body.filters.search, "", qs);
  }
});

test("P1-C: search input is validated without rewriting it", async () => {
  await seedSearchWorld();

  const exactly100 = "a".repeat(100);
  const ok = await totalFor({ search: exactly100 });
  assert.equal(ok.status, 200, "100 characters is accepted");
  assert.equal(ok.body.total, 0);

  const tooLong = await request(
    urlFor({ search: "a".repeat(101) }, { pageSize: 100 }),
    { token: adminToken() }
  );
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.body.code, "INVALID_SEARCH");

  const cases = [
    ["?search=ab%01cd", "INVALID_SEARCH"],
    ["?search=ab%00cd", "INVALID_SEARCH"],
    ["?search=a&search=b", "INVALID_QUERY"],
    ["?search[]=a", "INVALID_QUERY"],
    ["?search[x]=a", "INVALID_QUERY"],
  ];

  for (const [qs, code] of cases) {
    const res = await request(`/api/v1/admin/students${qs}`, { token: adminToken() });
    assert.equal(res.status, 400, qs);
    assert.equal(res.body.code, code, qs);
  }
});

test("P1-C: passport number is not searchable but is still returned", async () => {
  const fixtures = await seedSearchWorld();
  const holder = fixtures.find((f) => f.passportNumber === "PASSPORT-ZZZ-777");

  for (const term of ["ZZZ", "PASSPORT-ZZZ-777"]) {
    const res = await totalFor({ search: term });
    assert.equal(res.status, 200, term);
    assert.equal(res.body.total, 0, `${term} must not match a passport number`);
    assert.equal(res.body.totalPopulation, fixtures.length, term);
  }

  // The field stays in the approved projection for the details modal.
  const listing = await request("/api/v1/admin/students?pageSize=100", { token: adminToken() });
  const row = listing.body.users.find((u) => String(u._id) === String(holder._id));
  assert.ok(row, "passport holder is returned");
  assert.equal(row.passportNumber, "PASSPORT-ZZZ-777");
});

// ---------------------------------------------------------------------------
// Search - full-population reachability
// ---------------------------------------------------------------------------

test("P1-C: search reaches sentinels beyond the first 500 and 10 000 rows", async () => {
  const population = await seedPopulation(10020, [10, 5000]);
  assert.equal(population.sentinels.length, 2, "fixtures must provide both sentinels");

  const both = await request("/api/v1/admin/students?search=sentinel&pageSize=100", {
    token: adminToken(),
  });
  assert.equal(both.status, 200);
  assert.equal(both.body.total, 2, "exactly the two sentinels match");
  assert.deepEqual(
    sortedIds(both.body.users),
    population.sentinels.map((s) => String(s.doc._id)).sort(),
    "both sentinels come back in one bounded page"
  );
  assert.equal(both.body.totalPopulation, 10020);
  assert.equal(both.body.filters.search, "sentinel");

  for (const sentinel of population.sentinels) {
    const res = await request(
      `/api/v1/admin/students?search=SENTINEL-TXN-${sentinel.index}&pageSize=100`,
      { token: adminToken() }
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.total, 1, `sentinel ${sentinel.index} is unique`);
    assert.equal(String(res.body.users[0]._id), String(sentinel.doc._id));
  }

  // Focused legacy compatibility on the same large population.
  const unauth = await request("/api/v1/admin/users?page=1&limit=1000&role=user");
  assert.equal(unauth.status, 401);

  const legacy = await request("/api/v1/admin/users?page=1&limit=1000&role=user", {
    token: adminToken(),
  });
  assert.equal(legacy.status, 200);
  assert.equal(legacy.body.users.length, 500);
  assert.equal(legacy.body.total, 10020);
  assert.deepEqual(Object.keys(legacy.body).sort(), ["total", "users"]);
});

// ---------------------------------------------------------------------------
// Status filter
// ---------------------------------------------------------------------------

test("P1-C: status filtering is exact and legacy statuses stay visible", async () => {
  const fixtures = await seedSearchWorld();
  const wire = fixtures.map(toWire);

  for (const status of ["active", "checked", "completed"]) {
    const expected = wire.filter((d) => uiMatches(d, { status }));
    const res = await totalFor({ status });
    assert.equal(res.status, 200, status);
    assert.equal(res.body.total, expected.length, `total for ${status}`);
    assert.equal(res.body.totalPopulation, fixtures.length, `population for ${status}`);
    assert.equal(res.body.filters.status, status);
    assert.deepEqual(
      (await fetchAllIds({ status })).sort(),
      sortedIds(expected),
      `rows for ${status}`
    );
  }

  // "all" and an omitted status are the same query and report no active filter.
  for (const params of [{}, { status: "all" }]) {
    const res = await totalFor(params);
    assert.equal(res.status, 200);
    assert.equal(res.body.total, fixtures.length, JSON.stringify(params));
    assert.equal(res.body.filters.status, null, JSON.stringify(params));
  }

  // Students with a missing or unselectable stored status remain visible.
  const allIds = await fetchAllIds({});
  for (const key of ["missingState", "statusMissing"]) {
    const doc = fixtures.find((f) => f.name.toLowerCase().includes(key === "missingState" ? "missing state" : "status missing"));
    assert.ok(doc, `${key} fixture exists`);
    assert.ok(allIds.includes(String(doc._id)), `${key} must be visible without a status filter`);
  }

  // Values the Admin table cannot select are rejected, not silently ignored.
  const invalid = [
    ["legacy_status", "INVALID_STATUS"],
    ["blocked", "INVALID_STATUS"],
    ["Active", "INVALID_STATUS"],
    ["", "INVALID_STATUS"],
    ["unknown", "INVALID_STATUS"],
    ["active,checked", "INVALID_STATUS"],
  ];
  for (const [value, code] of invalid) {
    const res = await request(`/api/v1/admin/students?status=${encodeURIComponent(value)}`, {
      token: adminToken(),
    });
    assert.equal(res.status, 400, `status=${value}`);
    assert.equal(res.body.code, code, `status=${value}`);
  }

  // Duplicate / structured values are query errors.
  for (const qs of ["?status=active&status=checked", "?status[]=active", "?status[x]=active"]) {
    const res = await request(`/api/v1/admin/students${qs}`, { token: adminToken() });
    assert.equal(res.status, 400, qs);
    assert.equal(res.body.code, "INVALID_QUERY", qs);
  }
});

// ---------------------------------------------------------------------------
// Account-state filter - JavaScript truthiness
// ---------------------------------------------------------------------------

test("P1-C: accountState reproduces Boolean(isDeleted) for every representation", async () => {
  const fixtures = await seedSearchWorld();
  const wire = fixtures.map(toWire);

  const expectedBlocked = wire.filter((d) => Boolean(d.isDeleted));
  const expectedUnblocked = wire.filter((d) => !d.isDeleted);

  const blocked = await totalFor({ accountState: "blocked" });
  const unblocked = await totalFor({ accountState: "unblocked" });
  const all = await totalFor({});

  assert.equal(blocked.status, 200);
  assert.equal(unblocked.status, 200);
  assert.equal(blocked.body.total, expectedBlocked.length);
  assert.equal(unblocked.body.total, expectedUnblocked.length);
  assert.equal(blocked.body.filters.accountState, "blocked");
  assert.equal(unblocked.body.filters.accountState, "unblocked");
  assert.equal(all.body.filters.accountState, "all");

  const blockedIds = await fetchAllIds({ accountState: "blocked" });
  const unblockedIds = await fetchAllIds({ accountState: "unblocked" });
  const allIds = await fetchAllIds({});

  assert.deepEqual(blockedIds.slice().sort(), sortedIds(expectedBlocked));
  assert.deepEqual(unblockedIds.slice().sort(), sortedIds(expectedUnblocked));
  assert.equal(blockedIds.length + unblockedIds.length, allIds.length, "complementary sets");
  assert.equal(new Set([...blockedIds, ...unblockedIds]).size, allIds.length, "no overlap");

  // The population count never depends on the account-state filter.
  for (const res of [blocked, unblocked, all]) {
    assert.equal(res.body.totalPopulation, fixtures.length);
  }

  // Explicit truthiness table, one row per required representation.
  const byName = new Map(wire.map((d) => [d.name, d]));
  const expectation = [
    ["Synthetic Student Beta", true], // boolean true
    ["Synthetic Student Alpha", false], // boolean false
    ["Synthetic Student Gamma", false], // null
    ["Missing State", false], // missing
    ["Synthetic (Alpha) [Beta] *Plus*", false], // numeric 0
    ["Numeric One State", true], // numeric 1
    ["Empty String State", false], // ""
    ["String Yes State", true], // non-empty string
    ["String False State", true], // "false"
    ["String Zero State", true], // "0"
    ["Array State", true], // array -> object
    ["Object State", true], // object
    ["Decimal Zero State", true], // Decimal128 -> {$numberDecimal:"0"}
    ["Decimal One State", true],
    ["Long Zero State", false], // Long 0 serialises as 0
    ["NaN State", false], // NaN serialises as null
  ];

  for (const [name, expectedBlockedValue] of expectation) {
    const doc = byName.get(name);
    assert.ok(doc, `${name} fixture exists`);
    const id = String(doc._id);
    assert.equal(
      blockedIds.includes(id),
      expectedBlockedValue,
      `${name}: blocked classification`
    );
    assert.equal(
      unblockedIds.includes(id),
      !expectedBlockedValue,
      `${name}: unblocked classification`
    );
  }

  // Decimal128 really does arrive as an object, which is why the UI blocks it.
  const decimalRow = all.body.users.find((u) => u.name === "Decimal Zero State");
  assert.equal(typeof decimalRow.isDeleted, "object");
  assert.equal(decimalRow.isDeleted.$numberDecimal, "0");

  const invalid = ["ALL", "", "Blocked", "true", "unblocked,blocked"];
  for (const value of invalid) {
    const res = await request(`/api/v1/admin/students?accountState=${encodeURIComponent(value)}`, {
      token: adminToken(),
    });
    assert.equal(res.status, 400, `accountState=${value}`);
    assert.equal(res.body.code, "INVALID_ACCOUNT_STATE", `accountState=${value}`);
  }

  for (const qs of [
    "?accountState=blocked&accountState=all",
    "?accountState[]=blocked",
    "?accountState[x]=blocked",
  ]) {
    const res = await request(`/api/v1/admin/students${qs}`, { token: adminToken() });
    assert.equal(res.status, 400, qs);
    assert.equal(res.body.code, "INVALID_QUERY", qs);
  }
});

// ---------------------------------------------------------------------------
// Combined filters and counts
// ---------------------------------------------------------------------------

test("P1-C: combined filters AND across categories and match the Admin table", async () => {
  const fixtures = await seedSearchWorld();
  const wire = fixtures.map(toWire);

  const cases = [
    { status: "active" },
    { search: "synthetic", status: "active" },
    { search: "synthetic", accountState: "blocked" },
    { status: "active", accountState: "unblocked" },
    { search: "state", status: "checked", accountState: "blocked" },
    { search: "alpha", status: "active", accountState: "unblocked" },
    { search: "no-such-student-anywhere" },
  ];

  for (const params of cases) {
    const expected = wire.filter((d) => uiMatches(d, params));
    const res = await totalFor(params);

    assert.equal(res.status, 200, JSON.stringify(params));
    assert.equal(res.body.total, expected.length, `filtered total for ${JSON.stringify(params)}`);
    assert.equal(
      res.body.totalPopulation,
      fixtures.length,
      `population must ignore filters for ${JSON.stringify(params)}`
    );
    assert.equal(res.body.filters.search, (params.search || "").trim());
    assert.equal(res.body.filters.status, params.status ?? null);
    assert.equal(res.body.filters.accountState, params.accountState ?? "all");

    assert.deepEqual(
      (await fetchAllIds(params)).sort(),
      sortedIds(expected),
      `filtered rows for ${JSON.stringify(params)}`
    );
  }

  // A zero-match search is a successful, non-truncated answer.
  const zero = await totalFor({ search: "no-such-student-anywhere" });
  assert.equal(zero.body.total, 0);
  assert.equal(zero.body.totalPages, 1);
  assert.equal(zero.body.hasMore, false);
  assert.deepEqual(zero.body.users, []);
  assert.equal(zero.body.totalPopulation, fixtures.length);

  // Every response is non-cacheable personal data.
  assert.match(zero.headers.get("cache-control") || "", /no-store/);
});

test("P1-C: an out-of-range filtered page issues no find", async () => {
  await seedSearchWorld();
  resetFaults();

  const res = await request("/api/v1/admin/students?search=ABC123&page=9&pageSize=5", {
    token: adminToken(),
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.total, 1);
  assert.equal(res.body.totalPages, 1);
  assert.equal(res.body.hasMore, false);
  assert.deepEqual(res.body.users, []);
  assert.equal(faults.findCalls, 0, "no find may run when the count proves the page is empty");

  // An in-range page does run exactly one find.
  const inRange = await request("/api/v1/admin/students?search=ABC123&pageSize=5", {
    token: adminToken(),
  });
  assert.equal(inRange.status, 200);
  assert.equal(inRange.body.users.length, 1);
  assert.equal(faults.findCalls, 1);

  resetFaults();
});

test("P1-C: staff never appear, even when the search matches their fields", async () => {
  const fixtures = await seedSearchWorld();
  const alpha = fixtures.find((f) => f.name === "Synthetic Student Alpha");
  const staffIds = buildSearchStaff().map((s) => String(s._id));

  // A staff record deliberately duplicates Alpha's name, email, transaction and
  // contact number; only the student may be returned.
  for (const term of ["Synthetic Student Alpha", "TXN-2026-ABC123", "1700000001"]) {
    const res = await totalFor({ search: term });
    assert.equal(res.status, 200, term);
    assert.deepEqual(sortedIds(res.body.users), [String(alpha._id)], term);
  }

  const synthetic = await fetchAllIds({ search: "synthetic" });
  for (const staffId of staffIds) {
    assert.ok(!synthetic.includes(staffId), `staff ${staffId} leaked into search results`);
  }
});

// ---------------------------------------------------------------------------
// Data minimisation, authorization, errors
// ---------------------------------------------------------------------------

test("P1-C: the response projection is unchanged", async () => {
  const fixtures = await seedSearchWorld();
  const alpha = fixtures.find((f) => f.name === "Synthetic Student Alpha");
  const res = await request("/api/v1/admin/students?pageSize=100", { token: adminToken() });

  assert.equal(res.status, 200);
  assert.ok(res.body.users.length > 0);

  for (const user of res.body.users) {
    // One fixture deliberately has no `status`, so the check is "nothing
    // outside the allowlist" rather than "exactly the allowlist on every row".
    const unexpected = Object.keys(user).filter((key) => !ALLOWED_FIELDS.includes(key));
    assert.deepEqual(unexpected, [], `unexpected field(s) on ${user.name}`);
    for (const forbidden of FORBIDDEN_FIELDS) {
      assert.equal(Object.prototype.hasOwnProperty.call(user, forbidden), false, forbidden);
    }
  }

  const alphaRow = res.body.users.find((u) => String(u._id) === String(alpha._id));
  assert.ok(alphaRow, "the fully-populated fixture is returned");
  assert.deepEqual(Object.keys(alphaRow).sort(), ALLOWED_FIELDS, "the whole allowlist is present");
});

test("P1-C: authorization is still enforced for filters", async () => {
  await seedSearchWorld();
  // The matrix needs every identity present. The student/demoted accounts join
  // the user population, but this test asserts status codes only.
  await usersCollection.insertMany(
    [
      AUTH.student,
      AUTH.bdm,
      AUTH.teacher,
      AUTH.blockedAdmin,
      AUTH.deletedAdmin,
      AUTH.demoted,
      AUTH.stale,
    ],
    { ordered: false }
  );
  const path = "/api/v1/admin/students?search=alpha&status=active&accountState=blocked";

  assert.equal((await request(path)).status, 401, "no token");
  assert.equal((await request(path, { token: "not-a-jwt" })).status, 401, "invalid token");
  assert.equal(
    (await request(path, { token: mint(ADMIN_ID, {}, { expiresIn: -60 }) })).status,
    401,
    "expired token"
  );
  assert.equal(
    (await request(path, { token: mint(AUTH.blockedAdmin._id) })).status,
    401,
    "blocked admin"
  );
  assert.equal(
    (await request(path, { token: mint(AUTH.deletedAdmin._id) })).status,
    401,
    "deleted admin"
  );
  assert.equal(
    (await request(path, { token: mint(AUTH.stale._id) })).status,
    401,
    "stale token after password change"
  );
  assert.equal(
    (await request(path, { token: mint("not-an-object-id") })).status,
    403,
    "unverifiable identity"
  );
  assert.equal(
    (await request(path, { token: mint(AUTH.student._id) })).status,
    403,
    "student"
  );
  assert.equal((await request(path, { token: mint(AUTH.bdm._id) })).status, 403, "bdm");
  assert.equal((await request(path, { token: mint(AUTH.teacher._id) })).status, 403, "teacher");
  assert.equal(
    (await request(path, { token: mint(AUTH.demoted._id, { role: "admin" }) })).status,
    403,
    "demoted admin with a stale admin claim"
  );
  assert.equal((await request(path, { token: adminToken() })).status, 200, "current admin");
});

test("P1-C: population count, filtered count and list failures are handled", async () => {
  const fixtures = await seedSearchWorld();
  const token = adminToken();
  const path = "/api/v1/admin/students?search=synthetic&pageSize=100";

  const assertFailed = (res, expectedStatus) => {
    assert.equal(res.status, expectedStatus);
    assert.equal(res.body.users, undefined);
    assert.equal(res.body.total, undefined);
    assert.equal(String(JSON.stringify(res.body)).includes("stack"), false);
  };

  try {
    // Population count (call 1).
    resetFaults();
    faults.countError = Object.assign(new Error("synthetic timeout"), { code: 50 });
    let res = await request(path, { token });
    assertFailed(res, 504);
    assert.equal(res.body.code, "QUERY_TIMEOUT");

    resetFaults();
    faults.countError = new Error("synthetic population failure");
    res = await request(path, { token });
    assertFailed(res, 500);
    assert.equal(res.body.code, "INTERNAL_ERROR");

    // Filtered count (call 2 only).
    resetFaults();
    faults.countErrorOnCall = { 2: Object.assign(new Error("synthetic filtered timeout"), { code: 50 }) };
    res = await request(path, { token });
    assertFailed(res, 504);
    assert.equal(res.body.code, "QUERY_TIMEOUT");

    resetFaults();
    faults.countErrorOnCall = { 2: new Error("synthetic filtered failure") };
    res = await request(path, { token });
    assertFailed(res, 500);
    assert.equal(res.body.code, "INTERNAL_ERROR");

    // Filtered list retrieval (after both counts succeed).
    resetFaults();
    faults.findError = Object.assign(new Error("synthetic find timeout"), { code: 50 });
    res = await request(path, { token });
    assertFailed(res, 504);
    assert.equal(res.body.code, "QUERY_TIMEOUT");

    resetFaults();
    faults.findError = new Error("synthetic find failure");
    res = await request(path, { token });
    assertFailed(res, 500);
    assert.equal(res.body.code, "INTERNAL_ERROR");

    // A failure never looks like a real zero.
    resetFaults();
    faults.countErrorOnCall = { 2: new Error("synthetic filtered failure") };
    res = await request("/api/v1/admin/students?search=zzz&pageSize=100", { token });
    assert.equal(res.status, 500);
    assert.notEqual(res.body.total, 0);
  } finally {
    resetFaults();
  }

  const healthy = await totalFor({ search: "synthetic" });
  assert.equal(healthy.status, 200);
  assert.ok(healthy.body.total > 0 && healthy.body.total <= fixtures.length);
});

test("P1-C: operator-shaped input cannot alter the population or predicates", async () => {
  const fixtures = await seedSearchWorld();
  const token = adminToken();

  // Nested operator inside a structured parameter.
  for (const qs of ["?search[$ne]=x", "?status[$ne]=active", "?accountState[$gt]=x"]) {
    const res = await request(`/api/v1/admin/students${qs}`, { token });
    assert.equal(res.status, 400, qs);
    assert.ok(
      ["INVALID_QUERY", "UNSUPPORTED_QUERY_PARAMETER"].includes(res.body.code),
      `${qs} -> ${res.body.code}`
    );
  }

  // A literal "$where" string is searched for, not interpreted.
  const literal = await request("/api/v1/admin/students?search=%24where", { token });
  assert.equal(literal.status, 200);
  assert.equal(literal.body.total, 0);
  assert.equal(literal.body.totalPopulation, fixtures.length);

  // A top-level operator key is either rejected or ignored; it can never widen
  // the population.
  const topLevel = await request("/api/v1/admin/students?%24where=1", { token });
  assert.ok([200, 400].includes(topLevel.status));
  if (topLevel.status === 200) {
    assert.equal(topLevel.body.total, fixtures.length);
    assert.equal(topLevel.body.totalPopulation, fixtures.length);
  }

  // role stays a server decision even with filters present.
  const role = await request("/api/v1/admin/students?role=admin&search=alpha", { token });
  assert.equal(role.status, 400);
  assert.equal(role.body.code, "POPULATION_FIXED");

  // Nothing above changed the stored population.
  const after = await totalFor({});
  assert.equal(after.body.totalPopulation, fixtures.length);
  assert.equal(after.body.total, fixtures.length);
});

// ---------------------------------------------------------------------------
// Router-factory isolation (P1-C correction)
// ---------------------------------------------------------------------------

test("P1-C: every route factory call gets an isolated Router and collection", async () => {
  // Give the main app a third population so a shared module-level Router would
  // answer with 11 for every app and be unmistakable.
  await seedPopulation(11);

  const collectionA = db.collection("iso_students_a");
  const collectionB = db.collection("iso_students_b");
  await collectionA.drop().catch(() => {});
  await collectionB.drop().catch(() => {});

  try {
    await collectionA.insertMany([...buildPopulation(3).students, AUTH.admin]);
    await collectionB.insertMany([...buildPopulation(7).students, AUTH.admin]);

    // 1. Distinct Router instances, one handler each.
    //    P1-D adds the statistics handler, so each Router now carries the list
    //    route and the statistics route: two layers, still per factory call.
    const first = adminStudentsRoutes({ usersCollection: collectionA });
    const second = adminStudentsRoutes({ usersCollection: collectionB });
    assert.notEqual(first, second, "factory must return a new Router per call");
    assert.equal(first.stack.length, 2, "list + statistics handlers");
    assert.equal(second.stack.length, 2);

    // 2. Repeated invocation must not accumulate handlers on earlier Routers.
    for (let i = 0; i < 3; i += 1) {
      adminStudentsRoutes({ usersCollection: collectionA });
    }
    assert.equal(first.stack.length, 2, "later mounts added a handler to the first Router");
    assert.equal(second.stack.length, 2, "later mounts added a handler to the second Router");

    // 3. Behavioural proof: each mounted app answers from its own collection.
    const appA = createApp({ ...collections, usersCollection: collectionA });
    const appB = createApp({ ...collections, usersCollection: collectionB });
    const a = await listen(appA);
    const b = await listen(appB);

    try {
      const resA = await request("/api/v1/admin/students?pageSize=5", {
        token: adminToken(),
        url: a.url,
      });
      const resB = await request("/api/v1/admin/students?pageSize=5", {
        token: adminToken(),
        url: b.url,
      });

      assert.equal(resA.status, 200);
      assert.equal(resB.status, 200);
      assert.equal(resA.body.totalPopulation, 3, "app A must use its own collection");
      assert.equal(resB.body.totalPopulation, 7, "app B must use its own collection");
      assert.equal(resA.body.users.length, 3);
      assert.equal(resB.body.users.length, 5, "app B's page honours its own pageSize");

      // ... and the second app never answers through the first one's handler.
      assert.notEqual(
        String(resB.body.users[0]._id),
        String(resA.body.users[0]._id),
        "both apps returned the same first row"
      );
    } finally {
      await new Promise((resolve) => a.srv.close(resolve));
      await new Promise((resolve) => b.srv.close(resolve));
    }
  } finally {
    // Both apps re-point the auth module at their own collection; restore the
    // suite's collection so the lifecycle in `after` behaves normally.
    initAuth(proxiedCollection);
    await collectionA.drop().catch(() => {});
    await collectionB.drop().catch(() => {});
  }
});
