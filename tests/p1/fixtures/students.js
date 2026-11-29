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

/** Marker for "this field is deliberately absent", not null. */
const OMIT = Symbol("omit");

/** Insert docs in bounded batches so 10k+ fixtures stay fast. */
async function insertInBatches(collection, docs, batchSize = 1000) {
  for (let i = 0; i < docs.length; i += batchSize) {
    await collection.insertMany(docs.slice(i, i + batchSize), { ordered: false });
  }
}

function secondsOfIso(iso) {
  return Math.floor(Date.parse(iso) / 1000);
}

/** A 24-character ObjectId hex string whose first 4 bytes are `iso`'s seconds. */
function objectIdHexAt(iso, counter = 0) {
  return secondsOfIso(iso).toString(16).padStart(8, "0") + counter.toString(16).padStart(16, "0");
}

function objectIdAt(iso, counter = 0) {
  return new ObjectId(objectIdHexAt(iso, counter));
}

/**
 * Contact-number representations the Admin table's `String(contactNo || "")`
 * treats as the empty string. Every other searchable field is digit-free and
 * avoids the tokens "0", "false", "nan" and "object", so a match can only come
 * from `contactNo`.
 */
function buildContactFalsyFixtures() {
  const base = (key, contact) => {
    const doc = {
      _id: objectIdFor(600000 + CONTACT_KEY_ORDER.indexOf(key)),
      name: `Contact Probe ${key}`,
      email: `contact.probe.${key.toLowerCase()}@example.test`,
      transactionId: `CPX-${key.toUpperCase()}`,
      passportNumber: `PX-CP-${key.toUpperCase()}`,
      status: "active",
      isDeleted: false,
      createdAt: new Date(BASE_MS),
      role: "user",
    };
    if (contact !== OMIT) doc.contactNo = contact;
    return doc;
  };

  const falsy = [
    base("Alpha", 0),
    base("Bravo", -0),
    base("Charlie", false),
    base("Delta", NaN),
    base("Echo", ""),
    base("Foxtrot", null),
    base("Golf", OMIT),
    base("Hotel", Long.fromNumber(0)),
  ];

  // Controls: non-falsy representations that MUST stay searchable.
  const controls = [
    base("India", 1700000001),
    base("Juliett", "01700-000002"),
    base("Kilo", "0012345"),
  ];

  // Documented divergence: Decimal128 reaches the browser as an object, so the
  // dashboard searches "[object Object]"; MongoDB renders it as "0".
  const divergences = [base("Lima", Decimal128.fromString("0"))];

  return { falsy, controls, divergences };
}

const CONTACT_KEY_ORDER = [
  "Alpha",
  "Bravo",
  "Charlie",
  "Delta",
  "Echo",
  "Foxtrot",
  "Golf",
  "Hotel",
  "India",
  "Juliett",
  "Kilo",
  "Lima",
];

/**
 * Registration-date representations for the statistics suite.
 *
 * `expectInstant` is the absolute instant the Admin dashboard's `getCreatedDate`
 * would produce for that record, stated literally. The test converts it to a
 * Dhaka day/month with its own arithmetic and groups the fixtures, so the
 * expected counts never come from the production code path. `null` means "no
 * usable registration date": the record must still count towards totalStudents.
 *
 * `idIso` is the identifier's embedded timestamp. It is deliberately outside
 * the fixture month unless the fixture is testing the identifier fallback.
 */
