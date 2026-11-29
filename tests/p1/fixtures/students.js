"use strict";

/**
 * Deterministic synthetic students for the Phase 1 endpoint tests.
 *
 * Rules:
 *   - No real names, emails, phone numbers, passport numbers or transaction
 *     IDs. Every value is obviously synthetic.
 *   - ObjectIds are generated in strictly increasing order from a fixed
 *     timestamp, so `sort({ _id: -1 })` is deterministic across runs.
 *   - Every population can contain sentinel records that are INSIDE the
 *     population, never beyond its end.
 *   - Sensitive fields are seeded on purpose so the projection test can prove
 *     they are excluded.
 *   - Search-filter fixtures cover every account-state representation the
 *     Admin table can meet, including mixed types.
 */

const { ObjectId, Decimal128, Long } = require("mongodb");

// 2026-12-01T00:00:00Z. Fixed so ObjectIds are reproducible.
const BASE_SECONDS = 1764547200;
const BASE_MS = BASE_SECONDS * 1000;

const STATUSES = ["active", "checked", "completed", "blocked", "legacy_status"];

function objectIdFor(seq) {
  const timestamp = BASE_SECONDS.toString(16).padStart(8, "0");
  const counter = seq.toString(16).padStart(16, "0");
  return new ObjectId(timestamp + counter);
}

function pad(index) {
  return String(index).padStart(4, "0");
}

/** Position of the sentinel inside the population (never equal to size). */
function sentinelIndexFor(size) {
  if (!Number.isInteger(size) || size <= 0) return -1;
  return Math.min(size - 1, Math.floor(size * 0.618));
}

/** Noise that must never appear in a response. */
function sensitiveNoise(index) {
  return {
    password: "$2b$10$synthetic.hash.not.real",
    secretToken: "synthetic-secret-token",
    sex: "unspecified",
    dateOfBirth: "1990-01-01",
    profileEditNote: "synthetic note",
    profileChangeRequestStatus: "default",
    resultsBySchedule: { syntheticSchedule: { L: 7 } },
    feedbackStatusBySchedule: { syntheticSchedule: true },
    adminSectionBySchedule: { syntheticSchedule: "synthetic" },
    trfEmailsBySchedule: { syntheticSchedule: true },
    mocks: [{ transactionId: `MOCK-${pad(index)}`, mock: 1 }],
  };
}

function buildStudent(index, seq, isSentinel = false) {
  const id = objectIdFor(seq);
  const contactNo =
    index % 2 === 0 ? 1700000000 + index : `01700-${String(index).padStart(6, "0")}`;

  return {
    _id: id,
    name: isSentinel ? `Sentinel Student ${index}` : `Synthetic Student ${pad(index)}`,
    email: isSentinel ? `sentinel.${index}@example.test` : `student${pad(index)}@example.test`,
    contactNo,
    transactionId: isSentinel ? `SENTINEL-TXN-${index}` : `TXN-${pad(index)}`,
    passportNumber: `PX${pad(index)}`,
    status: STATUSES[index % STATUSES.length],
    isDeleted: index % 10 === 0,
    createdAt: new Date(BASE_MS + index * 30 * 60 * 1000),
    mock: index % 7,
    totalMock: (index % 7) + 3,
    mockType: "IELTS",
    testType: "Academic",
    testSystem: "N/A",
    role: "user",
    ...sensitiveNoise(index),
  };
}

/**
 * Build a whole population.
 *
 * `sentinelIndexes` places sentinels at explicit positions (used by the Phase 1
 * reachability test, which needs one beyond the first 500 rows and one beyond
 * the first 10 000). Without it, the single historical sentinel position is
 * used so the P1-B assertions keep their meaning.
 *
 * @returns {{ students: object[], sentinelIndex: number, sentinel: object|null,
 *             sentinels: Array<{ index: number, doc: object }> }}
 */
function buildPopulation(size, { sentinelIndexes } = {}) {
  let indexes;
  if (sentinelIndexes) {
    indexes = [
      ...new Set(
        sentinelIndexes.filter((i) => Number.isInteger(i) && i >= 0 && i < size)
      ),
    ].sort((a, b) => a - b);
  } else {
    const single = sentinelIndexFor(size);
    indexes = single >= 0 ? [single] : [];
  }

  const students = [];
  for (let i = 0; i < size; i += 1) {
    students.push(buildStudent(i, i, indexes.includes(i)));
  }

  const sentinels = indexes.map((index) => ({ index, doc: students[index] }));
  return {
    students,
    sentinelIndex: indexes.length ? indexes[0] : -1,
    sentinel: indexes.length ? students[indexes[0]] : null,
    sentinels,
  };
}

