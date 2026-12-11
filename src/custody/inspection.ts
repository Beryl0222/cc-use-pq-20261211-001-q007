import type { Book, FiledPiece, IntakeFault, RecoveredBook } from "../wire/book.js";
import { contents } from "../wire/book.js";
import type { Span } from "../wire/frame.js";
import type { Catalog, Loan, ObjectPolicy } from "../catalog/loans.js";
import { canonical, order } from "../catalog/schema.js";
import { ReceiptIndex, type Decision } from "./receipts.js";

type ObjectState = "accepted" | "absent" | "wrong_crate" | "seal" | "mass" | "condition" | "capacity";
interface ObjectFinding {
  object: string;
  display: string;
  state: ObjectState;
  crate: string;
  span?: Span;
  observedMass?: number;
}
interface CrateFinding {
  crate: string;
  total: number;
  inspection: Decision;
  /** For a recovered volume, the chained proof of this crate's intact frames. */
  scopeProof?: string;
  ordinals?: [number, number];
  recovered?: boolean;
}
export interface PartialStage {
  /** Crates whose intact scope matches an independent confirmed seal receipt. */
  readyCrates: string[];
  /** Crates still awaiting a correct count page, replacement or receipt. */
  pendingCrates: string[];
  reasons: string[];
  recoveredCopies: number;
}
export interface Handoff {
  book: string;
  lender: string;
  receiver: string;
  received?: number;
  proof?: string;
  source?: Span;
  state: "ready" | "not_received" | "late" | "duplicate_conflict" | "objects_held" | "receipts_held"
    | "partial_ready" | "partial_held";
  items: ObjectFinding[];
  crates: CrateFinding[];
  unlisted: FiledPiece[];
  partial?: PartialStage;
}

export interface RecoveredSummary {
  book: string;
  lender: string;
  received: number;
  reason: string;
  span: Span;
  scopes: Array<{ crate: string; proof: string; ordinalFrom: number; ordinalTo: number; span: Span }>;
}

function byBook(books: readonly Book[], cutoff: number) {
  const index = new Map<string, Book[]>();
  for (const item of books.filter(book => book.received <= cutoff)) {
    const key = item.lender + "/" + item.book;
    const entries = index.get(key) ?? [];
    entries.push(item);
    index.set(key, entries);
  }
  return index;
}

function byRecovered(books: readonly RecoveredBook[], cutoff: number) {
  const index = new Map<string, RecoveredBook[]>();
  for (const item of books.filter(book => book.received <= cutoff)) {
    const key = item.lender + "/" + item.book;
    const entries = index.get(key) ?? [];
    entries.push(item);
    index.set(key, entries);
  }
  return index;
}

function stableSources(a: { received: number; span: Span }, b: { received: number; span: Span }) {
  return a.received - b.received || order(a.span.source, b.span.source) || a.span.start - b.span.start;
}

