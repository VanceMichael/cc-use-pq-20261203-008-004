import type { Slot, Slots } from "../booking/calendar.js";
import { getBooking } from "../booking/reservations.js";
import type { Booking, Bookings, BookingState } from "../booking/reservations.js";
import { allow, available, digest, fields, fingerprint, id, lookup, option, requireThat,
  scoped, text } from "../rules.js";
import type { Context, Data } from "../rules.js";
import type { Manifests, Manifest } from "./manifests.js";
import type { Receiving, ReceiptRow } from "./receipts.js";

/** Why a reusable seal came back to a terminal. */
export const returnConditions = ["replaced", "not-loaded", "arrived"] as const;
export type ReturnCondition = typeof returnConditions[number];

export type PassOrigin = "issue" | "reuse" | "measure";
export type CheckBasis = "matched-receipt" | "verified";

/**
 * One physical stay of a seal with one consignment. A number can be used many
 * times over its life, so a pass - not the number - is the entity a manifest,
 * receipt or return refers to.
 */
export interface SealPass {
  id: string;
  seal: string;
  booking: string;
  slot: string;
  terminal: string;
  issuedAt: number;
  issuedBy: string;
  origin: PassOrigin;
  evidence?: string;
  previous?: string;
  hash: string;
}

export interface SealReturn {
  id: string;
  seal: string;
  pass: string;
  booking: string;
  terminal: string;
  condition: ReturnCondition;
  at: number;
  by: string;
  evidence: string;
  reason: string;
  manifest?: string;
  hash: string;
}

/** A verified statement that the return belonging to one pass was confirmed. */
export interface SealCheck {
  id: string;
  seal: string;
  pass: string;
  ret?: string;
  observation?: string;
  basis: CheckBasis;
  by: string;
  at: number;
  evidence: string;
  hash: string;
}

/** A physical sighting entered while an earlier leg is still unverified. */
export interface SealObservation {
  id: string;
  seal: string;
  pass?: string;
  terminal: string;
  at: number;
  by: string;
  evidence: string;
  reason: string;
  hash: string;
}

export interface SealBook {
  passes: Record<string, SealPass>;
  bySeal: Record<string, string[]>;
  returns: Record<string, SealReturn>;
  byPass: Record<string, string>;
  checks: Record<string, SealCheck>;
  observations: Record<string, SealObservation>;
}

export function emptySeals(): SealBook {
  return { passes: {}, bySeal: {}, returns: {}, byPass: {}, checks: {}, observations: {} };
}

const closedBooking: ReadonlyArray<BookingState> = ["cancelled", "denied", "no-show"];

export function passesOf(book: SealBook, seal: string): SealPass[] {
  return (book.bySeal[seal] ?? []).map(key => book.passes[key]!)
    .filter(Boolean)
    .sort((left, right) => left.issuedAt - right.issuedAt || left.id.localeCompare(right.id));
}

export function openPasses(book: SealBook, seal: string): SealPass[] {
  return passesOf(book, seal).filter(pass => !book.byPass[pass.id]);
}

/**
 * Passes that still physically occupy the seal. Cargo refused or cancelled
 * while still staged is handled through its manifest omission and does not
 * make an otherwise complete manifest ambiguous.
 */
export function livePasses(book: SealBook, bookings: Bookings, seal: string): SealPass[] {
  return openPasses(book, seal).filter(pass => {
    const booking = bookings[pass.booking];
    return booking !== undefined && !closedBooking.includes(booking.state);
  });
}

export function returnForPass(book: SealBook, pass: string): SealReturn | undefined {
  const key = book.byPass[pass];
  return key === undefined ? undefined : book.returns[key];
}

export function returnSettled(book: SealBook, ret: SealReturn): boolean {
  if (ret.condition !== "arrived") {
    return true;
  }
  return Object.values(book.checks).some(check => check.ret === ret.id);
}

export function pendingObservations(book: SealBook, seal: string): SealObservation[] {
  return Object.values(book.observations)
    .filter(item => item.seal === seal)
    .filter(item => !Object.values(book.checks).some(check => check.observation === item.id))
    .sort((left, right) => left.at - right.at || left.id.localeCompare(right.id));
}

