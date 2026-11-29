"use strict";

/**
 * Deterministic synthetic students for the P1-B boundary tests.
 *
 * Rules:
 *   - No real names, emails, phone numbers, passport numbers or transaction
 *     IDs. Every value is obviously synthetic.
 *   - ObjectIds are generated in strictly increasing order from a fixed
 *     timestamp, so `sort({ _id: -1 })` is deterministic across runs.
 *   - Every population can contain one sentinel record that is INSIDE the
 *     population, never beyond its end.
 *   - Sensitive fields are seeded on purpose so the projection test can prove
 *     they are excluded.
 */

const { ObjectId } = require("mongodb");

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

    // Seed noise that must never appear in the response.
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

/**
 * Build a whole population.
 * @returns {{ students: object[], sentinelIndex: number, sentinel: object|null }}
 */
function buildPopulation(size) {
  const sentinelIndex = sentinelIndexFor(size);
  const students = [];
  for (let i = 0; i < size; i += 1) {
    students.push(buildStudent(i, i, i === sentinelIndex));
  }
  return {
    students,
    sentinelIndex,
    sentinel: sentinelIndex >= 0 ? students[sentinelIndex] : null,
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
  insertInBatches,
};
