"use strict";

/**
 * P1-B focused tests - bounded Admin student retrieval.
 *
 * Endpoint under test: GET /api/v1/admin/students
 *
 * Safety: the same hardened harness every hotfix suite uses
 * (tests/support/hotfixTestDb.js). The target must be a disposable loopback
 * replica set on a non-27017 port, supplied through HOTFIX_TEST_MONGODB_URI.
 * The suite drops only the disposable database it created.
 *
 * Scope note: this file covers the P1-B bounded-pagination contract. P1-C adds
 * search, status and accountState to the same endpoint; those behaviours (and
 * their invalid-value handling) are covered by
 * `tests/p1/admin-students-search.test.js`. The only P1-B expectation that P1-C
 * intentionally superseded was "search/status/accountState are unsupported".
 */

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const { ObjectId } = require("mongodb");

const {
  resolveTestMongoUri,
  disposableDbName,
  stripInheritedMongoEnv,
  connectDisposable,
} = require("../support/hotfixTestDb");

const {
  buildPopulation,
  buildStaff,
  insertInBatches,
  objectIdFor,
} = require("./fixtures/students");

const SAFE_LOOPBACK_URI = resolveTestMongoUri();
const TEST_DB_NAME = disposableDbName("p1b");

// Strip inherited production connection settings BEFORE application modules load.
stripInheritedMongoEnv();
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = crypto.randomBytes(32).toString("hex");
delete process.env.CORS_ORIGINS;

const createApp = require("../../app");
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
let server;
let baseUrl;
const faults = { countError: null, findError: null };

/**
 * Test double for controlled failure injection. Delegates everything to the
 * real collection; only `countDocuments`/`find` can be made to throw. This
 * reproduces timeout/500 handling deterministically instead of depending on a
 * slow database.
 */