export interface SealAvailability {
  passes: SealPass[];
  open: SealPass[];
  latest?: SealPass;
  ret?: SealReturn;
  settled: boolean;
  observations: SealObservation[];
  available: boolean;
}

export function availability(book: SealBook, seal: string): SealAvailability {
  const passes = passesOf(book, seal);
  const open = passes.filter(pass => !book.byPass[pass.id]);
  const latest = passes.at(-1);
  const ret = latest ? returnForPass(book, latest.id) : undefined;
  const settled = ret ? returnSettled(book, ret) : true;
  const observations = pendingObservations(book, seal);
  return { passes, open, latest, ret, settled, observations,
    available: open.length === 0 && settled && observations.length === 0 };
}

function requireReusable(book: SealBook, seal: string, reuse: boolean): void {
  const state = availability(book, seal);
  requireThat(state.open.length === 0, "seal-occupied",
    seal + ": " + state.open.map(pass => pass.booking).join(","));
  requireThat(state.observations.length === 0, "seal-pending-verification", seal);
  requireThat(state.settled, "seal-return-unverified", seal);
  if (reuse) {
    requireThat(state.passes.length > 0, "seal-unused", seal);
  } else {
    // A number that has already been out must come back through seal.reuse so
    // the citation to its verified return is recorded.
    requireThat(state.passes.length === 0, "seal-history-mismatch",
      "use seal.reuse with the verified return of this number");
  }
}

function recordPass(book: SealBook, pass: SealPass): SealPass {
  book.passes[pass.id] = pass;
  (book.bySeal[pass.seal] ??= []).push(pass.id);
  return pass;
}

export function issueSeal(book: SealBook, slots: Slots, bookings: Bookings, input: Data, ctx: Context,
  reuse = false): SealPass {
  allow(ctx.actor, "gate");
  fields(input, ["id", "seal", "booking", "revision", "evidence", "previous"]);
  const key = id(input.id);
  available(book.passes, key, "seal issue");
  const seal = id(input.seal, "seal");
  const booking = getBooking(bookings, input, ctx);
  requireThat(booking.state === "booked" || booking.state === "present" || booking.state === "ready",
    "seal-state", booking.id);
  const slot = lookup(slots, booking.slot, "slot");
  scoped(ctx.actor, slot.origin);
  requireThat(slot.state !== "closed", "manifest-sealed", slot.id);
  requireThat(!Object.values(book.passes).some(item => item.booking === booking.id
    && !book.byPass[item.id]), "seal-already-issued", booking.id);
  let previous: string | undefined;
  if (reuse) {
    const prior = input.previous === undefined ? undefined
      : lookup(book.returns, id(input.previous, "seal return"), "seal return");
    requireThat(prior, "seal-history-mismatch", "reuse must cite the returned pass of this number", 400);
    const passes = passesOf(book, seal);
    requireThat(prior.seal === seal && prior.pass === passes.at(-1)?.id, "seal-history-mismatch",
      "reuse must cite the latest return of this number");
    previous = prior.pass;
  } else {
    requireThat(input.previous === undefined, "seal-history-mismatch",
      "only a reuse cites an earlier pass", 400);
  }
  requireReusable(book, seal, reuse);
  const evidence = input.evidence === undefined ? undefined : fingerprint(input.evidence);
  const body = { id: key, seal, booking: booking.id, slot: slot.id, terminal: slot.origin,
    issuedAt: ctx.now, issuedBy: ctx.actor.name, origin: reuse ? "reuse" as const : "issue" as const,
    evidence, previous };
  return recordPass(book, { ...body, hash: digest(body) });
}

function implicitPass(book: SealBook, slots: Slots, bookings: Bookings, booking: Booking, slot: Slot,
  seal: string, noteKey: string, evidence: string, at: number, ctx: Context): string {
  const open = openPasses(book, seal);
  const mine = open.filter(pass => pass.booking === booking.id);
  const others = open.filter(pass => pass.booking !== booking.id);
  // A seal explicitly issued or reused for another consignment must be returned
  // before it can be measured again. Legacy measurements that predate the
  // registry keep their old permissive behaviour so the manifest can report the
  // conflict instead of losing the data.
  requireThat(!others.some(pass => pass.origin !== "measure"), "seal-occupied",
    seal + ": " + others.map(pass => pass.booking).join(","));
  if (mine.length === 1) {
    return mine[0]!.id;
  }
  requireThat(mine.length === 0, "seal-pass-ambiguous", seal);
  const id_ = "mp." + digest({ note: noteKey, seal, booking: booking.id }).slice(0, 48);
  const body = { id: id_, seal, booking: booking.id, slot: slot.id, terminal: slot.origin,
    issuedAt: at, issuedBy: ctx.actor.name, origin: "measure" as const, evidence };
  return recordPass(book, { ...body, hash: digest(body) }).id;
}