/** Staff records that must never appear in the student population. */
function buildStaff() {
  return [
    {
      _id: objectIdFor(900001),
      name: "Synthetic Admin",
      email: "admin.synthetic@example.test",
      role: "admin",
      status: "active",
      isDeleted: false,
      createdAt: new Date(BASE_MS),
      password: "$2b$10$synthetic.admin",
    },
    {
      _id: objectIdFor(900002),
      name: "Synthetic BDM",
      email: "bdm.synthetic@example.test",
      role: "bdm",
      status: "active",
      isDeleted: false,
      createdAt: new Date(BASE_MS),
      password: "$2b$10$synthetic.bdm",
    },
    {
      _id: objectIdFor(900003),
      name: "Synthetic Teacher",
      email: "teacher.synthetic@example.test",
      role: "teacher",
      status: "active",
      isDeleted: false,
      createdAt: new Date(BASE_MS),
      password: "$2b$10$synthetic.teacher",
    },
    {
      // A blocked staff member is still staff, not a student.
      _id: objectIdFor(900004),
      name: "Synthetic Blocked Teacher",
      email: "teacher.blocked.synthetic@example.test",
      role: "teacher",
      status: "blocked",
      isDeleted: true,
      createdAt: new Date(BASE_MS),
      password: "$2b$10$synthetic.teacher",
    },
  ];
}

/**
 * Staff records for the search suite, including one that duplicates a student's
 * name, email, transaction id and contact number. Searching for the student
 * must never surface it: the population is fixed to `role: "user"`.
 */
function buildSearchStaff() {
  return [
    ...buildStaff(),
    {
      _id: objectIdFor(900010),
      name: "Synthetic Student Alpha",
      email: "alpha.student@example.test",
      transactionId: "TXN-2026-ABC123",
      contactNo: 1700000001,
      passportNumber: "PX-ALPHA-0001",
      role: "admin",
      status: "active",
      isDeleted: false,
      createdAt: new Date(BASE_MS),
      password: "$2b$10$synthetic.admin",
    },
  ];
}

/**
 * Search / status / account-state fixtures. Each entry is deliberately unique
 * in at least one searchable field, and the account-state column covers every
 * representation the Admin table's `Boolean(isDeleted)` can meet.
 *
 * `omitStatus` / `omitIsDeleted` produce genuinely missing fields, not null.
 */
