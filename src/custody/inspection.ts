import type { Book, FiledPiece, IntakeFault, SalvageFragment } from "../wire/book.js";
import { contents } from "../wire/book.js";
import type { Span } from "../wire/frame.js";
import type { Catalog, Loan, ObjectPolicy } from "../catalog/loans.js";
import { canonical, order } from "../catalog/schema.js";
import { ReceiptIndex, type Decision } from "./receipts.js";

type ObjectState = "accepted" | "absent" | "wrong_crate" | "seal" | "mass" | "condition" | "capacity";
interface ObjectFinding {
  object: string;
  state: ObjectState;
  crate: string;
  span?: Span;
  observedMass?: number;
}
interface CrateFinding {
  crate: string;
  total: number;
  scope: "book" | "crate";
  inspection: Decision;
}
export type HandoffState = "ready" | "not_received" | "late" | "duplicate_conflict" |
  "objects_held" | "receipts_held" | "partial";
export interface Handoff {
  book: string;
  lender: string;
  receiver: string;
  received?: number;
  proof?: string;
  source?: Span;
  state: HandoffState;
  items: ObjectFinding[];
  crates: CrateFinding[];
  unlisted: FiledPiece[];
  salvaged?: SalvageFinding[];
}
export interface SalvageFinding {
  reason: string;
  received: number;
  source: Span;
  proof: string;
  crates: string[];
}

function byKey<T extends { lender: string; book: string; received: number }>(rows: readonly T[], cutoff: number) {
  const index = new Map<string, T[]>();
  for (const item of rows.filter(row => row.received <= cutoff)) {
    const key = item.lender + "/" + item.book;
    const entries = index.get(key) ?? [];
    entries.push(item);
    index.set(key, entries);
  }
  return index;
}

function stableSources(a: Book, b: Book) {
  return a.received - b.received || order(a.span.source, b.span.source) || a.span.start - b.span.start;
}

function checkPiece(policy: ObjectPolicy, piece: FiledPiece | undefined, catalog: Catalog, totals: Map<string, number>): ObjectFinding {
  const base = { object: policy.object, crate: policy.crate };
  if (!piece) {
    return { ...base, state: "absent" };
  }
  const crate = catalog.crates.get(policy.crate)!;
  let state: ObjectState = "accepted";
  if (piece.crate !== policy.crate) {
    state = "wrong_crate";
  } else if (piece.seal !== crate.seal) {
    state = "seal";
  } else if (Math.abs(piece.mass - policy.mass) > policy.tolerance) {
    state = "mass";
  } else if (piece.condition !== "clear") {
    state = "condition";
  } else if ((totals.get(piece.crate) ?? 0) > crate.capacity) {
    state = "capacity";
  }
  return { ...base, state, span: piece.span, observedMass: piece.mass };
}

function massTotals(pieces: readonly FiledPiece[]) {
  const totals = new Map<string, number>();
  for (const piece of pieces) {
    totals.set(piece.crate, (totals.get(piece.crate) ?? 0) + piece.mass);
  }
  return totals;
}

function expectedCrates(loan: Loan) {
  return [...new Set(loan.pieces.map(piece => piece.crate))].sort(order);
}

function completeBook(loan: Loan, first: Book, catalog: Catalog, receipts: ReceiptIndex): Handoff {
  const base = { book: loan.book, lender: loan.lender, receiver: loan.receiver,
    items: [], crates: [], unlisted: [] };
  const origin = { received: first.received, proof: first.proof, source: first.span };
  if (first.received < loan.window.from || first.received >= loan.window.to) {
    return { ...base, ...origin, state: "late" };
  }
  const index = new Map(first.pieces.map(piece => [piece.object, piece]));
  const expected = new Set(loan.pieces.map(piece => piece.object));
  const totals = massTotals(first.pieces);
  const items = loan.pieces.map(policy => checkPiece(policy, index.get(policy.object), catalog, totals));
  const crates = expectedCrates(loan).map(crate => ({
    crate, total: totals.get(crate) ?? 0, scope: "book" as const,
    inspection: receipts.check(loan.book, crate, catalog.crates.get(crate)!.seal, loan.receiver, first.proof, first.received),
  }));
  const unlisted = first.pieces.filter(piece => !expected.has(piece.object));
  const state = items.some(piece => piece.state !== "accepted") || unlisted.length ? "objects_held"
    : crates.some(crate => crate.inspection.state !== "confirmed") ? "receipts_held"
    : "ready";
  return { ...base, ...origin, state, items, crates, unlisted };
}

/**
 * A fragment only clears a crate when every expected object of that crate is
 * present and each matches seal, mass and condition; book intake already
 * enforces one unbroken ordinal run, so the surviving frames cannot hide a
 * skipped ordinal. Frames from the neighbouring crate around the damaged page
 * belong to that crate's own check and can never patch the missing crate.
 */
function salvageCrate(
  loan: Loan, fragment: SalvageFragment, crate: string,
  catalog: Catalog, receipts: ReceiptIndex,
): { items: ObjectFinding[]; crates: CrateFinding[]; proof: string; confirmed: boolean } {
  const policies = loan.pieces.filter(piece => piece.crate === crate);
  const observed = fragment.pieces.filter(piece => piece.crate === crate);
  const totals = massTotals(observed);
  const items = policies.map(policy =>
    checkPiece(policy, fragment.pieces.find(piece => piece.object === policy.object), catalog, totals));
  // Only frames belonging to this crate decide its closure; orphaned frames from
  // the neighbouring crate around the damaged page are left out of the proof.
  const complete = items.every(item => item.state === "accepted") &&
    observed.length === policies.length;
  // The salvage proof covers exactly the surviving frames of this crate.
  const proof = contents(fragment.pieces
    .filter(piece => piece.crate === crate).map(piece => piece.digest));
  const inspection = complete
    ? receipts.check(loan.book, crate, catalog.crates.get(crate)!.seal,
      loan.receiver, proof, fragment.received, "crate")
    : { state: "missing" as const, witness: [] as string[] };
  return {
    items,
    crates: [{ crate, total: totals.get(crate) ?? 0, scope: "crate" as const, inspection }],
    proof,
    confirmed: inspection.state === "crate_confirmed",
  };
}