function checkPiece(policy: ObjectPolicy, piece: FiledPiece | undefined, catalog: Catalog, totals: Map<string, number>): ObjectFinding {
  const base = { object: policy.object, display: policy.display, crate: policy.crate };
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

function auditLoan(loan: Loan, books: Book[], catalog: Catalog, receipts: ReceiptIndex): Handoff {
  const base = { book: loan.book, lender: loan.lender, receiver: loan.receiver,
    items: [], crates: [], unlisted: [] };
  if (books.length === 0) {
    return { ...base, state: "not_received" };
  }
  const [first, ...copies] = books.sort(stableSources);
  if (copies.some(copy => canonical([copy.received, copy.proof]) !== canonical([first.received, first.proof]))) {
    return { ...base, state: "duplicate_conflict" };
  }
  const origin = { received: first.received, proof: first.proof, source: first.span };
  if (first.received < loan.window.from || first.received >= loan.window.to) {
    return { ...base, ...origin, state: "late" };
  }
  const index = new Map(first.pieces.map(piece => [piece.object, piece]));
  const expected = new Set(loan.pieces.map(piece => piece.object));
  const totals = new Map<string, number>();
  for (const piece of first.pieces) {
    totals.set(piece.crate, (totals.get(piece.crate) ?? 0) + piece.mass);
  }
  const items = loan.pieces.map(policy => checkPiece(policy, index.get(policy.object), catalog, totals));
  const crates = [...new Set(loan.pieces.map(piece => piece.crate))].sort(order).map(crate => ({
    crate, total: totals.get(crate) ?? 0,
    inspection: receipts.check(loan.book, crate, catalog.crates.get(crate)!.seal, loan.receiver, first.proof, first.received),
  }));
  const unlisted = first.pieces.filter(piece => !expected.has(piece.object));
  const state = items.some(piece => piece.state !== "accepted") || unlisted.length ? "objects_held"
    : crates.some(crate => crate.inspection.state !== "confirmed") ? "receipts_held"
    : "ready";
  return { ...base, ...origin, state, items, crates, unlisted };
}

function auditRecoveredLoan(loan: Loan, recovered: RecoveredBook[], catalog: Catalog, receipts: ReceiptIndex): Handoff {
  const base = { book: loan.book, lender: loan.lender, receiver: loan.receiver,
    items: [], crates: [], unlisted: [] };
  const sorted = [...recovered].sort(stableSources);
  const first = sorted[0];
  const index = new Map(first.pieces.map(piece => [piece.object, piece]));
  const expected = new Set(loan.pieces.map(piece => piece.object));
  const totals = new Map<string, number>();
  for (const piece of first.pieces) {
    totals.set(piece.crate, (totals.get(piece.crate) ?? 0) + piece.mass);
  }
  const items = loan.pieces.map(policy => checkPiece(policy, index.get(policy.object), catalog, totals));
  const crates = [...new Set(loan.pieces.map(piece => piece.crate))].sort(order).map(crate => {
    const cratePieces = first.pieces
      .filter(piece => piece.crate === crate)
      .sort((a, b) => a.number - b.number || order(a.object, b.object));
    const catalogCrate = catalog.crates.get(crate)!;
    if (cratePieces.length === 0) {
      return { crate, total: totals.get(crate) ?? 0, inspection: { state: "missing" as const, witness: [] } };
    }
    const scopeProof = contents(cratePieces.map(piece => piece.digest));
    return {
      crate, total: totals.get(crate) ?? 0, recovered: true, scopeProof,
      ordinals: [cratePieces[0].number, cratePieces[cratePieces.length - 1].number] as [number, number],
      inspection: receipts.check(loan.book, crate, catalogCrate.seal, loan.receiver, scopeProof, first.received),
    };
  });
  const unlisted = first.pieces.filter(piece => !expected.has(piece.object));
  const windowLate = first.received < loan.window.from || first.received >= loan.window.to;
  const physicalOk = items.every(piece => piece.state === "accepted") && unlisted.length === 0;
  const readyCrates = crates
    .filter(crate => crate.inspection.state === "confirmed" &&
      items.filter(item => item.crate === crate.crate).every(item => item.state === "accepted"))
    .map(crate => crate.crate);
  const pendingCrates = crates.map(crate => crate.crate).filter(crate => !readyCrates.includes(crate));
  const reasons = ["count_page_unverified"];
  if (windowLate) {
    reasons.push("outside_loan_window");
  }
  for (const crate of crates) {
    if (readyCrates.includes(crate.crate)) {
      continue;
    }
    if (crate.inspection.state === "missing") {
      reasons.push("crate:" + crate.crate + ":seal_receipt_missing");
    } else if (crate.inspection.state === "conflicting") {
      reasons.push("crate:" + crate.crate + ":receipt_conflict");
    } else {
      reasons.push("crate:" + crate.crate + ":receipt_held");
    }
  }
  if (!physicalOk) {
    reasons.push("object_checks_failed");
  }
  if (unlisted.length > 0) {
    reasons.push("unlisted_pieces");
  }
  // A recovered volume never becomes the fully collected book: the damaged
  // count page was never closed and a correct replacement version is required
  // for the complete conclusion. Independently sealed crates may still stage.
  const state: Handoff["state"] = !windowLate && readyCrates.length > 0 ? "partial_ready" : "partial_held";
  return {
    ...base, received: first.received, source: first.span, state, items, crates, unlisted,
    partial: { readyCrates, pendingCrates, reasons: [...new Set(reasons)].sort(order), recoveredCopies: recovered.length },
  };
}

export function inspect(catalog: Catalog, books: readonly Book[], receipts: ReceiptIndex, cutoff: number,
    faults: IntakeFault[], recovered: readonly RecoveredBook[] = []) {
  const index = byBook(books, cutoff);
  const recoveredIndex = byRecovered(recovered, cutoff);
  const checked = [...catalog.loans.values()].sort((a, b) => order(a.book, b.book)).map(loan => {
    const key = loan.lender + "/" + loan.book;
    const matches = index.get(key) ?? [];
    index.delete(key);
    const recoveredMatches = recoveredIndex.get(key) ?? [];
    recoveredIndex.delete(key);
    if (matches.length > 0) {
      return auditLoan(loan, matches, catalog, receipts);
    }
    if (recoveredMatches.length > 0) {
      return auditRecoveredLoan(loan, recoveredMatches, catalog, receipts);
    }
    return auditLoan(loan, [], catalog, receipts);
  });
  const other = [...index.values()].flat().sort(stableSources).map(book => ({
    book: book.book, lender: book.lender, proof: book.proof, span: book.span,
  }));
  const recoveredSummary = recovered
    .filter(book => book.received <= cutoff)
    .sort(stableSources)
    .map(book => ({
      book: book.book, lender: book.lender, received: book.received, reason: book.reason, span: book.span,
      scopes: book.scopes.map(scope => ({
        crate: scope.crate, proof: scope.proof, ordinalFrom: scope.ordinalFrom,
        ordinalTo: scope.ordinalTo, span: scope.span,
      })),
    }));
  return { checked, other, faults, recovered: recoveredSummary };
}