const SEARCH_FIXTURE_SPECS = [
  {
    key: "alpha",
    name: "Synthetic Student Alpha",
    email: "alpha.student@example.test",
    transactionId: "TXN-2026-ABC123",
    contactNo: 1700000001, // numeric
    passportNumber: "PX-ALPHA-0001",
    status: "active",
    isDeleted: false,
  },
  {
    key: "beta",
    name: "Synthetic Student Beta",
    email: "beta.student@example.test",
    transactionId: "TXN-2026-XYZ999",
    contactNo: "01700-000002", // formatted string
    passportNumber: "PX-BETA-0002",
    status: "checked",
    isDeleted: true,
  },
  {
    key: "gamma",
    name: "Synthetic Student Gamma",
    email: "gamma.student@example.test",
    transactionId: "TXN-2026-GAMMA7",
    contactNo: "0012345", // leading zeros
    passportNumber: "PX-GAMMA-0003",
    status: "completed",
    isDeleted: null,
  },
  {
    key: "metachars",
    name: "Synthetic (Alpha) [Beta] *Plus*",
    email: "plus+tag@example.test",
    transactionId: "TXN.2026+ABC?123",
    contactNo: "01700-000004",
    passportNumber: "PX-META-0004",
    status: "active",
    isDeleted: 0,
  },
  {
    key: "numericOne",
    name: "Numeric One State",
    email: "numeric1@example.test",
    transactionId: "TXN-2026-N001",
    contactNo: 1700000005,
    passportNumber: "PX-N1",
    status: "checked",
    isDeleted: 1,
  },
  {
    key: "emptyString",
    name: "Empty String State",
    email: "emptystr@example.test",
    transactionId: "TXN-2026-E001",
    contactNo: "01700-000006",
    passportNumber: "PX-E1",
    status: "completed",
    isDeleted: "",
  },
  {
    key: "stringYes",
    name: "String Yes State",
    email: "stryes@example.test",
    transactionId: "TXN-2026-S001",
    contactNo: "01700-000007",
    passportNumber: "PX-S1",
    status: "active",
    isDeleted: "yes",
  },
  {
    key: "stringFalse",
    name: "String False State",
    email: "strfalse@example.test",
    transactionId: "TXN-2026-S002",
    contactNo: "01700-000008",
    passportNumber: "PX-S2",
    status: "checked",
    isDeleted: "false",
  },
  {
    key: "stringZero",
    name: "String Zero State",
    email: "strzero@example.test",
    transactionId: "TXN-2026-S003",
    contactNo: "01700-000009",
    passportNumber: "PX-S3",
    status: "completed",
    isDeleted: "0",
  },
  {
    key: "missingState",
    name: "Missing State",
    email: "missing@example.test",
    transactionId: "TXN-2026-M001",
    contactNo: "01700-000010",
    passportNumber: "PX-M1",
    status: "legacy_status",
    omitIsDeleted: true,
  },
  {
    key: "arrayState",
    name: "Array State",
    email: "array@example.test",
    transactionId: "TXN-2026-A001",
    contactNo: "01700-000011",
    passportNumber: "PX-A1",
    status: "blocked",
    isDeleted: [],
  },
  {
    key: "objectState",
    name: "Object State",
    email: "object@example.test",
    transactionId: "TXN-2026-O001",
    contactNo: "01700-000012",
    passportNumber: "PX-O1",
    status: "active",
    isDeleted: {},
  },
  {
    key: "decimalZero",
    name: "Decimal Zero State",
    email: "dec0@example.test",
    transactionId: "TXN-2026-D001",
    contactNo: "01700-000013",
    passportNumber: "PX-D1",
    status: "active",
    isDeleted: Decimal128.fromString("0"),
  },
  {
    key: "decimalOne",
    name: "Decimal One State",
    email: "dec1@example.test",
    transactionId: "TXN-2026-D002",
    contactNo: "01700-000014",
    passportNumber: "PX-D2",
    status: "checked",
    isDeleted: Decimal128.fromString("1"),
  },
  {
    key: "longZero",
    name: "Long Zero State",
    email: "long0@example.test",
    transactionId: "TXN-2026-L001",
    contactNo: "01700-000015",
    passportNumber: "PX-L1",
    status: "completed",
    isDeleted: Long.fromNumber(0),
  },
  {
    key: "nanState",
    name: "NaN State",
    email: "nan@example.test",
    transactionId: "TXN-2026-NAN1",
    contactNo: "01700-000016",
    passportNumber: "PX-NA1",
    status: "active",
    isDeleted: NaN,
  },
  {
    key: "passportOnly",
    name: "Passport Only Holder",
    email: "passportonly@example.test",
    transactionId: "TXN-2026-P001",
    contactNo: "01700-000017",
    passportNumber: "PASSPORT-ZZZ-777",
    status: "checked",
    isDeleted: false,
  },
  {
    key: "statusMissing",
    name: "Status Missing",
    email: "statusmissing@example.test",
    transactionId: "TXN-2026-SM01",
    contactNo: "01700-000018",
    passportNumber: "PX-SM1",
    omitStatus: true,
    isDeleted: false,
  },
];

function buildSearchFixtures() {
  return SEARCH_FIXTURE_SPECS.map((spec, index) => {
    const doc = {
      _id: objectIdFor(700000 + index),
      name: spec.name,
      email: spec.email,
      transactionId: spec.transactionId,
      contactNo: spec.contactNo,
      passportNumber: spec.passportNumber,
      createdAt: new Date(BASE_MS + (100000 + index) * 60 * 1000),
      mock: index % 5,
      totalMock: (index % 5) + 2,
      mockType: "IELTS",
      testType: "Academic",
      testSystem: "N/A",
      role: "user",
      password: "$2b$10$synthetic.hash.not.real",
      secretToken: "synthetic-secret-token",
      mocks: [{ transactionId: `MOCK-SEARCH-${index}`, mock: 1 }],
    };
    if (!spec.omitStatus) doc.status = spec.status;
    if (!spec.omitIsDeleted) doc.isDeleted = spec.isDeleted;
    return doc;
  });
}

/** Insert docs in bounded batches so 10k+ fixtures stay fast. */
async function insertInBatches(collection, docs, batchSize = 1000) {
  for (let i = 0; i < docs.length; i += batchSize) {
    await collection.insertMany(docs.slice(i, i + batchSize), { ordered: false });
  }
}

module.exports = {
  BASE_MS,
  STATUSES,
  objectIdFor,
  sentinelIndexFor,
  buildStudent,
  buildPopulation,
  buildStaff,
  buildSearchStaff,
  buildSearchFixtures,
  insertInBatches,
};
