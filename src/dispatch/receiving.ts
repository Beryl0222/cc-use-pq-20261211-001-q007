import type { Catalog, Facility } from "../catalog/loans.js";
import { byTime, contains, fields, id, intersects, interval, list, order, unique, type Interval } from "../catalog/schema.js";
import type { Handoff } from "../custody/inspection.js";

interface Placement extends Interval {
  bay: string;
}
export interface Request {
  id: string;
  book: string;
  crate?: string;
  options: Placement[];
  handling: "ordinary" | "reserved";
}
export interface Attempt {
  placement: Placement;
  status: "scheduled" | "unknown_bay" | "wrong_destination" | "outside_availability" |
    "mass" | "duration" | "too_early" | "occupied";
}
export interface Decision {
  request: string;
  book: string;
  crate?: string;
  /** Book-level partial staging: only these independently confirmed crates move. */
  stagedCrates?: string[];
  state: "scheduled" | "not_ready" | "unknown_loan" | "no_candidate";
  attempts: Attempt[];
  chosen?: Placement;
}

function option(raw: unknown): Placement {
  const entry = fields(raw, ["bay", "from", "to"], "receiving option");
  return { bay: id(entry.bay, "bay"), ...interval(entry.from, entry.to, "receiving slot") };
}

function request(raw: unknown): Request {
  const row = fields(raw, ["id", "book", "crate", "options", "handling"], "receiving request");
  if (row.handling !== "ordinary" && row.handling !== "reserved") {
    throw new Error("unknown receiving class");
  }
  const options = list(row.options, 400, option).sort((a, b) => byTime(a, b) || order(a.bay, b.bay));
  if (options.length === 0) {
    throw new Error("receiving request has no options");
  }
  unique(options, item => [item.bay, item.from, item.to].join("/"), "slot");
  const result: Request = { id: id(row.id, "request"), book: id(row.book, "book"),
    options, handling: row.handling };
  if (row.crate !== undefined) {
    result.crate = id(row.crate, "crate");
  }
  return result;
}

function requests(raw: unknown): Request[] {
  const input = fields(raw, ["requests", "unavailable"], "receiving plan");
  const parsed = list(input.requests, 1500, request);
  unique(parsed, item => item.id, "receiving request");
  // A book-level request covers the whole volume; crate requests stage one
  // independently corroborated box of the same volume. The two may coexist.
  unique(parsed, item => item.book + "/" + (item.crate ?? "*"), "loan request");
  return parsed.sort((a, b) => Number(b.handling === "reserved") - Number(a.handling === "reserved") || order(a.id, b.id));
}

function blockedRanges(raw: unknown, catalog: Catalog) {
  const data = fields(raw, ["requests", "unavailable"], "receiving plan");
  const calendar = new Map<string, Interval[]>();
  for (const item of list(data.unavailable, 2500, option)) {
    if (!catalog.facilities.has(item.bay)) {
      throw new Error("closure for unknown bay " + item.bay);
    }
    const current = calendar.get(item.bay) ?? [];
    current.push(item);
    calendar.set(item.bay, current);
  }
  return calendar;
}

function disposition(
  placement: Placement, bay: Facility | undefined, mass: number,
  after: number, duration: number, receiver: string, blocked: Interval[],
): Attempt["status"] {
  if (!bay) {
    return "unknown_bay";
  }
  if (bay.owner !== receiver) {
    return "wrong_destination";
  }
  if (!bay.windows.some(window => contains(window, placement))) {
    return "outside_availability";
  }
  if (mass > bay.maximumMass) {
    return "mass";
  }
  if (placement.to - placement.from < duration) {
    return "duration";
  }
  if (placement.from < after) {
    return "too_early";
  }
  if (blocked.some(range => intersects(range, placement))) {
    return "occupied";
  }
  return "scheduled";
}

