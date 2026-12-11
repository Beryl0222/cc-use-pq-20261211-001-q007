import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { issue, preview, trace, traceScope, verify, type Inputs } from "../src/dispatch/archive.js";
import { compareHandoffs } from "../src/dispatch/revisions.js";
import { BookIntake } from "../src/wire/book.js";
import { FrameReader, encodeFrame, hash } from "../src/wire/frame.js";
import { contents } from "../src/wire/book.js";

const cliPath = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");

function piece(object: string, crate: string, seal: string, number: number, mass = 500) {
  return { type: "piece" as const, number, object, crate, seal, mass, condition: "clear" as const,
    note: "交接册计数页复核：瓷盘与展签 " + object };
}

const frontEntries = [
  piece("VaseF1", "CrateFront", "SealFront", 1),
  piece("PlateF2", "CrateFront", "SealFront", 2),
];
const backEntries = [
  piece("VaseB1", "CrateBack", "SealBack", 3),
  piece("BowlB2", "CrateBack", "SealBack", 4),
];
const allEntries = [...frontEntries, ...backEntries];
const digestEntry = (entry: unknown) => hash(JSON.stringify(entry));
const frontProof = contents(frontEntries.map(digestEntry));
const backProof = contents(backEntries.map(digestEntry));
const fullProof = contents(allEntries.map(digestEntry));

const catalogData = {
  version: 1,
  edition: "PQ-007",
  loans: [{
    book: "JointTome", lender: "MuseumA", receiver: "Atrium", from: 5, to: 240, deposit: 10,
    pieces: [
      { object: "VaseF1", crate: "CrateFront", mass: 500, tolerance: 15, display: "Label-VaseF1" },
      { object: "PlateF2", crate: "CrateFront", mass: 500, tolerance: 15, display: "Label-PlateF2" },
      { object: "VaseB1", crate: "CrateBack", mass: 500, tolerance: 15, display: "Label-VaseB1" },
      { object: "BowlB2", crate: "CrateBack", mass: 500, tolerance: 15, display: "Label-BowlB2" },
    ],
  }],
  crates: [
    { crate: "CrateFront", seal: "SealFront", owner: "MuseumA", capacity: 1100 },
    { crate: "CrateBack", seal: "SealBack", owner: "MuseumA", capacity: 1100 },
  ],
  facilities: [
    { owner: "Atrium", bay: "Main", maximumMass: 4000, windows: [{ from: 45, to: 220 }] },
    { owner: "Atrium", bay: "Small", maximumMass: 800, windows: [{ from: 45, to: 220 }] },
  ],
};

const planData = {
  requests: [
    { id: "FrontCrateSlot", book: "JointTome", crate: "CrateFront", handling: "reserved",
      options: [{ bay: "Main", from: 60, to: 74 }] },
    { id: "BackCrateSlot", book: "JointTome", crate: "CrateBack", handling: "ordinary",
      options: [{ bay: "Main", from: 100, to: 112 }] },
  ],
  unavailable: [],
};

const bookOnlyPlan = {
  requests: [
    { id: "WholeTomeSlot", book: "JointTome", handling: "ordinary",
      options: [{ bay: "Main", from: 60, to: 74 }] },
  ],
  unavailable: [],
};

const receiptsData = { receipts: [
  { receipt: "FrontScopeSeal", book: "JointTome", crate: "CrateFront", museum: "Atrium",
    seal: "SealFront", proof: frontProof, minute: 20, state: "confirmed" },
  { receipt: "FullFrontSeal", book: "JointTome", crate: "CrateFront", museum: "Atrium",
    seal: "SealFront", proof: fullProof, minute: 29, state: "confirmed" },
  { receipt: "FullBackSeal", book: "JointTome", crate: "CrateBack", museum: "Atrium",
    seal: "SealBack", proof: fullProof, minute: 29, state: "confirmed" },
] };

function damagedCountPageFile(): Buffer {
  return Buffer.concat([
    encodeFrame({ type: "open", book: "JointTome", lender: "MuseumA", received: 10 }),
    ...allEntries.map(encodeFrame),
    // The latter crate's count page is unreadable: declared count and digest fail.
    encodeFrame({ type: "close", count: 3, contents: "0".repeat(64) }),
  ]);
}

