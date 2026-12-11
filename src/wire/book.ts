import { fields, id, natural, positive, sha } from "../catalog/schema.js";
import { hash, type WireItem, type Span } from "./frame.js";

interface Header {
  type: "open";
  book: string;
  lender: string;
  received: number;
}

interface Piece {
  type: "piece";
  number: number;
  object: string;
  crate: string;
  seal: string;
  mass: number;
  condition: "clear" | "review";
  note: string;
}

interface Seal {
  type: "close";
  count: number;
  contents: string;
}

type Entry = Header | Piece | Seal;
export interface FiledPiece extends Piece {
  span: Span;
  digest: string;
}

export interface Book extends Header {
  pieces: FiledPiece[];
  span: Span;
  proof: string;
}

/**
 * A contiguous run of ordinal-checked pieces that all belong to one crate and
 * survived a damaged or unverified count page. Its proof is the same chained
 * SHA-256 as a book closure, but covers only that crate's original frames, so
 * an independent crate sealing certificate can corroborate the scope alone.
 */
export interface RecoveredScope {
  crate: string;
  ordinalFrom: number;
  ordinalTo: number;
  proof: string;
  span: Span;
  pieces: FiledPiece[];
}

/**
 * A volume that never produced a verified Book (broken count page, bad digest,
 * missing close or a wire fault that invalidated the open). The collected
 * piece frames remain available as crate scopes for staged verification; this
 * is never promoted to a full collected book.
 */
export interface RecoveredBook extends Header {
  openSpan: Span;
  span: Span;
  reason: string;
  faultSpans: Span[];
  scopes: RecoveredScope[];
  pieces: FiledPiece[];
}

export interface IntakeFault {
  span: Span;
  reason: string;
}

const maxPieces = 2048;
function entry(payload: unknown): Entry {
  if (!payload || typeof payload !== "object" || !("type" in payload)) {
    throw new Error("record missing type");
  }
  if (payload.type === "open") {
    const data = fields(payload, ["type", "book", "lender", "received"], "book header");
    return { type: "open", book: id(data.book, "book"), lender: id(data.lender, "lender"),
      received: natural(data.received, "arrival minute") };
  }
  if (payload.type === "piece") {
    const data = fields(payload, ["type", "number", "object", "crate", "seal", "mass", "condition", "note"], "piece");
    if (data.condition !== "clear" && data.condition !== "review") {
      throw new Error("invalid piece condition");
    }
    if (typeof data.note !== "string" || Buffer.byteLength(data.note) > 1200 || data.note.includes("\0")) {
      throw new Error("invalid inspection note");
    }
    return { type: "piece", number: positive(data.number, "ordinal", maxPieces), object: id(data.object, "object"),
      crate: id(data.crate, "crate"), seal: id(data.seal, "seal"), mass: positive(data.mass, "mass"),
      condition: data.condition, note: data.note };
  }
  if (payload.type === "close") {
    const data = fields(payload, ["type", "count", "contents"], "book footer");
    return { type: "close", count: positive(data.count, "count", maxPieces),
      contents: sha(data.contents, "content digest") };
  }
  throw new Error("unknown book record");
}

export function contents(digests: readonly string[]): string {
  return hash(digests.join("\n"));
}

interface Receiving {
  header: Header;
  span: Span;
  pieces: FiledPiece[];
  objects: Set<string>;
  valid: boolean;
  faultSpans: Span[];
}

/** Partition an ordinal-contiguous piece sequence into maximal same-crate runs. */
export function crateScopes(pieces: readonly FiledPiece[], source: string): RecoveredScope[] {
  const scopes: RecoveredScope[] = [];
  let run: FiledPiece[] = [];
  const flush = () => {
    if (run.length === 0) {
      return;
    }
    scopes.push({
      crate: run[0].crate,
      ordinalFrom: run[0].number,
      ordinalTo: run[run.length - 1].number,
      proof: contents(run.map(piece => piece.digest)),
      span: { source, start: run[0].span.start, end: run[run.length - 1].span.end },
      pieces: [...run],
    });
    run = [];
  };
  for (const piece of pieces) {
    if (run.length > 0 && (piece.crate !== run[0].crate || piece.number !== run[run.length - 1].number + 1)) {
      flush();
    }
    run.push(piece);
  }
  flush();
  return scopes;
}

export class BookIntake {
  private current?: Receiving;
  readonly books: Book[] = [];
  readonly faults: IntakeFault[] = [];
  readonly recovered: RecoveredBook[] = [];

  receive(item: WireItem) {
    if (item.kind === "fault") {
      this.reject(item.span, "wire:" + item.reason);
      return;
    }
    let record: Entry;
    try {
      record = entry(item.payload);
    } catch (error) {
      this.reject(item.span, error instanceof Error ? error.message : "invalid record");
      return;
    }
    if (record.type === "open") {
      if (this.current) {
        this.reject(this.current.span, "new book before prior close");
        this.emitRecovered(this.current, "new book before prior close");
      }
      this.current = {
        header: record, span: item.span, pieces: [], objects: new Set(), valid: true, faultSpans: [],
      };
    } else if (!this.current) {
      this.reject(item.span, "record outside a book");
    } else if (record.type === "piece") {
      const current = this.current;
      if (!current.valid) {
        return;
      }
      if (record.number !== current.pieces.length + 1 || current.objects.has(record.object)) {
        this.reject(item.span, "out of order or repeated piece");
        return;
      }
      current.pieces.push({ ...record, span: item.span, digest: item.digest });
      current.objects.add(record.object);
    } else {
      this.close(record, item.span);
    }
  }

  finish() {
    if (this.current) {
      this.reject(this.current.span, "book has no valid close");
      this.emitRecovered(this.current, "book has no valid close");
      this.current = undefined;
    }
  }

  private reject(span: Span, reason: string) {
    this.faults.push({ span, reason });
    if (this.current) {
      this.current.valid = false;
      this.current.faultSpans.push(span);
    }
  }

  private emitRecovered(current: Receiving, reason: string) {
    // A volume without any ordinal-checked pieces is just a stray open: it is
    // already reported as a fault and must not become a partial handoff.
    if (current.pieces.length === 0) {
      return;
    }
    const last = current.pieces[current.pieces.length - 1];
    this.recovered.push({
      ...current.header,
      openSpan: { ...current.span },
      span: { source: current.span.source, start: current.span.start, end: last.span.end },
      reason,
      faultSpans: [...current.faultSpans],
      scopes: crateScopes(current.pieces, current.span.source),
      pieces: current.pieces,
    });
  }

  private close(record: Seal, span: Span) {
    const current = this.current!;
    const proof = contents(current.pieces.map(piece => piece.digest));
    if (current.valid && record.count === current.pieces.length && record.contents === proof) {
      this.books.push({ ...current.header, pieces: current.pieces,
        span: { ...current.span, end: span.end }, proof });
    } else {
      this.reject(span, "book count or digest not verified");
      this.emitRecovered(current, "book count or digest not verified");
    }
    this.current = undefined;
  }
}