export function receivingPlan(raw: unknown, catalog: Catalog, findings: Handoff[], cutoff: number) {
  const pending = requests(raw);
  const calendar = blockedRanges(raw, catalog);
  const ready = new Map(findings.map(item => [item.book, item]));
  const decisions: Decision[] = [];
  for (const item of pending) {
    const record = ready.get(item.book);
    const contract = catalog.loans.get(item.book);
    const base = { request: item.id, book: item.book, ...(item.crate ? { crate: item.crate } : {}),
      attempts: [] as Attempt[] };
    if (!record || !contract) {
      decisions.push({ ...base, state: record ? "not_ready" : "unknown_loan" });
      continue;
    }
    if (item.crate) {
      // Stage a single crate only when its own scope is physically clean and
      // its independent seal receipt is confirmed. A partial volume can never
      // satisfy a whole-book request, and a pending crate cannot be scheduled.
      const crateRow = record.crates.find(row => row.crate === item.crate);
      const crateItems = record.items.filter(row => row.crate === item.crate);
      const eligible = (record.state === "ready" || record.state === "partial_ready") &&
        crateRow?.inspection.state === "confirmed" && crateItems.length > 0 &&
        crateItems.every(row => row.state === "accepted");
      if (!eligible) {
        decisions.push({ ...base, state: "not_ready" });
        continue;
      }
      const mass = crateItems.reduce((sum, piece) => sum + (piece.observedMass ?? 0), 0);
      let chosen: Placement | undefined;
      for (const placement of item.options) {
        const bay = catalog.facilities.get(placement.bay);
        const blocked = calendar.get(placement.bay) ?? [];
        const status = disposition(placement, bay, mass, Math.max(cutoff, record.received!), contract.deposit, contract.receiver, blocked);
        base.attempts.push({ placement, status });
        if (status === "scheduled") {
          calendar.set(placement.bay, [...blocked, placement]);
          chosen = placement;
          break;
        }
      }
      decisions.push(chosen ? { ...base, state: "scheduled", chosen } : { ...base, state: "no_candidate" });
      continue;
    }
    if (record.state === "partial_ready") {
      // A book-level slot may take the independently corroborated crates first;
      // the decision names exactly those crates and the handoff stays partial,
      // so the damaged volume is never recorded as a fully collected booking.
      const stagedCrates = record.partial?.readyCrates ?? [];
      if (stagedCrates.length === 0) {
        decisions.push({ ...base, state: "not_ready" });
        continue;
      }
      const mass = record.items
        .filter(piece => stagedCrates.includes(piece.crate))
        .reduce((sum, piece) => sum + (piece.observedMass ?? 0), 0);
      let chosen: Placement | undefined;
      for (const placement of item.options) {
        const bay = catalog.facilities.get(placement.bay);
        const blocked = calendar.get(placement.bay) ?? [];
        const status = disposition(placement, bay, mass, Math.max(cutoff, record.received!), contract.deposit, contract.receiver, blocked);
        base.attempts.push({ placement, status });
        if (status === "scheduled") {
          calendar.set(placement.bay, [...blocked, placement]);
          chosen = placement;
          break;
        }
      }
      decisions.push(chosen ? { ...base, state: "scheduled", chosen, stagedCrates }
        : { ...base, state: "no_candidate" });
      continue;
    }
    if (record.state !== "ready") {
      decisions.push({ ...base, state: "not_ready" });
      continue;
    }
    const mass = record.items.reduce((sum, piece) => sum + (piece.observedMass ?? 0), 0);
    let chosen: Placement | undefined;
    for (const placement of item.options) {
      const bay = catalog.facilities.get(placement.bay);
      const blocked = calendar.get(placement.bay) ?? [];
      const status = disposition(placement, bay, mass, Math.max(cutoff, record.received!), contract.deposit, contract.receiver, blocked);
      base.attempts.push({ placement, status });
      if (status === "scheduled") {
        calendar.set(placement.bay, [...blocked, placement]);
        chosen = placement;
        break;
      }
    }
    decisions.push(chosen ? { ...base, state: "scheduled", chosen } : { ...base, state: "no_candidate" });
  }
  return decisions;
}