function buildRegistrationDateFixtures() {
  const specs = [
    {
      key: "bson-date-in-selected-day",
      createdAt: new Date("2026-03-15T06:00:00.000Z"),
      idIso: "2026-12-01T00:00:00.000Z",
      expectInstant: "2026-03-15T06:00:00.000Z",
    },
    {
      key: "bson-date-just-before-dhaka-midnight",
      createdAt: new Date("2026-03-14T17:59:59.999Z"),
      idIso: "2026-12-01T00:00:00.000Z",
      expectInstant: "2026-03-14T17:59:59.999Z",
    },
    {
      key: "bson-date-exactly-dhaka-midnight",
      createdAt: new Date("2026-03-14T18:00:00.000Z"),
      idIso: "2026-12-01T00:00:00.000Z",
      expectInstant: "2026-03-14T18:00:00.000Z",
    },
    {
      key: "bson-date-just-after-dhaka-midnight",
      createdAt: new Date("2026-03-14T18:00:00.001Z"),
      idIso: "2026-12-01T00:00:00.000Z",
      expectInstant: "2026-03-14T18:00:00.001Z",
    },
    {
      key: "iso-string-with-z",
      createdAt: "2026-03-15T09:00:00.000Z",
      idIso: "2026-12-01T00:00:00.000Z",
      expectInstant: "2026-03-15T09:00:00.000Z",
    },
    {
      key: "iso-string-with-offset",
      createdAt: "2026-03-15T09:00:00+06:00",
      idIso: "2026-12-01T00:00:00.000Z",
      expectInstant: "2026-03-15T03:00:00.000Z",
    },
    {
      key: "date-only-string",
      createdAt: "2026-03-15",
      idIso: "2026-12-01T00:00:00.000Z",
      expectInstant: "2026-03-15T00:00:00.000Z",
    },
    {
      key: "naive-datetime-string",
      createdAt: "2026-03-15T10:00:00",
      idIso: "2026-12-01T00:00:00.000Z",
      expectInstant: "2026-03-15T04:00:00.000Z",
    },
    {
      key: "naive-datetime-with-space",
      createdAt: "2026-03-15 10:00:00",
      idIso: "2026-12-01T00:00:00.000Z",
      expectInstant: "2026-03-15T04:00:00.000Z",
    },
    {
      key: "naive-datetime-with-millis",
      createdAt: "2026-03-15T23:30:00.250",
      idIso: "2026-12-01T00:00:00.000Z",
      expectInstant: "2026-03-15T17:30:00.250Z",
    },
    {
      key: "epoch-milliseconds",
      createdAt: Date.parse("2026-03-15T06:00:00.000Z"),
      idIso: "2026-12-01T00:00:00.000Z",
      expectInstant: "2026-03-15T06:00:00.000Z",
    },
    {
      key: "numeric-zero-falls-back",
      createdAt: 0,
      idIso: "2026-03-15T00:00:00.000Z",
      expectInstant: "2026-03-15T00:00:00.000Z",
    },
    {
      key: "boolean-false-falls-back",
      createdAt: false,
      idIso: "2026-03-10T00:00:00.000Z",
      expectInstant: "2026-03-10T00:00:00.000Z",
    },
    {
      key: "empty-string-falls-back",
      createdAt: "",
      idIso: "2026-02-20T00:00:00.000Z",
      expectInstant: "2026-02-20T00:00:00.000Z",
    },
    {
      key: "missing-created-at-falls-back",
      createdAt: OMIT,
      idIso: "2026-03-31T18:30:00.000Z",
      expectInstant: "2026-03-31T18:30:00.000Z",
    },
    {
      key: "null-created-at-falls-back",
      createdAt: null,
      idIso: "2026-01-01T00:00:00.000Z",
      expectInstant: "2026-01-01T00:00:00.000Z",
    },
    {
      key: "invalid-string-falls-back",
      createdAt: "not a date",
      idIso: "2026-03-15T12:00:00.000Z",
      expectInstant: "2026-03-15T12:00:00.000Z",
    },
    {
      key: "out-of-range-date-only-rolls-over",
      createdAt: "2026-02-30",
      idIso: "2026-12-01T00:00:00.000Z",
      expectInstant: "2026-03-02T00:00:00.000Z",
    },
    {
      key: "created-at-wins-over-identifier",
      createdAt: new Date("2026-03-15T06:00:00.000Z"),
      idIso: "2026-03-20T00:00:00.000Z",
      expectInstant: "2026-03-15T06:00:00.000Z",
    },
    {
      key: "month-end-last-instant",
      createdAt: new Date("2026-03-31T17:59:59.999Z"),
      idIso: "2026-12-01T00:00:00.000Z",
      expectInstant: "2026-03-31T17:59:59.999Z",
    },
    {
      key: "first-instant-of-next-month",
      createdAt: new Date("2026-03-31T18:00:00.000Z"),
      idIso: "2026-12-01T00:00:00.000Z",
      expectInstant: "2026-03-31T18:00:00.000Z",
    },
    {
      key: "december-to-january",
      createdAt: new Date("2026-12-31T20:00:00.000Z"),
      idIso: "2026-12-01T00:00:00.000Z",
      expectInstant: "2026-12-31T20:00:00.000Z",
    },
    {
      key: "leap-day-2028",
      createdAt: new Date("2028-02-29T06:00:00.000Z"),
      idIso: "2026-12-01T00:00:00.000Z",
      expectInstant: "2028-02-29T06:00:00.000Z",
    },
    {
      key: "string-identifier-fallback",
      createdAt: OMIT,
      idString: objectIdHexAt("2026-03-15T00:00:00.000Z", 7),
      expectInstant: "2026-03-15T00:00:00.000Z",
    },
    {
      key: "unusable-identifier",
      createdAt: OMIT,
      idString: "abc",
      expectInstant: null,
    },
    {
      key: "invalid-identifier-hex",
      createdAt: OMIT,
      idString: "zzzzzzzz",
      expectInstant: null,
    },
  ];

  return specs.map((spec, index) => {
    const id =
      spec.idString !== undefined
        ? spec.idString
        : objectIdAt(spec.idIso, 1 + index);
    const doc = {
      _id: id,
      name: `Registration Probe ${String(index).padStart(2, "0")}`,
      email: `registration.probe.${index}@example.test`,
      transactionId: `RPX-${String(index).padStart(2, "0")}`,
      status: "active",
      isDeleted: false,
      role: "user",
    };
    if (spec.createdAt !== OMIT) doc.createdAt = spec.createdAt;
    return { key: spec.key, doc, expectInstant: spec.expectInstant };
  });
}

/**
 * A lightweight population for scalability checks. Only the fields the
 * statistics and list endpoints read are populated, so 50 000 records stay
 * cheap to insert. `perDay` records share one UTC day, which makes the expected
 * daily count a plain arithmetic fact.
 */
function buildScalabilityPopulation(size, { startIso, perDay = 100, sentinelIndexes = [] } = {}) {
  const startMs = Date.parse(startIso || "2026-01-01T00:00:00.000Z");
  const sentinels = new Set(sentinelIndexes);
  const docs = [];
  for (let i = 0; i < size; i += 1) {
    const dayOffset = Math.floor(i / perDay);
    const doc = {
      _id: objectIdFor(2000000 + i),
      role: "user",
      createdAt: new Date(startMs + dayOffset * 86400000 + (i % perDay) * 1000),
    };
    if (sentinels.has(i)) {
      doc.name = `Scalability Sentinel ${i}`;
      doc.transactionId = `SCALE-SENTINEL-${i}`;
    }
    docs.push(doc);
  }
  return docs;
}

module.exports = {
  BASE_MS,
  STATUSES,
  OMIT,
  objectIdFor,
  objectIdAt,
  objectIdHexAt,
  sentinelIndexFor,
  buildStudent,
  buildPopulation,
  buildStaff,
  buildSearchStaff,
  buildSearchFixtures,
  buildContactFalsyFixtures,
  buildRegistrationDateFixtures,
  buildScalabilityPopulation,
  insertInBatches,
};