/**
 * Resolve (or, for legacy measurements, create) the pass a gate measurement is
 * registering. An explicit pass must belong to this booking and still be open,
 * and the seal must not also be held by another consignment.
 */
export function bindPass(book: SealBook, slots: Slots, bookings: Bookings, booking: Booking, slot: Slot,
  seal: string, reference: unknown, noteKey: string, evidence: string, at: number, ctx: Context): string {
  if (reference === undefined) {
    return implicitPass(book, slots, bookings, booking, slot, seal, noteKey, evidence, at, ctx);
  }
  const key = id(reference, "seal pass");
  const pass = lookup(book.passes, key, "seal pass");
  requireThat(pass.booking === booking.id && pass.seal === seal && pass.slot === slot.id,
    "seal-pass-mismatch", key);
  requireThat(!book.byPass[pass.id], "seal-returned", key);
  requireThat(livePasses(book, bookings, seal).length === 1, "seal-conflict",
    seal + ": " + livePasses(book, bookings, seal).map(item => item.booking).join(","));
  return pass.id;
}

export function returnSeal(book: SealBook, slots: Slots, bookings: Bookings, manifests: Manifests,
  receiving: Receiving, input: Data, ctx: Context): SealReturn {
  allow(ctx.actor, "gate", "clerk", "receiver");
  fields(input, ["id", "pass", "seal", "booking", "condition", "evidence", "reason"]);
  const key = id(input.id);
  available(book.returns, key, "seal return");
  const condition = option(input.condition, returnConditions, "seal return condition");
  const pass = resolvePass(book, input, bookings);
  if (input.seal !== undefined) {
    requireThat(pass.seal === id(input.seal, "seal"), "seal-version", pass.id);
  }
  if (input.booking !== undefined) {
    requireThat(pass.booking === id(input.booking, "booking"), "seal-version", pass.id);
  }
  const prior = returnForPass(book, pass.id);
  if (prior) {
    // Arrival is also written by receipt.record; accepting the same condition
    // again makes explicit handover handling idempotent.
    requireThat(prior.condition === condition, "seal-already-returned", pass.id);
    return prior;
  }
  const slot = lookup(slots, pass.slot, "slot");
  const booking = lookup(bookings, pass.booking, "booking");
  let terminal: string;
  let manifest: string | undefined;
  if (condition === "arrived") {
    requireThat(ctx.actor.role === "receiver", "forbidden-role", "only the destination records arrival", 403);
    scoped(ctx.actor, slot.destination);
    requireThat(booking.state === "departed" || booking.state === "received", "seal-return-state", booking.id);
    const manifestKey = lookup(manifests.bySlot, slot.id, "slot manifest");
    const found = lookup(manifests.items, manifestKey, "manifest");
    const row = found.rows.find(item => item.booking === booking.id && item.sealPass === pass.id);
    requireThat(row, "seal-manifest-mismatch", pass.id);
    requireThat(ctx.now >= found.issuedAt, "seal-return-time", found.id);
    terminal = slot.destination;
    manifest = found.id;
  } else {
    requireThat(ctx.actor.role === "gate" || ctx.actor.role === "clerk", "forbidden-role",
      "only the origin records a return before loading", 403);
    scoped(ctx.actor, slot.origin);
    requireThat(booking.state !== "departed" && booking.state !== "received", "seal-return-state", booking.id);
    if (condition === "replaced") {
      requireThat(booking.state === "present" || booking.state === "ready", "seal-return-state", booking.id);
    }
    terminal = slot.origin;
  }
  const evidence = fingerprint(input.evidence);
  const reason = input.reason === undefined ? condition : text(input.reason, "seal return reason");
  const body = { id: key, seal: pass.seal, pass: pass.id, booking: booking.id, terminal, condition,
    at: ctx.now, by: ctx.actor.name, evidence, reason, manifest };
  const entry = { ...body, hash: digest(body) };
  book.returns[key] = entry;
  book.byPass[pass.id] = key;
  if (condition === "arrived") {
    const receipt = receiptForPass(receiving, manifest!, pass.id, booking.id);
    if (receipt?.status === "matched") {
      writeCheck(book, pass, entry, receipt.evidence, receipt.recordedBy, "matched-receipt");
    }
  }
  return entry;
}

