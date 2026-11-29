"use strict";

/**
 * P1-D focused tests - population-wide Admin registration statistics.
 *
 * Endpoint under test: GET /api/v1/admin/students/stats
 *
 * Safety: the same hardened harness every hotfix suite uses
 * (tests/support/hotfixTestDb.js). The target must be a disposable loopback
 * replica set on a non-27017 port, supplied through HOTFIX_TEST_MONGODB_URI.
 * The suite drops only the disposable database it created.
 *
 * Expected counts never come from the production code path. Each registration
 * fixture states the absolute instant the dashboard's `getCreatedDate` would
 * produce, and this file converts that instant to a Dhaka day/month with its own
 * arithmetic (a manual +06:00 shift plus UTC getters). The production route
 * classifies stored values by parsing + `Intl`; the two implementations share no
 * code.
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
  buildRegistrationDateFixtures,
  buildScalabilityPopulation,
  insertInBatches,
  objectIdFor,
} = require("./fixtures/students");

const SAFE_LOOPBACK_URI = resolveTestMongoUri();
const TEST_DB_NAME = disposableDbName("p1d");

// Strip inherited production connection settings BEFORE application modules load.
stripInheritedMongoEnv();
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = crypto.randomBytes(32).toString("hex");
delete process.env.CORS_ORIGINS;

const createApp = require("../../app");
const express = require("express");
const adminStudentsRoutes = require("../../routes/adminStudents.routes");
const { initAuth } = require("../../middleware/auth");
const JWT_SECRET = process.env.JWT_SECRET;

const STATS_PATH = "/api/v1/admin/students/stats";
const LIST_PATH = "/api/v1/admin/students";

// ---------------------------------------------------------------------------
// Independent reference: instant -> Dhaka calendar keys
// ---------------------------------------------------------------------------

const DHAKA_SHIFT_MS = 6 * 60 * 60 * 1000;

function refDhakaKeys(instant) {
  const shifted = new Date(new Date(instant).getTime() + DHAKA_SHIFT_MS);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const day = String(shifted.getUTCDate()).padStart(2, "0");
  return { day: `${year}-${month}-${day}`, month: `${year}-${month}` };
}

function expectedBuckets(fixtures) {
  const dayMap = new Map();
  const monthMap = new Map();
  for (const fixture of fixtures) {
    if (!fixture.expectInstant) continue;
    const { day, month } = refDhakaKeys(fixture.expectInstant);
    dayMap.set(day, (dayMap.get(day) || 0) + 1);
    monthMap.set(month, (monthMap.get(month) || 0) + 1);
  }
  return { dayMap, monthMap };
}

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
// Lifecycle and controllable collection
// ---------------------------------------------------------------------------

let client;
let db;
let usersCollection;
let servers = [];
let baseUrl;

// The main app's collection is a delegating proxy so failures can be injected
// and reads counted deterministically.
const faults = { findError: null, iterateError: null, findCalls: 0 };

function statsCursor(docYieldError) {
  return {
    batchSize() {
      return this;
    },
    maxTimeMS() {
      return this;
    },
    close() {
      return Promise.resolve();
    },
    async *[Symbol.asyncIterator]() {
      for (let i = 0; i < 2; i += 1) {
        yield {
          _id: objectIdFor(950000 + i),
          createdAt: new Date("2026-03-15T06:00:00.000Z"),
        };
      }
      throw docYieldError;
    },
  };
}

function withFaults(collection, state) {
  return new Proxy(collection, {
    get(target, prop) {
      if (prop === "find") {
        return (...args) => {
          state.findCalls += 1;
          if (state.findError) throw state.findError;
          if (state.iterateError) return statsCursor(state.iterateError);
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
  const url = `http://127.0.0.1:${srv.address().port}`;
  servers.push(srv);
  return { srv, url };
}

/**
 * Build a minimal app whose clock is pinned, mounted straight from the route
 * factory. `app.js` does not forward a clock (and is not modified), so the
 * default-day/month checks use the smallest possible harness: the real router,
 * the real `verifyAdmin`, and the real collection.
 */
async function listenWithClock(instant) {
  initAuth(usersCollection);
  const app = express();
  app.use(
    "/api/v1",
    adminStudentsRoutes({ usersCollection, now: () => new Date(instant) })
  );
  const started = await listen(app);
  clockServerUrls.push(started.url);
  return started;
}