function withFaults(collection, state) {
  return new Proxy(collection, {
    get(target, prop) {
      if (prop === "countDocuments") {
        return async (...args) => {
          if (state.countError) throw state.countError;
          return target.countDocuments(...args);
        };
      }
      if (prop === "find") {
        return (...args) => {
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

  const collections = {
    usersCollection,
    coursesCollection: db.collection("courses"),
    schedulesCollection: db.collection("schedules"),
    bookingMockCollection: db.collection("bookingMock"),
    reminderDeliveriesCollection: db.collection("reminderDeliveries"),
    client,
  };

  // One app, one route registration. The users collection is a delegating
  // proxy so database failures can be injected deterministically. Mounting
  // the same route factory in a second app would register duplicate handlers,
  // because every route module keeps a module-level Router.
  const proxied = withFaults(usersCollection, faults);
  const main = await listen(createApp({ ...collections, usersCollection: proxied }));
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

/** Replace the database contents with `size` students plus the given accounts. */
async function seed(size, { authWorld = false, staff = true } = {}) {
  await usersCollection.deleteMany({});
  const population = buildPopulation(size);
  await insertInBatches(usersCollection, population.students);

  const extra = [AUTH.admin];
  if (staff) extra.push(...buildStaff());
  if (authWorld) {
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
  await usersCollection.insertMany(extra, { ordered: false });
  return population;
}

async function fetchAllPages(pageSize, token = adminToken()) {
  const ids = [];
  let page = 1;
  let totalPages = 1;
  let safety = 0;
  do {
    const res = await request(
      `/api/v1/admin/students?page=${page}&pageSize=${pageSize}`,
      { token }
    );
    assert.equal(res.status, 200, `page ${page} must succeed`);
    totalPages = res.body.totalPages;
    for (const u of res.body.users) ids.push(String(u._id));
    page += 1;
    safety += 1;
    assert.ok(safety < 500, "pagination did not terminate");
  } while (page <= totalPages);
  return ids;
}

// ---------------------------------------------------------------------------
// Population and pagination
// ---------------------------------------------------------------------------

test("P1-B: default page and pageSize are applied", async () => {
  await seed(501);
  const res = await request("/api/v1/admin/students", { token: adminToken() });

  assert.equal(res.status, 200);
  assert.equal(res.body.page, 1);
  assert.equal(res.body.pageSize, 20);
  assert.equal(res.body.users.length, 20);
  assert.equal(res.body.total, 501);
  assert.equal(res.body.totalPopulation, 501);
  assert.equal(res.body.totalPages, 26);
  assert.equal(res.body.hasMore, true);
  assert.equal(res.body.filters.search, "");
  assert.equal(res.body.filters.status, null);
  assert.equal(res.body.filters.accountState, "all");
  assert.ok(!Number.isNaN(Date.parse(res.body.generatedAt)));
  assert.match(res.headers.get("cache-control") || "", /no-store/);
});

test("P1-B: every supported page size is honoured, nothing is clamped", async () => {
  await seed(500);
  for (const pageSize of [5, 10, 20, 30, 50, 100]) {
    const res = await request(`/api/v1/admin/students?pageSize=${pageSize}`, {
      token: adminToken(),
    });
    assert.equal(res.status, 200, `pageSize ${pageSize}`);
    assert.equal(res.body.pageSize, pageSize);
    assert.equal(res.body.users.length, Math.min(pageSize, 500));
    assert.equal(res.body.totalPages, Math.ceil(500 / pageSize));
  }
});

test("P1-B: exact counts at every required population boundary", async () => {
  for (const size of [0, 1, 500, 501, 9999, 10000, 10001, 10020]) {
    await seed(size);
    const res = await request("/api/v1/admin/students?pageSize=5", {
      token: adminToken(),
    });

    assert.equal(res.status, 200, `size ${size}`);
    assert.equal(res.body.total, size, `total at size ${size}`);
    assert.equal(res.body.totalPopulation, size, `totalPopulation at size ${size}`);
    assert.equal(
      res.body.totalPages,
      Math.max(1, Math.ceil(size / 5)),
      `totalPages at size ${size}`
    );
    assert.equal(res.body.hasMore, size > 5, `hasMore at size ${size}`);
    assert.equal(res.body.users.length, Math.min(5, size), `rows at size ${size}`);
  }
});

test("P1-B: out-of-range pages return 200 with real metadata and no rows", async () => {
  await seed(501);

  const last = await request("/api/v1/admin/students?page=26&pageSize=20", {
    token: adminToken(),
  });
  assert.equal(last.status, 200);
  assert.equal(last.body.users.length, 1);
  assert.equal(last.body.hasMore, false);

  for (const page of [27, 999999]) {
    const res = await request(`/api/v1/admin/students?page=${page}&pageSize=20`, {
      token: adminToken(),
    });
    assert.equal(res.status, 200, `page ${page}`);
    assert.deepEqual(res.body.users, []);
    assert.equal(res.body.page, page);
    assert.equal(res.body.total, 501);
    assert.equal(res.body.totalPages, 26);
    assert.equal(res.body.hasMore, false);
  }
});

test("P1-B: all 10020 students are reachable, ordered, unique, staff excluded", async () => {
  const population = await seed(10020);
  const ids = await fetchAllPages(100);

  assert.equal(ids.length, 10020);
  assert.equal(new Set(ids).size, 10020, "no duplicate rows across pages");
  assert.equal(ids[0], String(population.students[10019]._id));
  assert.equal(ids[ids.length - 1], String(population.students[0]._id));

  // Deterministic descending ObjectId order.
  for (let i = 1; i < ids.length; i += 1) {
    assert.ok(ids[i] < ids[i - 1], `order broken at index ${i}`);
  }

  // Sentinel is inside the population, not beyond it.
  assert.ok(population.sentinelIndex > -1 && population.sentinelIndex < 10020);
  assert.ok(ids.includes(String(population.sentinel._id)), "sentinel reachable");

  // Staff never appear.
  const staff = buildStaff().map((s) => String(s._id));
  for (const staffId of staff) {
    assert.ok(!ids.includes(staffId), `staff ${staffId} leaked into the student list`);
  }
});

test("P1-B: blocked and legacy-status students are included in the population", async () => {
  const population = await seed(40);
  const ids = await fetchAllPages(20);

  const blocked = population.students.find((u) => u.status === "blocked");
  const legacy = population.students.find((u) => u.status === "legacy_status");
  const deleted = population.students.find((u) => u.isDeleted === true);

  assert.ok(blocked && legacy && deleted, "fixtures must cover these states");
  for (const u of [blocked, legacy, deleted]) {
    assert.ok(ids.includes(String(u._id)), `student ${u.status}/${u.isDeleted} is missing`);
  }

  const res = await request("/api/v1/admin/students?pageSize=5", { token: adminToken() });
  assert.equal(res.body.total, 40);
  assert.equal(res.body.totalPopulation, 40);
});

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

test("P1-B: invalid pagination inputs are rejected with explicit 400s", async () => {
  await seed(10);

  const cases = [
    ["?page=0", "INVALID_QUERY"],
    ["?page=-1", "INVALID_QUERY"],
    ["?page=abc", "INVALID_QUERY"],
    ["?page=1.5", "INVALID_QUERY"],
    ["?page=", "INVALID_QUERY"],
    ["?page=99999999999999999999", "INVALID_QUERY"],
    ["?page=9007199254740991", "INVALID_QUERY"],
    ["?pageSize=1", "INVALID_PAGE_SIZE"],
    ["?pageSize=21", "INVALID_PAGE_SIZE"],
    ["?pageSize=0", "INVALID_PAGE_SIZE"],
    ["?pageSize=101", "INVALID_PAGE_SIZE"],
    ["?pageSize=abc", "INVALID_PAGE_SIZE"],
    ["?pageSize=20.5", "INVALID_PAGE_SIZE"],
  ];

  for (const [qs, code] of cases) {
    const res = await request(`/api/v1/admin/students${qs}`, { token: adminToken() });
    assert.equal(res.status, 400, `${qs} must be a 400`);
    assert.equal(res.body.code, code, `${qs} code`);
  }
});

test("P1-B: duplicate, array and object parameters are rejected", async () => {
  await seed(10);

  const cases = [
    "?page=1&page=2",
    "?page[]=1",
    "?page[x]=1",
    "?pageSize[]=20",
  ];

  for (const qs of cases) {
    const res = await request(`/api/v1/admin/students${qs}`, { token: adminToken() });
    assert.equal(res.status, 400, `${qs} must be a 400`);
    assert.equal(res.body.code, "INVALID_QUERY", `${qs} code`);
  }
});

test("P1-B: unsupported and future parameters are rejected, not ignored", async () => {
  await seed(10);

  const cases = [
    ["?role=admin", "POPULATION_FIXED"],
    ["?role=user", "POPULATION_FIXED"],
    ["?sort=name", "UNSUPPORTED_QUERY_PARAMETER"],
    ["?sort=-_id", "UNSUPPORTED_QUERY_PARAMETER"],
    ["?limit=500", "UNSUPPORTED_QUERY_PARAMETER"],
    ["?limit=1000", "UNSUPPORTED_QUERY_PARAMETER"],
    ["?mode=bulk", "UNSUPPORTED_QUERY_PARAMETER"],
    ["?bulk=1", "UNSUPPORTED_QUERY_PARAMETER"],
    ["?unknown=1", "UNSUPPORTED_QUERY_PARAMETER"],
  ];

  for (const [qs, code] of cases) {
    const res = await request(`/api/v1/admin/students${qs}`, { token: adminToken() });
    assert.equal(res.status, 400, `${qs} must be a 400`);
    assert.equal(res.body.code, code, `${qs} code`);
  }
});

// ---------------------------------------------------------------------------
// Data minimisation
// ---------------------------------------------------------------------------

test("P1-B: the response carries only the approved allowlist", async () => {
  await seed(25);
  const res = await request("/api/v1/admin/students?pageSize=5", {
    token: adminToken(),
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.users.length, 5);

  for (const user of res.body.users) {
    assert.deepEqual(Object.keys(user).sort(), ALLOWED_FIELDS, "unexpected field set");
    for (const forbidden of FORBIDDEN_FIELDS) {
      assert.equal(Object.prototype.hasOwnProperty.call(user, forbidden), false, forbidden);
    }
  }
});

test("P1-B: modal-required fields are present and contact-number types preserved", async () => {
  const population = await seed(25);
  const res = await request("/api/v1/admin/students?pageSize=50", {
    token: adminToken(),
  });
  assert.equal(res.status, 200);

  const byId = new Map(res.body.users.map((u) => [String(u._id), u]));
  for (const student of population.students) {
    const row = byId.get(String(student._id));
    assert.ok(row, "every student is returned in one bounded page");
    assert.equal(row.name, student.name);
    assert.equal(row.email, student.email);
    assert.equal(row.passportNumber, student.passportNumber);
    assert.equal(row.transactionId, student.transactionId);
    assert.equal(row.totalMock, student.totalMock);
    assert.equal(typeof row.contactNo, typeof student.contactNo, "contactNo type preserved");
  }
});

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

test("P1-B: authorization fails closed for every non-admin identity", async () => {
  await seed(5, { authWorld: true });

  assert.equal((await request("/api/v1/admin/students")).status, 401, "no token");
  assert.equal(
    (await request("/api/v1/admin/students", { token: "not-a-jwt" })).status,
    401,
    "invalid token"
  );
  assert.equal(
    (await request("/api/v1/admin/students", {
      token: mint(ADMIN_ID, {}, { expiresIn: -60 }),
    })).status,
    401,
    "expired token"
  );
  assert.equal(
    (await request("/api/v1/admin/students", { token: mint(AUTH.blockedAdmin._id) })).status,
    401,
    "blocked admin"
  );
  assert.equal(
    (await request("/api/v1/admin/students", { token: mint(AUTH.deletedAdmin._id) })).status,
    401,
    "deleted admin"
  );
  assert.equal(
    (await request("/api/v1/admin/students", { token: mint(AUTH.stale._id) })).status,
    401,
    "stale token after password change"
  );
  assert.equal(
    (await request("/api/v1/admin/students", { token: mint("not-an-object-id") })).status,
    403,
    "unverifiable identity"
  );
  assert.equal(
    (await request("/api/v1/admin/students", { token: mint(AUTH.student._id) })).status,
    403,
    "student"
  );
  assert.equal(
    (await request("/api/v1/admin/students", { token: mint(AUTH.bdm._id) })).status,
    403,
    "bdm"
  );
  assert.equal(
    (await request("/api/v1/admin/students", { token: mint(AUTH.teacher._id) })).status,
    403,
    "teacher"
  );
  assert.equal(
    (await request("/api/v1/admin/students", {
      token: mint(AUTH.demoted._id, { role: "admin" }),
    })).status,
    403,
    "demoted admin with a stale admin claim"
  );
  assert.equal(
    (await request("/api/v1/admin/students", { token: adminToken() })).status,
    200,
    "current admin"
  );
});

// ---------------------------------------------------------------------------
// Errors and timeouts
// ---------------------------------------------------------------------------

test("P1-B: database timeout maps to 504 and failures never fake a zero total", async () => {
  await seed(3);
  const token = adminToken();
  const path = `/api/v1/admin/students?pageSize=5`;

  try {
    faults.countError = Object.assign(new Error("synthetic timeout"), { code: 50 });
    let res = await request(path, { token });
    assert.equal(res.status, 504);
    assert.equal(res.body.code, "QUERY_TIMEOUT");
    assert.equal(res.body.users, undefined);
    assert.equal(res.body.total, undefined);

    faults.countError = new Error("synthetic count failure");
    res = await request(path, { token });
    assert.equal(res.status, 500);
    assert.equal(res.body.code, "INTERNAL_ERROR");
    assert.equal(res.body.total, undefined, "a failure must not look like total: 0");

    faults.countError = null;
    faults.findError = Object.assign(new Error("synthetic find timeout"), { code: 50 });
    res = await request(path, { token });
    assert.equal(res.status, 504);
    assert.equal(res.body.code, "QUERY_TIMEOUT");

    faults.findError = new Error("synthetic find failure");
    res = await request(path, { token });
    assert.equal(res.status, 500);
    assert.equal(res.body.code, "INTERNAL_ERROR");
    assert.equal(res.body.total, undefined);

    assert.equal(String(JSON.stringify(res.body)).includes("stack"), false);
  } finally {
    faults.countError = null;
    faults.findError = null;
  }
});

// ---------------------------------------------------------------------------
// Legacy compatibility (focused; full matrix stays in P1-H)
// ---------------------------------------------------------------------------

test("P1-B: the legacy /admin/users contract still behaves exactly as before", async () => {
  await seed(10020);
  const token = adminToken();

  const unauth = await request("/api/v1/admin/users?page=1&limit=1000&role=user");
  assert.equal(unauth.status, 401, "legacy route still requires auth");

  // Above the 10 000 bulk ceiling: still the silent 500-row cap + true total.
  const bulk = await request("/api/v1/admin/users?page=1&limit=1000&role=user", { token });
  assert.equal(bulk.status, 200);
  assert.equal(bulk.body.users.length, 500);
  assert.equal(bulk.body.total, 10020);
  assert.deepEqual(Object.keys(bulk.body).sort(), ["total", "users"]);

  // The ordinary paged branch is unchanged too.
  const paged = await request("/api/v1/admin/users?page=1&limit=500&role=user", { token });
  assert.equal(paged.status, 200);
  assert.equal(paged.body.users.length, 500);
  assert.equal(paged.body.total, 10020);

  // The new route exists alongside it and is not shadowed.
  const fresh = await request("/api/v1/admin/students?pageSize=5", { token });
  assert.equal(fresh.status, 200);
  assert.equal(fresh.body.totalPopulation, 10020);
});
