import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { archived, issue, preview, verify, type Inputs } from "../src/dispatch/archive.js";
import { BookIntake, contents } from "../src/wire/book.js";
import { FrameReader, encodeFrame, hash } from "../src/wire/frame.js";
import { catalog, fixture, piece, plan, receipt, source } from "./fixtures.js";

/** A two-crate loan: BoxW and BoxZ travel in one handoff book. */
function splitCatalog() {
  const scope = catalog();
  scope.loans[0] = {
    book: "Slate", lender: "North", receiver: "Atrium", from: 5, to: 34, deposit: 8,
    pieces: [
      { object: "Dish", crate: "BoxW", mass: 500, tolerance: 15, display: "Daily" },
      { object: "Vase", crate: "BoxZ", mass: 700, tolerance: 20, display: "Plinth" },
    ],
  };
  scope.crates[0] = { crate: "BoxW", seal: "TieW", owner: "North", capacity: 1100 };
  scope.crates.push({ crate: "BoxZ", seal: "TieZ", owner: "North", capacity: 900 });
  return scope;
}

function intake(bytes: Buffer) {
  const desk = new BookIntake();
  const reader = new FrameReader("NorthShelf", item => desk.receive(item));
  reader.push(bytes);
  reader.finish();
  desk.finish();
  return desk;
}

const digestOf = (entry: unknown) => hash(JSON.stringify(entry));

/** Frames for the independently sealed first crate, ending at the damaged counting page. */
function survivingFirstCrate() {
  const good = piece("Dish", "BoxW", "TieW");
  const bytes = Buffer.concat([
    encodeFrame({ type: "open", book: "Slate", lender: "North", received: 16 }),
    encodeFrame(good),
  ]);
  return { good, bytes, proof: contents([digestOf(good)]) };
}

async function splitFixture() {
  const data = await fixture();
  const scope = splitCatalog();
  await data.json("catalog.json", scope);
  const spec = plan();
  spec.requests[0].options = [
    { bay: "Small", from: 47, to: 60 },
    { bay: "Main", from: 51, to: 63 },
  ];
  await data.json("plan.json", spec);
  const { good, bytes, proof } = survivingFirstCrate();
  await writeFile(data.path("north.book"), bytes);
  const checks = [
    receipt("CrateWSealed", "Slate", "BoxW", "TieW", proof),
    ...data.checks.filter(row => row.book === "Stamp"),
  ];
  await data.json("receipts.json", { receipts: checks });
  return { data, scope, good, crateProof: proof, inputs: data.inputs as Inputs };
}

test("a damaged counting page still lets the independently sealed crate be received", async t => {
  const setup = await splitFixture();
  const { data, good } = setup;
  t.after(data.close);

  // The wire layer salvages the surviving frames even though no book closes.
  const desk = intake(await readFile(data.path("north.book")));
  assert.equal(desk.books.length, 0);
  assert.equal(desk.fragments.length, 1);
  assert.equal(desk.fragments[0].pieces[0].object, "Dish");
  assert.match(desk.faults[0].reason, /no valid close/);

  const report = await preview(data.inputs, 35);
  const slate = report.checked.find(row => row.book === "Slate")!;
  assert.equal(slate.state, "partial");
  assert.deepEqual(slate.crates, [
    { crate: "BoxW", total: 500, scope: "crate",
      inspection: { state: "crate_confirmed", witness: ["CrateWSealed"] } },
    { crate: "BoxZ", total: 0, scope: "crate", inspection: { state: "missing", witness: [] } },
  ]);
  assert.deepEqual(slate.items.map(row => [row.object, row.state]),
    [["Dish", "accepted"], ["Vase", "absent"]]);
  assert.equal(slate.salvaged![0].proof, contents([digestOf(good)]));
  assert.deepEqual(slate.salvaged![0].crates, ["BoxW"]);

  // The partial handoff is scheduled for the confirmed crate only; the
  // independent second loan is not delayed.
  const slatePlan = report.schedule.find(row => row.book === "Slate")!;
  assert.equal(slatePlan.state, "scheduled");
  assert.equal(slatePlan.chosen!.bay, "Small");
  const stampPlan = report.schedule.find(row => row.book === "Stamp")!;
  assert.equal(stampPlan.state, "scheduled");

  // A whole-book receipt under a different proof cannot confirm the salvage range.
  await data.json("receipts.json", { receipts: [
    receipt("BookWideReceipt", "Slate", "BoxW", "TieW", "a".repeat(64)),
    ...data.checks.filter(row => row.book === "Stamp"),
  ] });
  const noMatch = await preview(data.inputs, 35);
  assert.equal(noMatch.checked[0].crates[0].inspection.state, "missing");
  assert.equal(noMatch.schedule.find(row => row.book === "Slate")!.state, "not_ready");
});