function resolvePass(book: SealBook, input: Data, bookings: Bookings): SealPass {
  if (input.pass !== undefined) {
    return lookup(book.passes, id(input.pass, "seal pass"), "seal pass");
  }
  requireThat(input.seal !== undefined, "invalid-object", "pass or seal is required", 400);
  const seal = id(input.seal, "seal");
  const open = openPasses(book, seal);
  const booking = input.booking === undefined ? undefined : id(input.booking, "booking");
  const matching = booking === undefined ? open : open.filter(pass => pass.booking === booking);
  requireThat(matching.length === open.length, "seal-pass-ambiguous", seal);
  requireThat(matching.length === 1, "seal-already-returned", seal);
  const pass = matching[0]!;
  requireThat(bookings[pass.booking] !== undefined, "missing-record", "booking: " + pass.booking, 404);
  return pass;
}

function receiptForPass(receiving: Receiving, manifest: string, pass: string,
  booking: string): ReceiptRow | undefined {
  const link = receiving.byBooking[booking];
  if (!link) {
    return undefined;
  }
  const row = receiving.batches[link.batch]?.rows[link.index];
  return row && row.manifest === manifest && row.sealPass === pass ? row : undefined;
}

function writeCheck(book: SealBook, pass: SealPass, entry: SealReturn | undefined, evidence: string,
  by: string, basis: CheckBasis, observation?: string): SealCheck {
  const key = "ck." + digest({ pass: pass.id, ret: entry?.id, basis, observation, evidence }).slice(0, 48);
  const found = book.checks[key];
  if (found) {
    return found;
  }
  const body = { id: key, seal: pass.seal, pass: pass.id, ret: entry?.id, observation,
    basis, by, at: entry?.at ?? book.passes[pass.id]!.issuedAt, evidence };
  const check = { ...body, hash: digest(body) };
  book.checks[key] = check;
  return check;
}

/**
 * Write the arrival return as part of receipt processing. The pass comes from
 * the manifest row, never from the number's current holder, so a delayed or
 * replayed receipt for an old trip cannot close a later trip's seal.
 */
export function recordArrival(book: SealBook, manifests: Manifests, manifestId: string,
  row: ReceiptRow): SealReturn | undefined {
  const pass = book.passes[row.sealPass];
  const manifest = manifests.items[manifestId];
  if (!pass || !manifest || pass.booking !== row.booking) {
    return undefined;
  }
  const prior = returnForPass(book, pass.id);
  if (prior) {
    if (row.status === "matched" && prior.condition === "arrived") {
      writeCheck(book, pass, prior, row.evidence, row.recordedBy, "matched-receipt");
    }
    return prior;
  }
  const key = "rp." + digest({ pass: pass.id, receipt: row.hash }).slice(0, 48);
  const body = { id: key, seal: pass.seal, pass: pass.id, booking: pass.booking,
    terminal: manifest.destination, condition: "arrived" as const, at: row.at, by: row.recordedBy,
    evidence: row.evidence, reason: "arrived at destination", manifest: manifest.id };
  const entry = { ...body, hash: digest(body) };
  book.returns[key] = entry;
  book.byPass[pass.id] = key;
  if (row.status === "matched") {
    writeCheck(book, pass, entry, row.evidence, row.recordedBy, "matched-receipt");
  }
  return entry;
}

/**
 * A ruling that accepts the destination values also confirms that leg's return.
 * A ruling for the origin values does not, because those were already present
 * before loading.
 */
export function confirmArrival(book: SealBook, pass: SealPass, evidence: string, by: string,
  at: number): SealCheck | undefined {
  const ret = returnForPass(book, pass.id);
  if (!ret || ret.condition !== "arrived" || returnSettled(book, ret)) {
    return undefined;
  }
  return writeCheck(book, pass, ret, evidence, by, "verified");
}