// URLs of the pinned-clock applications, in the order they were started.
const clockServerUrls = [];

before(async () => {
  ({ client, db } = await connectDisposable(SAFE_LOOPBACK_URI, TEST_DB_NAME));
  usersCollection = db.collection("users");

  // Clock apps first so the final initAuth() call points at the instrumented
  // collection used by the main app.
  await listenWithClock("2026-11-29T10:00:00.000Z"); // [0] midday
  await listenWithClock("2026-11-29T17:59:59.999Z"); // [1] last instant before midnight
  await listenWithClock("2026-11-29T18:00:00.000Z"); // [2] first instant after midnight
  await listenWithClock("2026-12-31T18:00:00.000Z"); // [3] year boundary

  const proxied = withFaults(usersCollection, faults);
  const main = await listen(
    createApp({
      usersCollection: proxied,
      coursesCollection: db.collection("courses"),
      schedulesCollection: db.collection("schedules"),
      bookingMockCollection: db.collection("bookingMock"),
      reminderDeliveriesCollection: db.collection("reminderDeliveries"),
      client,
    })
  );
  baseUrl = main.url;
});

after(async () => {
  for (const srv of servers) {
    await new Promise((resolve) => srv.close(resolve));
  }
  servers = [];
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

async function seed(docs, { withAuthWorld = false } = {}) {
  faults.findError = null;
  faults.iterateError = null;
  await usersCollection.deleteMany({});
  if (docs.length) await insertInBatches(usersCollection, docs);
  const extra = [AUTH.admin];
  if (withAuthWorld) {
    extra.push(
      AUTH.student,
      AUTH.bdm,
      AUTH.teacher,
      AUTH.blockedAdmin,
      AUTH.deletedAdmin,
      AUTH.demoted,
      AUTH.stale
    );
  }
  await insertInBatches(usersCollection, extra);
}

const adminToken = () => mint(ADMIN_ID);

// ---------------------------------------------------------------------------
// 1. Contract, definitions and exact counts
// ---------------------------------------------------------------------------

test("P1-D: explicit date and month return exact fixture-wide counts", async () => {
  const fixtures = buildRegistrationDateFixtures();
  await seed(fixtures.map((f) => f.doc));

  const { dayMap, monthMap } = expectedBuckets(fixtures);
  const expectedDay = dayMap.get("2026-03-15") || 0;
  const expectedMonth = monthMap.get("2026-03") || 0;

  const res = await request(`${STATS_PATH}?date=2026-03-15&month=2026-03`, {
    token: adminToken(),
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.totalStudents, fixtures.length);
  assert.equal(res.body.day.date, "2026-03-15");
  assert.equal(res.body.day.count, expectedDay);
  assert.equal(res.body.day.timeZone, "Asia/Dhaka");
  assert.equal(res.body.month.month, "2026-03");
  assert.equal(res.body.month.count, expectedMonth);
  assert.equal(res.body.month.timeZone, "Asia/Dhaka");

  // The annotations must place these two figures at recognisable values, so a
  // silent fixture edit cannot make the test vacuous.
  assert.equal(expectedDay, 14);
  assert.equal(expectedMonth, 18);
});

test("P1-D: every annotated registration fixture lands in its annotated bucket", async () => {
  const fixtures = buildRegistrationDateFixtures();
  await seed(fixtures.map((f) => f.doc));
  const { dayMap, monthMap } = expectedBuckets(fixtures);

  for (const [day, expected] of dayMap) {
    const res = await request(`${STATS_PATH}?date=${day}`, { token: adminToken() });
    assert.equal(res.status, 200, `day ${day}`);
    assert.equal(res.body.day.count, expected, `day ${day} count`);
    assert.equal(res.body.totalStudents, fixtures.length, `day ${day} population`);
  }

  for (const [month, expected] of monthMap) {
    const res = await request(`${STATS_PATH}?month=${month}`, { token: adminToken() });
    assert.equal(res.status, 200, `month ${month}`);
    assert.equal(res.body.month.count, expected, `month ${month} count`);
  }
});

test("P1-D: a record with no usable registration date still counts in the population", async () => {
  const fixtures = buildRegistrationDateFixtures();
  const unusable = fixtures.filter((f) => f.expectInstant === null);
  assert.equal(unusable.length, 2, "fixture set must contain two unusable records");

  await seed(fixtures.map((f) => f.doc));
  const res = await request(`${STATS_PATH}?date=2026-03-15&month=2026-03`, {
    token: adminToken(),
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.totalStudents, fixtures.length);
  assert.ok(unusable.some((f) => f.key === "unusable-identifier"));
  assert.ok(unusable.some((f) => f.key === "invalid-identifier-hex"));
});

test("P1-D: the Dhaka day window is inclusive at the start and exclusive at the end", async () => {
  const fixtures = buildRegistrationDateFixtures();
  const boundary = fixtures.filter((f) =>
    [
      "bson-date-just-before-dhaka-midnight",
      "bson-date-exactly-dhaka-midnight",
      "bson-date-just-after-dhaka-midnight",
    ].includes(f.key)
  );
  assert.equal(boundary.length, 3);

  await seed(boundary.map((f) => f.doc));

  const inside = await request(`${STATS_PATH}?date=2026-03-15`, { token: adminToken() });
  assert.equal(inside.body.day.count, 2, "midnight instant and 1 ms after belong to 15 March");
  assert.equal(inside.body.totalStudents, 3);

  const before = await request(`${STATS_PATH}?date=2026-03-14&month=2026-03`, {
    token: adminToken(),
  });
  assert.equal(before.body.day.count, 1, "23:59:59.999 belongs to 14 March");
  assert.equal(before.body.month.count, 3, "all three are still in March");
});

// ---------------------------------------------------------------------------
// 2. Defaults and the single reference instant
// ---------------------------------------------------------------------------

test("P1-D: defaults are the current Dhaka day and month from one reference instant", async () => {
  await seed([]);

  const midday = await request(STATS_PATH, { token: adminToken(), url: clockServerUrls[0] });
  assert.equal(midday.status, 200);
  assert.equal(midday.body.day.date, "2026-11-29");
  assert.equal(midday.body.month.month, "2026-11");
  assert.equal(midday.body.generatedAt, "2026-11-29T10:00:00.000Z");

  const lastMoment = await request(STATS_PATH, { token: adminToken(), url: clockServerUrls[1] });
  assert.equal(lastMoment.body.day.date, "2026-11-29", "17:59:59.999Z is still 29 November in Dhaka");

  const firstMoment = await request(STATS_PATH, { token: adminToken(), url: clockServerUrls[2] });
  assert.equal(firstMoment.body.day.date, "2026-11-30", "18:00:00.000Z is 30 November in Dhaka");
  assert.equal(firstMoment.body.month.month, "2026-11", "the month follows the same instant");

  const yearEnd = await request(STATS_PATH, { token: adminToken(), url: clockServerUrls[3] });
  assert.equal(yearEnd.body.day.date, "2027-01-01");
  assert.equal(yearEnd.body.month.month, "2027-01");
});

test("P1-D: day and month selections are independent", async () => {
  const fixtures = buildRegistrationDateFixtures();
  await seed(fixtures.map((f) => f.doc));
  const { dayMap, monthMap } = expectedBuckets(fixtures);

  const res = await request(`${STATS_PATH}?date=2026-03-15&month=2027-01`, {
    token: adminToken(),
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.day.date, "2026-03-15");
  assert.equal(res.body.day.count, dayMap.get("2026-03-15") || 0);
  assert.equal(res.body.month.month, "2027-01");
  assert.equal(res.body.month.count, monthMap.get("2027-01") || 0);
});

test("P1-D: month windows cover the last day and the first instant of the next month", async () => {
  const fixtures = buildRegistrationDateFixtures();
  const pair = fixtures.filter((f) =>
    ["month-end-last-instant", "first-instant-of-next-month"].includes(f.key)
  );
  await seed(pair.map((f) => f.doc));

  const march = await request(`${STATS_PATH}?month=2026-03`, { token: adminToken() });
  assert.equal(march.body.month.count, 1, "2026-03-31T17:59:59.999Z is still March in Dhaka");

  const april = await request(`${STATS_PATH}?month=2026-04`, { token: adminToken() });
  assert.equal(april.body.month.count, 1, "2026-03-31T18:00:00.000Z is 1 April in Dhaka");
});

test("P1-D: leap years are handled and an impossible 29 February is rejected", async () => {
  const fixtures = buildRegistrationDateFixtures();
  const leap = fixtures.filter((f) => f.key === "leap-day-2028");
  await seed(leap.map((f) => f.doc));

  const ok = await request(`${STATS_PATH}?date=2028-02-29&month=2028-02`, {
    token: adminToken(),
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.day.count, 1);
  assert.equal(ok.body.month.count, 1);

  const impossible = await request(`${STATS_PATH}?date=2026-02-29`, { token: adminToken() });
  assert.equal(impossible.status, 400);
  assert.equal(impossible.body.code, "INVALID_DATE");
});

test("P1-D: an empty population returns exact zeros, not an error", async () => {
  await seed([]);
  const res = await request(`${STATS_PATH}?date=2026-03-15&month=2026-03`, {
    token: adminToken(),
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.totalStudents, 0);
  assert.equal(res.body.day.count, 0);
  assert.equal(res.body.month.count, 0);
});

// ---------------------------------------------------------------------------
// 3. Population coverage and the absence of a population cap
// ---------------------------------------------------------------------------

test("P1-D: exact population counts at every required boundary", async () => {
  for (const size of [0, 1, 500, 501, 9999, 10000, 10001, 10020]) {
    await seed(buildPopulation(size).students);
    const res = await request(`${STATS_PATH}?date=2000-01-01&month=2000-01`, {
      token: adminToken(),
    });

    assert.equal(res.status, 200, `size ${size}`);
    assert.equal(res.body.totalStudents, size, `population at size ${size}`);
    // The fixture dates are all in 2026-12, so an unrelated window must be 0
    // while the population count stays complete.
    assert.equal(res.body.day.count, 0, `day at size ${size}`);
    assert.equal(res.body.month.count, 0, `month at size ${size}`);
  }
});

test("P1-D: the population is not reduced by status or blocking state", async () => {
  const population = buildPopulation(500).students;
  const blocked = population.filter((u) => u.isDeleted === true).length;
  const legacyStatus = population.filter((u) => u.status === "legacy_status").length;
  assert.ok(blocked > 0 && legacyStatus > 0, "fixture must contain blocked and legacy-status rows");

  await seed(population);
  const res = await request(`${STATS_PATH}?date=2000-01-01`, { token: adminToken() });
  assert.equal(res.body.totalStudents, 500);
});

test("P1-D: staff accounts are excluded from every figure", async () => {
  await seed(buildPopulation(10).students);
  await insertInBatches(usersCollection, buildStaff());

  const res = await request(`${STATS_PATH}?date=2000-01-01`, { token: adminToken() });
  assert.equal(res.body.totalStudents, 10);
});

test("P1-D: 50 000 students are counted exactly and remain fully searchable", async () => {
  const size = 50000;
  const docs = buildScalabilityPopulation(size, { sentinelIndexes: [45000] });
  await seed(docs);

  const stats = await request(`${STATS_PATH}?date=2026-01-01&month=2026-01`, {
    token: adminToken(),
  });
  assert.equal(stats.status, 200);
  assert.equal(stats.body.totalStudents, size);
  assert.equal(stats.body.day.count, 100, "one hundred registrations share the first day");
  assert.equal(stats.body.month.count, 3100, "31 January days x 100");

  const list = await request(`${LIST_PATH}?pageSize=5`, { token: adminToken() });
  assert.equal(list.status, 200);
  assert.equal(list.body.totalPopulation, size);
  assert.equal(list.body.total, size);

  // A record beyond row 10 000 of 50 000 is still reachable: there is no
  // 10 000-record application-level ceiling.
  const search = await request(`${LIST_PATH}?search=SCALE-SENTINEL-45000`, {
    token: adminToken(),
  });
  assert.equal(search.status, 200);
  assert.equal(search.body.total, 1);
  assert.equal(String(search.body.users[0]._id).length, 24);
});

// ---------------------------------------------------------------------------
// 4. Validation
// ---------------------------------------------------------------------------

test("P1-D: impossible, malformed and empty date and month values are rejected", async () => {
  await seed([]);
  const cases = [
    ["date=2026-02-30", "INVALID_DATE"],
    ["date=2026-11-31", "INVALID_DATE"],
    ["date=2026-13-01", "INVALID_DATE"],
    ["date=2026-00-10", "INVALID_DATE"],
    ["date=2026-01-00", "INVALID_DATE"],
    ["date=26-11-29", "INVALID_DATE"],
    ["date=2026-1-1", "INVALID_DATE"],
    ["date=2026-11-29T00%3A00%3A00Z", "INVALID_DATE"],
    ["date=", "INVALID_DATE"],
    ["month=2026-13", "INVALID_MONTH"],
    ["month=2026-00", "INVALID_MONTH"],
    ["month=2026-1", "INVALID_MONTH"],
    ["month=2026-13-01", "INVALID_MONTH"],
    ["month=2026", "INVALID_MONTH"],
    ["month=", "INVALID_MONTH"],
  ];

  for (const [query, code] of cases) {
    const res = await request(`${STATS_PATH}?${query}`, { token: adminToken() });
    assert.equal(res.status, 400, query);
    assert.equal(res.body.code, code, query);
  }
});

test("P1-D: a valid leap day is accepted and an invalid one is not", async () => {
  await seed([]);
  const ok = await request(`${STATS_PATH}?date=2024-02-29&month=2024-02`, { token: adminToken() });
  assert.equal(ok.status, 200);
  const bad = await request(`${STATS_PATH}?date=2100-02-29`, { token: adminToken() });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, "INVALID_DATE");
});

test("P1-D: duplicate, array and object parameters are rejected", async () => {
  await seed([]);
  const cases = [
    "date=2026-03-15&date=2026-03-16",
    "date[]=2026-03-15",
    "date[day]=15",
    "month=2026-03&month=2026-04",
    "month[]=2026-03",
  ];
  for (const query of cases) {
    const res = await request(`${STATS_PATH}?${query}`, { token: adminToken() });
    assert.equal(res.status, 400, query);
    assert.equal(res.body.code, "INVALID_QUERY", query);
  }
});

test("P1-D: list filters, pagination and role overrides are rejected", async () => {
  await seed([]);
  for (const query of ["search=alpha", "status=active", "accountState=blocked", "page=2", "pageSize=50"]) {
    const res = await request(`${STATS_PATH}?${query}`, { token: adminToken() });
    assert.equal(res.status, 400, query);
    assert.equal(res.body.code, "UNSUPPORTED_QUERY_PARAMETER", query);
  }

  const role = await request(`${STATS_PATH}?role=admin`, { token: adminToken() });
  assert.equal(role.status, 400);
  assert.equal(role.body.code, "POPULATION_FIXED");
});

test("P1-D: a rejected request performs no database read", async () => {
  await seed([]);
  const before = faults.findCalls;

  const invalid = await request(`${STATS_PATH}?date=2026-02-30`, { token: adminToken() });
  assert.equal(invalid.status, 400);
  const unknown = await request(`${STATS_PATH}?from=2026-03-15`, { token: adminToken() });
  assert.equal(unknown.status, 400);

  assert.equal(faults.findCalls, before, "validation must run before the query");
});

test("P1-D: statistics are independent of the list filters and pagination", async () => {
  await seed(buildPopulation(120).students);
  const baseline = await request(`${STATS_PATH}?date=2026-12-01&month=2026-12`, {
    token: adminToken(),
  });
  assert.equal(baseline.status, 200);

  // Exercise the list contract with filters and a different page; the
  // statistics endpoint has no such inputs and must not move.
  for (const query of [
    "?search=SENTINEL",
    "?status=active",
    "?accountState=blocked",
    "?page=3&pageSize=50",
  ]) {
    const list = await request(`${LIST_PATH}${query}`, { token: adminToken() });
    assert.equal(list.status, 200, query);
  }

  const after = await request(`${STATS_PATH}?date=2026-12-01&month=2026-12`, {
    token: adminToken(),
  });
  assert.deepEqual(
    { total: after.body.totalStudents, day: after.body.day.count, month: after.body.month.count },
    {
      total: baseline.body.totalStudents,
      day: baseline.body.day.count,
      month: baseline.body.month.count,
    }
  );
});

// ---------------------------------------------------------------------------
// 5. Security and response minimisation
// ---------------------------------------------------------------------------

test("P1-D: the full authorization matrix is enforced", async () => {
  await seed(buildPopulation(3).students, { withAuthWorld: true });

  const denied401 = [
    ["no token", undefined],
    ["invalid token", "not-a-jwt"],
    ["expired token", mint(ADMIN_ID, {}, { expiresIn: -10 })],
    ["blocked admin", mint(AUTH.blockedAdmin._id)],
    ["deleted admin", mint(AUTH.deletedAdmin._id)],
    ["stale token", mint(AUTH.stale._id)],
  ];
  for (const [label, token] of denied401) {
    const res = await request(STATS_PATH, { token });
    assert.equal(res.status, 401, label);
  }

  const denied403 = [
    ["unverified identity", mint("not-an-object-id")],
    ["student", mint(AUTH.student._id)],
    ["bdm", mint(AUTH.bdm._id)],
    ["teacher", mint(AUTH.teacher._id)],
    ["demoted admin", mint(AUTH.demoted._id)],
  ];
  for (const [label, token] of denied403) {
    const res = await request(STATS_PATH, { token });
    assert.equal(res.status, 403, label);
  }

  const allowed = await request(STATS_PATH, { token: adminToken() });
  assert.equal(allowed.status, 200);
});

test("P1-D: the response carries counts and metadata only", async () => {
  await seed(buildPopulation(25).students);
  const res = await request(`${STATS_PATH}?date=2026-12-01&month=2026-12`, {
    token: adminToken(),
  });

  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.body).sort(), [
    "day",
    "generatedAt",
    "month",
    "totalStudents",
  ]);
  assert.deepEqual(Object.keys(res.body.day).sort(), ["count", "date", "timeZone"]);
  assert.deepEqual(Object.keys(res.body.month).sort(), ["count", "month", "timeZone"]);

  const serialised = JSON.stringify(res.body);
  for (const forbidden of [
    "password",
    "secretToken",
    "passport",
    "example.test",
    "contactNo",
    "transactionId",
    "users",
    "Synthetic",
  ]) {
    assert.equal(serialised.includes(forbidden), false, `response must not contain ${forbidden}`);
  }
  assert.ok(!Number.isNaN(Date.parse(res.body.generatedAt)));
});

test("P1-D: statistics responses are private and never stored", async () => {
  await seed([]);
  const res = await request(STATS_PATH, { token: adminToken() });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("cache-control") || "", /private/);
  assert.match(res.headers.get("cache-control") || "", /no-store/);
  assert.equal(res.headers.get("pragma"), "no-cache");
});

// ---------------------------------------------------------------------------
// 6. Failure paths
// ---------------------------------------------------------------------------

test("P1-D: a database timeout returns 504 with no partial figures", async () => {
  await seed(buildPopulation(5).students);
  const timeout = Object.assign(new Error("operation exceeded time limit"), { code: 50 });

  faults.findError = timeout;
  const res = await request(`${STATS_PATH}?date=2026-12-01`, { token: adminToken() });
  faults.findError = null;

  assert.equal(res.status, 504);
  assert.equal(res.body.code, "QUERY_TIMEOUT");
  assert.equal(res.body.totalStudents, undefined);
  assert.equal(res.body.day, undefined);
  assert.equal(res.body.month, undefined);
});

test("P1-D: an unexpected database failure returns 500 with no partial figures", async () => {
  await seed(buildPopulation(5).students);

  faults.findError = new Error("synthetic connection failure");
  const atFind = await request(`${STATS_PATH}?date=2026-12-01`, { token: adminToken() });
  faults.findError = null;

  assert.equal(atFind.status, 500);
  assert.equal(atFind.body.code, "INTERNAL_ERROR");
  assert.equal(atFind.body.totalStudents, undefined);
  assert.equal(atFind.body.day, undefined);

  // The same must hold when the failure happens after some documents were read:
  // partial statistics are never reported as complete.
  faults.iterateError = new Error("synthetic mid-stream failure");
  const midStream = await request(`${STATS_PATH}?date=2026-03-15`, { token: adminToken() });
  faults.iterateError = null;

  assert.equal(midStream.status, 500);
  assert.equal(midStream.body.code, "INTERNAL_ERROR");
  assert.equal(midStream.body.totalStudents, undefined);
  assert.equal(midStream.body.day, undefined);
  assert.equal(midStream.body.month, undefined);

  // A mid-stream timeout is a 504, not a silent partial success.
  faults.iterateError = Object.assign(new Error("mid-stream timeout"), { code: 50 });
  const midTimeout = await request(`${STATS_PATH}?date=2026-03-15`, { token: adminToken() });
  faults.iterateError = null;
  assert.equal(midTimeout.status, 504);
  assert.equal(midTimeout.body.code, "QUERY_TIMEOUT");
});

test("P1-D: a failed read is never reported as an empty population", async () => {
  await seed(buildPopulation(5).students);
  faults.findError = new Error("synthetic failure");
  const failed = await request(`${STATS_PATH}?date=2026-12-01`, { token: adminToken() });
  faults.findError = null;

  assert.notEqual(failed.status, 200);
  assert.equal(failed.body.totalStudents, undefined);

  // Control: a genuinely empty population still answers 200 with zeros, so the
  // two situations are distinguishable by the client.
  await seed([]);
  const empty = await request(`${STATS_PATH}?date=2026-12-01`, { token: adminToken() });
  assert.equal(empty.status, 200);
  assert.equal(empty.body.totalStudents, 0);
});

// ---------------------------------------------------------------------------
// 7. Compatibility and route isolation
// ---------------------------------------------------------------------------

test("P1-D: the statistics route does not shadow the list route", async () => {
  await seed(buildPopulation(3).students);

  const list = await request(`${LIST_PATH}?pageSize=5`, { token: adminToken() });
  assert.equal(list.status, 200);
  assert.ok(Array.isArray(list.body.users));
  assert.equal(list.body.totalPopulation, 3);

  const stats = await request(`${STATS_PATH}?date=2000-01-01`, { token: adminToken() });
  assert.equal(stats.status, 200);
  assert.equal(stats.body.totalStudents, 3);

  // /admin/students/stats must not be answered by the list handler.
  assert.equal(stats.body.users, undefined);
  assert.equal(list.body.totalStudents, undefined);
});

test("P1-D: each route factory call keeps its own Router and collection", async () => {
  const factory = require("../../routes/adminStudents.routes");

  const first = factory({ usersCollection });
  const second = factory({ usersCollection });
  assert.notEqual(first, second);
  assert.equal(first.stack.length, 2, "list + statistics handlers");
  assert.equal(second.stack.length, 2);

  const third = factory({ usersCollection, now: () => new Date() });
  assert.equal(first.stack.length, 2, "further factory calls must not append");
  assert.equal(second.stack.length, 2);
  assert.equal(third.stack.length, 2);

  // Two separate applications must answer from their own injected collection.
  const collectionA = db.collection("isolation_a");
  const collectionB = db.collection("isolation_b");
  await collectionA.insertMany([...buildPopulation(3).students, AUTH.admin]);
  await collectionB.insertMany([...buildPopulation(7).students, AUTH.admin]);

  const makeApp = (collection) =>
    createApp({
      usersCollection: collection,
      coursesCollection: db.collection("courses"),
      schedulesCollection: db.collection("schedules"),
      bookingMockCollection: db.collection("bookingMock"),
      reminderDeliveriesCollection: db.collection("reminderDeliveries"),
      client,
      now: () => new Date("2026-11-29T10:00:00.000Z"),
    });

  const appA = await listen(makeApp(collectionA));
  const appB = await listen(makeApp(collectionB));

  try {
    const a = await request(`${STATS_PATH}?date=2000-01-01`, {
      token: adminToken(),
      url: appA.url,
    });
    const b = await request(`${STATS_PATH}?date=2000-01-01`, {
      token: adminToken(),
      url: appB.url,
    });

    assert.equal(a.body.totalStudents, 3);
    assert.equal(b.body.totalStudents, 7);
  } finally {
    // Re-point the shared auth module at the suite collection.
    require("../../middleware/auth").initAuth(usersCollection);
    await collectionA.drop().catch(() => {});
    await collectionB.drop().catch(() => {});
  }
});

test("P1-D: the legacy user list and legacy statistics routes still behave", async () => {
  await seed(buildPopulation(3).students);

  const legacyUsers = await request("/api/v1/admin/users");
  assert.equal(legacyUsers.status, 401);

  const legacyStats = await request("/api/v1/admin/stats/users/mock-types/monthly");
  assert.equal(legacyStats.status, 401);

  const legacyStatsAuth = await request("/api/v1/admin/stats/users/mock-types/monthly", {
    token: adminToken(),
  });
  assert.equal(legacyStatsAuth.status, 200);
  assert.equal(legacyStatsAuth.body.success, true);
  assert.ok(Array.isArray(legacyStatsAuth.body.monthly));
});