test("a correct replacement closure yields a full conclusion and keeps the old report verifiable", async t => {
  const setup = await splitFixture();
  const { data, crateProof } = setup;
  t.after(data.close);

  const oldReport = data.path("partial.json");
  const partial = await issue(data.inputs, 35, oldReport);
  assert.equal(partial.report.checked.find(row => row.book === "Slate")!.state, "partial");

  // Replacement page: a complete, closed book with a fresh whole-book proof.
  const replacement = source("Slate", "North", 16, [
    piece("Dish", "BoxW", "TieW"),
    { ...piece("Vase", "BoxZ", "TieZ", 2), mass: 700 },
  ]);
  const withCrate = splitCatalog();
  await data.json("catalog.json", withCrate);
  await writeFile(data.path("north.book"), replacement.file);
  await data.json("receipts.json", { receipts: [
    receipt("CrateWSealed", "Slate", "BoxW", "TieW", crateProof),
    receipt("NewBookW", "Slate", "BoxW", "TieW", replacement.proof),
    receipt("NewBookZ", "Slate", "BoxZ", "TieZ", replacement.proof),
    ...data.checks.filter(row => row.book === "Stamp"),
  ] });

  const complete = await preview(data.inputs, 43);
  const slate = complete.checked.find(row => row.book === "Slate")!;
  assert.equal(slate.state, "ready");
  assert.ok(slate.crates.every(crate => crate.scope === "book"));
  assert.deepEqual(slate.crates.map(crate => crate.inspection.state), ["confirmed", "confirmed"]);
  // No salvage trail remains in the current view: the replacement is one
  // complete, sealed book, never a merge of fragment and replacement pages.
  assert.equal(slate.salvaged, undefined);

  // The frozen partial report stays openable and its original salvage scope
  // (the exact crate proof and byte span) remains inspectable.
  const reopened = await archived(oldReport);
  const frozen = reopened.report.checked.find(row => row.book === "Slate")!;
  assert.equal(frozen.state, "partial");
  assert.equal(frozen.crates[0].inspection.witness[0], "CrateWSealed");
  assert.equal(frozen.salvaged![0].proof, crateProof);
  assert.equal(typeof frozen.items[0].span!.start, "number");
  // Replay against the substituted originals is refused rather than silently
  // re-baselined onto the replacement sealing.
  await assert.rejects(() => verify(data.inputs, oldReport), /cannot be reproduced/);

  const newReport = data.path("complete.json");
  const issued = await issue(data.inputs, 43, newReport);
  assert.equal(issued.report.checked.find(row => row.book === "Slate")!.state, "ready");
});

test("neighbouring crate pieces around the damaged page cannot complete the missing crate", async t => {
  const setup = await splitFixture();
  const { data } = setup;
  t.after(data.close);

  // The surviving fragment contains the good Dish plus an orphaned Vase frame
  // whose own crate lost its counting page: neither crate is independently whole.
  const orphan = { ...piece("Vase", "BoxZ", "TieZ", 2), mass: 700 };
  const bytes = Buffer.concat([
    encodeFrame({ type: "open", book: "Slate", lender: "North", received: 16 }),
    encodeFrame(piece("Dish", "BoxW", "TieW")),
    encodeFrame(orphan),
  ]);
  await writeFile(data.path("north.book"), bytes);
  const report = await preview(data.inputs, 35);
  const slate = report.checked.find(row => row.book === "Slate")!;
  assert.equal(slate.state, "partial");
  assert.equal(slate.crates.find(crate => crate.crate === "BoxW")!.inspection.state, "crate_confirmed");
  assert.equal(slate.crates.find(crate => crate.crate === "BoxZ")!.inspection.state, "missing");
  assert.equal(report.schedule.find(row => row.book === "Slate")!.state, "scheduled");
});

test("fragments without any independent confirmation stay held and never consume a bay", async t => {
  const setup = await splitFixture();
  const { data } = setup;
  t.after(data.close);
  await data.json("receipts.json", { receipts: data.checks.filter(row => row.book === "Stamp") });
  const report = await preview(data.inputs, 35);
  const slate = report.checked.find(row => row.book === "Slate")!;
  assert.equal(slate.state, "receipts_held");
  assert.deepEqual(slate.crates.map(crate => crate.inspection.state), ["missing", "missing"]);
  assert.equal(report.schedule.find(row => row.book === "Slate")!.state, "not_ready");
  assert.equal(report.schedule.find(row => row.book === "Stamp")!.state, "scheduled");
});

test("contradictory replacement versions keep the whole book under review despite salvage", async t => {
  const setup = await splitFixture();
  const { data, crateProof } = setup;
  t.after(data.close);

  const first = source("Slate", "North", 30, [piece("Dish", "BoxW", "TieW")]);
  const second = source("Slate", "North", 31, [
    piece("Dish", "BoxW", "TieW"), { ...piece("Vase", "BoxZ", "TieZ", 2), mass: 700 },
  ]);
  const withCrate = splitCatalog();
  await data.json("catalog.json", withCrate);
  await writeFile(data.path("north.book"), Buffer.concat([first.file, second.file]));
  await data.json("receipts.json", { receipts: [
    receipt("CrateWSealed", "Slate", "BoxW", "TieW", crateProof),
    ...data.checks.filter(row => row.book === "Stamp"),
  ] });

  const report = await preview(data.inputs, 43);
  const slate = report.checked.find(row => row.book === "Slate")!;
  assert.equal(slate.state, "duplicate_conflict");
  assert.equal(report.schedule.find(row => row.book === "Slate")!.state, "not_ready");
  // The independent loan still moves.
  assert.equal(report.schedule.find(row => row.book === "Stamp")!.state, "scheduled");
});

test("the intake keeps only the continuous frames before a broken ordinal as a fragment", () => {
  const bytes = Buffer.concat([
    encodeFrame({ type: "open", book: "Slate", lender: "North", received: 16 }),
    encodeFrame(piece("Dish", "BoxW", "TieW", 1)),
    encodeFrame(piece("Vase", "BoxZ", "TieZ", 3)),
  ]);
  const desk = intake(bytes);
  assert.equal(desk.books.length, 0);
  // Every salvage copy preserves the same single continuous prefix; the
  // out-of-order frame is never admitted into a fragment.
  assert.ok(desk.fragments.length >= 1);
  for (const fragment of desk.fragments) {
    assert.deepEqual(fragment.pieces.map(row => row.object), ["Dish"]);
  }
  assert.deepEqual(desk.faults.map(row => row.reason),
    ["out of order or repeated piece", "book has no valid close"]);
});