export function observeSeal(book: SealBook, input: Data, ctx: Context): SealObservation {
  allow(ctx.actor, "gate", "clerk", "receiver");
  fields(input, ["id", "seal", "pass", "evidence", "reason", "terminal"]);
  const key = id(input.id);
  available(book.observations, key, "seal observation");
  const seal = id(input.seal, "seal");
  const passes = passesOf(book, seal);
  requireThat(passes.length > 0, "seal-unused", seal);
  const latest = passes.at(-1)!;
  const ret = returnForPass(book, latest.id);
  const pending = openPasses(book, seal).length > 0
    || pendingObservations(book, seal).length > 0
    || (ret !== undefined && !returnSettled(book, ret));
  requireThat(pending, "seal-not-pending", seal);
  const pass = input.pass === undefined ? undefined
    : lookup(book.passes, id(input.pass, "seal pass"), "seal pass");
  if (pass) {
    requireThat(pass.seal === seal, "seal-version", pass.id);
  }
  const terminal = input.terminal === undefined ? ctx.actor.scope : id(input.terminal, "terminal");
  if (ctx.actor.role === "gate") {
    scoped(ctx.actor, terminal);
  }
  const body = { id: key, seal, pass: pass?.id, terminal, at: ctx.now, by: ctx.actor.name,
    evidence: fingerprint(input.evidence), reason: text(input.reason, "observation reason") };
  const entry = { ...body, hash: digest(body) };
  book.observations[key] = entry;
  return entry;
}

/**
 * Confirm an unverified return, optionally in the light of a stored physical
 * sighting. Verification is what allows the number to be reissued.
 */
export function verifySeal(book: SealBook, slots: Slots, bookings: Bookings, input: Data,
  ctx: Context): SealCheck {
  allow(ctx.actor, "clerk", "gate", "receiver");
  fields(input, ["id", "pass", "seal", "ret", "observation", "evidence", "reason"]);
  const key = id(input.id);
  available(book.checks, key, "seal verification");
  const observation = input.observation === undefined ? undefined
    : lookup(book.observations, id(input.observation, "observation"), "seal observation");
  const target = input.ret === undefined ? undefined
    : lookup(book.returns, id(input.ret, "seal return"), "seal return");
  const cited = [input.pass === undefined ? undefined : id(input.pass, "seal pass"),
    target?.pass, observation?.pass].filter((value): value is string => value !== undefined);
  requireThat(cited.length > 0, "invalid-object",
    "pass, return or observation is required", 400);
  requireThat(new Set(cited).size === 1, "seal-version", "references disagree");
  const pass = lookup(book.passes, cited[0]!, "seal pass");
  if (input.seal !== undefined) {
    requireThat(pass.seal === id(input.seal, "seal"), "seal-version", pass.id);
  }
  const slot = lookup(slots, pass.slot, "slot");
  requireThat(ctx.actor.scope === slot.origin || ctx.actor.scope === slot.destination,
    "forbidden-scope", ctx.actor.scope, 403);
  requireThat(bookings[pass.booking] !== undefined, "missing-record", "booking: " + pass.booking, 404);
  const ret = returnForPass(book, pass.id);
  if (target) {
    requireThat(target.pass === pass.id, "seal-version", target.id);
  }
  const unverified = target !== undefined && target.pass === pass.id
    && target.condition === "arrived" && !returnSettled(book, target);
  if (unverified) {
    requireThat(target.by !== ctx.actor.name, "independent-review", "return recorder must not verify it", 403);
    const evidence = fingerprint(input.evidence);
    requireThat(evidence !== target.evidence, "independent-evidence", target.id);
  }
  const pending = unverified || (observation !== undefined
    && !Object.values(book.checks).some(check => check.observation === observation.id));
  requireThat(pending, "seal-not-pending", pass.id);
  const evidence = fingerprint(input.evidence);
  text(input.reason ?? "return verified", "verification reason");
  return writeCheck(book, pass, unverified ? target : undefined, evidence,
    ctx.actor.name, "verified", observation?.id);
}