function salvageBook(loan: Loan, fragments: SalvageFragment[], catalog: Catalog, receipts: ReceiptIndex): Handoff {
  const base = { book: loan.book, lender: loan.lender, receiver: loan.receiver,
    items: [], crates: [], unlisted: [] };
  // The same surviving prefix can be recorded by several consecutive reject
  // reasons; collapse identical byte ranges so one fragment is never two pages.
  const ordered = [...new Map(fragments.map(fragment =>
    [canonical([fragment.span.source, fragment.span.start, fragment.span.end, fragment.received]), fragment])).values()]
    .sort((a, b) =>
      a.received - b.received || order(a.span.source, b.span.source) || a.span.start - b.span.start);
  const earliest = ordered[0];
  const salvaged: SalvageFinding[] = [];
  const items: ObjectFinding[] = [];
  const crates: CrateFinding[] = [];
  const settled = new Map<string, CrateFinding>();
  const itemByObject = new Map<string, ObjectFinding>();
  for (const fragment of ordered) {
    const covered: string[] = [];
    for (const crate of expectedCrates(loan)) {
      if (settled.has(crate)) {
        continue;
      }
      const result = salvageCrate(loan, fragment, crate, catalog, receipts);
      if (result.confirmed) {
        const finding = result.crates[0];
        settled.set(crate, finding);
        crates.push(finding);
        covered.push(crate);
        for (const item of result.items) {
          itemByObject.set(item.object, item);
        }
      }
    }
    salvaged.push({ reason: fragment.reason, received: fragment.received, source: fragment.span,
      proof: contents(fragment.pieces.map(piece => piece.digest)), crates: covered });
  }
  for (const policy of loan.pieces) {
    items.push(itemByObject.get(policy.object) ?? { object: policy.object, crate: policy.crate, state: "absent" });
  }
  for (const crate of expectedCrates(loan)) {
    if (!settled.has(crate)) {
      crates.push({ crate, total: 0, scope: "crate", inspection: { state: "missing", witness: [] } });
    }
  }
  crates.sort((a, b) => order(a.crate, b.crate));
  const confirmedCrates = crates.filter(crate => crate.inspection.state === "crate_confirmed").length;
  const state: HandoffState = confirmedCrates === 0 ? "receipts_held"
    : confirmedCrates === expectedCrates(loan).length ? "ready"
    : "partial";
  return { ...base, received: earliest.received, source: earliest.span, state, items, crates, salvaged };
}

function auditLoan(loan: Loan, books: Book[], fragments: SalvageFragment[], catalog: Catalog, receipts: ReceiptIndex): Handoff {
  const base = { book: loan.book, lender: loan.lender, receiver: loan.receiver,
    items: [], crates: [], unlisted: [] };
  if (books.length === 0) {
    return fragments.length === 0
      ? { ...base, state: "not_received" }
      : salvageBook(loan, fragments, catalog, receipts);
  }
  const [first, ...copies] = books.sort(stableSources);
  if (copies.some(copy => canonical([copy.received, copy.proof]) !== canonical([first.received, first.proof]))) {
    // Repeated replacement pages disagree: a salvage fragment cannot turn the
    // conflict into a receipt, and the whole book stays under review.
    return { ...base, state: "duplicate_conflict" };
  }
  const handoff = completeBook(loan, first, catalog, receipts);
  if (fragments.length > 0) {
    handoff.salvaged = [...new Map(fragments.map(fragment =>
      [canonical([fragment.span.source, fragment.span.start, fragment.span.end, fragment.received]), fragment])).values()]
      .sort((a, b) =>
        a.received - b.received || order(a.span.source, b.span.source) || a.span.start - b.span.start)
      .map(fragment => ({ reason: fragment.reason, received: fragment.received, source: fragment.span,
        proof: contents(fragment.pieces.map(piece => piece.digest)), crates: [] }));
  }
  return handoff;
}

export function inspect(catalog: Catalog, books: readonly Book[], receipts: ReceiptIndex,
  cutoff: number, faults: IntakeFault[], fragments: readonly SalvageFragment[] = []) {
  const index = byKey(books, cutoff);
  const salvageIndex = byKey(fragments, cutoff);
  const checked = [...catalog.loans.values()].sort((a, b) => order(a.book, b.book)).map(loan => {
    const key = loan.lender + "/" + loan.book;
    const matches = index.get(key) ?? [];
    index.delete(key);
    const remnants = salvageIndex.get(key) ?? [];
    salvageIndex.delete(key);
    return auditLoan(loan, matches, remnants, catalog, receipts);
  });
  const other = [...index.values()].flat().sort(stableSources).map(book => ({
    book: book.book, lender: book.lender, proof: book.proof, span: book.span,
  }));
  const otherFragments = [...salvageIndex.values()].flat().sort((a, b) =>
    a.received - b.received || order(a.span.source, b.span.source) || a.span.start - b.span.start)
    .map(fragment => ({ book: fragment.book, lender: fragment.lender, reason: fragment.reason, span: fragment.span }));
  return { checked, other, otherFragments, faults };
}