function replacementFile(received = 27, entries: unknown[] = allEntries): Buffer {
  const proof = contents(entries.map(digestEntry));
  return Buffer.concat([
    encodeFrame({ type: "open", book: "JointTome", lender: "MuseumA", received }),
    ...entries.map(encodeFrame),
    encodeFrame({ type: "close", count: entries.length, contents: proof }),
  ]);
}

async function scenarioDirectory(t: { after: (fn: () => void) => void }, extraStreams?: Array<{ source: string; file: string }>) {
  const root = await mkdtemp(join(tmpdir(), "pq007-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = (name: string) => join(root, name);
  const json = async (name: string, data: unknown) => writeFile(path(name), JSON.stringify(data));
  await writeFile(path("damaged.book"), damagedCountPageFile());
  await writeFile(path("replacement.book"), replacementFile());
  const streams = [
    { source: "DamagedTome", file: "damaged.book" },
    { source: "ReplacementTome", file: "replacement.book" },
    ...(extraStreams ?? []),
  ];
  await json("inventory.json", { streams });
  await json("catalog.json", catalogData);
  await json("receipts.json", receiptsData);
  await json("plan.json", planData);
  const inputs: Inputs = { catalog: path("catalog.json"), receipts: path("receipts.json"),
    inventory: path("inventory.json"), plan: path("plan.json"), width: 128 };
  return { root, path, json, inputs };
}

function intake(bytes: Buffer) {
  const desk = new BookIntake();
  const reader = new FrameReader("Scenario", item => desk.receive(item));
  reader.push(bytes);
  reader.finish();
  desk.finish();
  return desk;
}

test("a broken count page still recovers ordinal-contiguous crate scopes with proofs and byte spans", () => {
  const openFrame = encodeFrame({ type: "open", book: "JointTome", lender: "MuseumA", received: 10 });
  const damaged = Buffer.concat([openFrame, ...allEntries.map(encodeFrame),
    encodeFrame({ type: "close", count: 3, contents: "0".repeat(64) })]);
  const desk = intake(damaged);
  assert.equal(desk.books.length, 0, "damaged closure must not emit a complete book");
  assert.deepEqual(desk.faults.map(row => row.reason), ["book count or digest not verified"]);
  assert.equal(desk.recovered.length, 1);
  const recovered = desk.recovered[0];
  assert.equal(recovered.book, "JointTome");
  assert.equal(recovered.reason, "book count or digest not verified");
  assert.deepEqual(recovered.scopes.map(scope => [scope.crate, scope.ordinalFrom, scope.ordinalTo, scope.proof]), [
    ["CrateFront", 1, 2, frontProof],
    ["CrateBack", 3, 4, backProof],
  ]);
  const frontScope = recovered.scopes[0];
  assert.equal(frontScope.span.start, openFrame.length, "first scope begins after the open frame");
  assert.ok(frontScope.span.end > frontScope.span.start);
  // The scope bytes are exactly the original frames of that crate's pieces.
  assert.equal(damaged.subarray(frontScope.span.start, frontScope.span.end).toString("utf8").includes("VaseF1"), true);

  // A wire-corrupt count page (mis-framed footer) recovers the same scopes.
  const wireBroken = Buffer.concat([
    openFrame,
    ...allEntries.map(encodeFrame),
    Buffer.from("5:badclose\n"),
  ]);
  const wireDesk = intake(wireBroken);
  assert.equal(wireDesk.books.length, 0);
  assert.equal(wireDesk.recovered.length, 1);
  assert.deepEqual(wireDesk.recovered[0].scopes.map(scope => scope.crate), ["CrateFront", "CrateBack"]);
  assert.equal(wireDesk.recovered[0].scopes[0].proof, frontProof);
});

test("independently sealed front crate is received first; correct replacement then gives the complete conclusion and old report stays verifiable", async t => {
  const scenario = await scenarioDirectory(t);
  const { path, inputs } = scenario;

  const early = await issue({ ...inputs, width: 1 }, 24, path("old-report.json"));
  const oldReport = early.report;
  const book = oldReport.checked[0];
  assert.equal(book.book, "JointTome");
  assert.equal(book.state, "partial_ready", "whole volume is not fully collected yet");
  assert.deepEqual(book.partial?.readyCrates, ["CrateFront"]);
  assert.deepEqual(book.partial?.pendingCrates, ["CrateBack"]);
  assert.ok(book.partial?.reasons.includes("count_page_unverified"));
  assert.deepEqual(book.items.map(row => [row.object, row.display, row.state]), [
    ["BowlB2", "Label-BowlB2", "accepted"],
    ["PlateF2", "Label-PlateF2", "accepted"],
    ["VaseB1", "Label-VaseB1", "accepted"],
    ["VaseF1", "Label-VaseF1", "accepted"],
  ]);
  const front = book.crates.find(row => row.crate === "CrateFront")!;
  const back = book.crates.find(row => row.crate === "CrateBack")!;
  assert.equal(front.scopeProof, frontProof);
  assert.deepEqual(front.ordinals, [1, 2]);
  assert.equal(front.inspection.state, "confirmed");
  assert.deepEqual(front.inspection.witness, ["FrontScopeSeal"]);
  assert.equal(back.scopeProof, backProof);
  assert.equal(back.inspection.state, "missing");
  assert.equal(oldReport.recovered.length, 1);
  assert.equal(oldReport.recovered[0].scopes.length, 2);

  const decisions = new Map(oldReport.schedule.map(row => [row.request, row]));
  assert.equal(decisions.get("FrontCrateSlot")?.state, "scheduled");
  assert.equal(decisions.get("FrontCrateSlot")?.crate, "CrateFront");
  assert.equal(decisions.get("FrontCrateSlot")?.chosen?.from, 60);
  assert.equal(decisions.get("BackCrateSlot")?.state, "not_ready", "the pending second crate cannot be staged");
  assert.equal(decisions.get("BackCrateSlot")?.attempts.length, 0);

  // The old signed report replays from the assembled originals at its cutoff
  // (the later-minute replacement and receipt are hidden by the time window).
  assert.equal((await verify({ ...inputs, width: 8192 }, path("old-report.json"))).verified, true);

  const late = await issue({ ...inputs, width: 4096 }, 30, path("new-report.json"));
  const complete = late.report.checked[0];
  assert.equal(complete.state, "ready");
  assert.equal(complete.proof, fullProof);
  assert.deepEqual(complete.crates.map(row => [row.crate, row.inspection.state, row.inspection.witness]), [
    ["CrateBack", "confirmed", ["FullBackSeal"]],
    ["CrateFront", "confirmed", ["FullFrontSeal"]],
  ]);
  const lateDecisions = new Map(late.report.schedule.map(row => [row.request, row]));
  assert.equal(lateDecisions.get("FrontCrateSlot")?.state, "scheduled");
  assert.equal(lateDecisions.get("FrontCrateSlot")?.chosen?.from, 60);
  assert.equal(lateDecisions.get("BackCrateSlot")?.state, "scheduled");
  assert.equal(lateDecisions.get("BackCrateSlot")?.chosen?.from, 100);

  const comparison = await compareHandoffs(path("old-report.json"), path("new-report.json"));
  const row = comparison.findings.find(item => item.book === "JointTome")!;
  assert.equal(row.state, "changed");
  for (const kind of ["release_state", "book_proof", "warehouse_checks", "crate_scopes", "calendar"]) {
    assert.ok(row.changed!.includes(kind), "expected change kind " + kind + " in " + row.changed!.join(","));
  }
  assert.equal(row.prior!.findings.state, "partial_ready");
  assert.equal(row.detail!.findings.state, "ready");

  // The old report still reproduces the exact original bytes of the received
  // front crate's piece frames through the evidence trace.
  const evidence = await trace(path("old-report.json"), inputs.inventory, "JointTome", "VaseF1");
  const original = await readFile(path("damaged.book"));
  assert.deepEqual(Buffer.from(evidence.originalBase64, "base64"),
    original.subarray(evidence.span.start, evidence.span.end));
  assert.match(Buffer.from(evidence.originalBase64, "base64").toString("utf8"), /VaseF1/);

  // The received crate's whole original sealed run is independently traceable.
  const scopeEvidence = await traceScope(path("old-report.json"), inputs.inventory, "JointTome", "CrateFront");
  assert.equal(scopeEvidence.proof, frontProof);
  assert.deepEqual([scopeEvidence.ordinalFrom, scopeEvidence.ordinalTo], [1, 2]);
  assert.deepEqual(Buffer.from(scopeEvidence.originalBase64, "base64"),
    original.subarray(scopeEvidence.span.start, scopeEvidence.span.end));
  const scopeCli = spawnSync(process.execPath, [cliPath, "trace", "--report", path("old-report.json"),
    "--inventory", inputs.inventory, "--book", "JointTome", "--crate", "CrateFront"],
    { encoding: "utf8" });
  assert.equal(scopeCli.status, 0, scopeCli.stderr);
  assert.equal(JSON.parse(scopeCli.stdout).proof, frontProof);
});

test("divergent duplicate page replacements stay in conflict and identical re-supply is the same version", async t => {
  const divergent = await scenarioDirectory(t, [
    { source: "DupTome", file: "dup.book" },
  ]);
  const altered = [...allEntries];
  altered[0] = { ...piece("VaseF1", "CrateFront", "SealFront", 1, 511) };
  await writeFile(divergent.path("dup.book"), replacementFile(28, altered));
  const conflictReport = await issue(divergent.inputs, 30, divergent.path("conflict.json"));
  assert.equal(conflictReport.report.checked[0].state, "duplicate_conflict");
  assert.ok(conflictReport.report.schedule.every(row => row.state !== "scheduled"));

  const identical = await scenarioDirectory(t, [
    { source: "DupTome", file: "dup-identical.book" },
  ]);
  await writeFile(identical.path("dup-identical.book"), replacementFile(27));
  const merged = await issue(identical.inputs, 30, identical.path("identical.json"));
  assert.equal(merged.report.checked[0].state, "ready", "same sealed version re-supplied is not a new conflicting book");
  assert.equal(merged.report.streams.length, 3);
});

test("CLI preview reports the staged crate decision for the PQ-007 scenario", async t => {
  const scenario = await scenarioDirectory(t);
  const args = [cliPath, "preview", "--catalog", scenario.inputs.catalog,
    "--receipts", scenario.inputs.receipts, "--inventory", scenario.inputs.inventory,
    "--plan", scenario.inputs.plan, "--at", "24", "--width", "7"];
  const run = spawnSync(process.execPath, args, { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const output = JSON.parse(run.stdout) as {
    checked: Array<{ book: string; state: string; partial?: { readyCrates: string[] } }>;
    schedule: Array<{ request: string; state: string; crate?: string }>;
  };
  assert.equal(output.checked[0].state, "partial_ready");
  assert.deepEqual(output.checked[0].partial?.readyCrates, ["CrateFront"]);
  assert.equal(output.schedule.find(row => row.request === "FrontCrateSlot")?.state, "scheduled");
  assert.equal(output.schedule.find(row => row.request === "BackCrateSlot")?.state, "not_ready");
});

test("a schema-level book request stages only the confirmed crates and stays a partial handoff", async t => {
  const scenario = await scenarioDirectory(t);
  await scenario.json("plan.json", bookOnlyPlan);
  const report = await preview(scenario.inputs, 24);
  assert.equal(report.checked[0].state, "partial_ready");
  assert.equal(report.schedule.length, 1);
  const decision = report.schedule[0];
  assert.equal(decision.request, "WholeTomeSlot");
  assert.equal(decision.state, "scheduled");
  assert.deepEqual(decision.stagedCrates, ["CrateFront"]);
  assert.equal(decision.chosen?.from, 60);
  assert.equal(decision.chosen?.to, 74);
  // The same book-level request is not allowed to claim the damaged back crate.
  assert.deepEqual(report.checked[0].partial?.pendingCrates, ["CrateBack"]);
});