export function stationSeals(book: SealBook, bookings: Bookings, manifests: Manifests,
  yards: Record<string, string>, terminal: string, now: number) {
  const touches = (pass: SealPass) => pass.terminal === terminal
    || returnForPass(book, pass.id)?.terminal === terminal
    || Object.values(manifests.items).some(item => item.origin === terminal
      && item.rows.some(row => row.sealPass === pass.id));
  const rows = Object.values(book.passes).filter(touches)
    .sort((a, b) => a.seal.localeCompare(b.seal) || a.issuedAt - b.issuedAt || a.id.localeCompare(b.id));
  const items = rows.map(pass => {
    const ret = returnForPass(book, pass.id);
    const booking = bookings[pass.booking];
    const dispatched = openedIn(manifests, pass);
    const settled = ret !== undefined && returnSettled(book, ret);
    let where: "in-yard" | "in-transit" | "returned" | "unknown";
    if (dispatched === undefined && booking !== undefined && !closedBooking.includes(booking.state)) {
      where = "in-yard";
    } else if (ret !== undefined) {
      where = settled ? "returned" : "unknown";
    } else if (dispatched !== undefined && booking?.state === "departed") {
      where = "in-transit";
    } else {
      where = "unknown";
    }
    return { pass: pass.id, seal: pass.seal, booking: pass.booking, origin: pass.origin,
      issuedAt: pass.issuedAt, issuedBy: pass.issuedBy, where, returned: ret?.condition,
      returnVerified: ret ? returnSettled(book, ret) : undefined, slot: pass.slot,
      bay: where === "in-yard" ? yards[pass.booking] : undefined };
  });
  const todo = { unverifiedReturn: [] as string[], pendingObservation: [] as string[],
    occupiedTwice: [] as string[], missingReturn: [] as string[] };
  const seenObservation = new Set<string>();
  for (const item of items) {
    if (item.returned === "arrived" && !item.returnVerified) {
      todo.unverifiedReturn.push(item.pass);
    }
    for (const observation of pendingObservations(book, item.seal)) {
      if (!seenObservation.has(observation.id)) {
        seenObservation.add(observation.id);
        todo.pendingObservation.push(observation.id);
      }
    }
  }
  for (const seal of new Set(items.map(item => item.seal))) {
    const live = livePasses(book, bookings, seal);
    if (live.length > 1) {
      todo.occupiedTwice.push(seal);
    }
    if (live.length === 0 && items.some(item => item.seal === seal && item.where === "unknown"
      && item.returned === undefined)) {
      todo.missingReturn.push(seal);
    }
  }
  const bySlot: Record<string, string[]> = {};
  for (const item of items) {
    if (item.where === "in-yard" || item.where === "in-transit") {
      (bySlot[item.slot] ??= []).push(item.pass);
    }
  }
  return { terminal, asOf: now, items: items, bySlot, todo };
}

function openedIn(manifests: Manifests, pass: SealPass): Manifest | undefined {
  return Object.values(manifests.items).find(item => item.origin === pass.terminal
    && item.rows.some(row => row.sealPass === pass.id));
}

export function sealHistory(book: SealBook, bookings: Bookings, manifests: Manifests,
  seal: string, ctx: Context) {
  const passes = passesOf(book, seal);
  requireThat(passes.length > 0, "seal-unused", seal);
  const allowed = new Set<string>();
  for (const pass of passes) {
    allowed.add(pass.terminal);
    for (const manifest of Object.values(manifests.items)) {
      if (manifest.rows.some(row => row.sealPass === pass.id)) {
        allowed.add(manifest.origin);
        allowed.add(manifest.destination);
      }
    }
  }
  requireThat(allowed.has(ctx.actor.scope), "forbidden-scope", ctx.actor.scope, 403);
  const state = availability(book, seal);
  const events = passes.map(pass => {
    const ret = returnForPass(book, pass.id);
    const checks = ret ? Object.values(book.checks).filter(check => check.ret === ret.id) : [];
    return { pass, return: ret, checks };
  });
  const observations = Object.values(book.observations).filter(item => item.seal === seal)
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  const usage = passes.map(pass => ({ booking: pass.booking, slot: pass.slot,
    carrier: bookings[pass.booking]?.carrier, consignment: bookings[pass.booking]?.consignment }));
  const material = { seal, passes, usage, events, observations,
    pending: pendingObservations(book, seal), available: state.available };
  return { ...material, token: digest(material) };
}
