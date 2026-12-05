import { test } from "node:test";
import { strict as assert } from "assert";
import { Session, blocked } from "./session.js";
import { base, carrier, clerk, evidence, gate, planner, receiver } from "../src/operations/fixtures.js";
import { inspectState } from "../src/ledger/audit.js";
import type { Manifest } from "../src/terminal/manifests.js";
import type { ReceiptBatch } from "../src/terminal/receipts.js";
import type { SealCheck, SealObservation, SealPass, SealReturn } from "../src/terminal/seals.js";

/** One complete origin-to-destination leg for a single booking. */
function leg(s: Session, id: string, seal: string, kg: number, units: number,
  slotRevision: number) {
  const booking = s.book(id, kg, units);
  const issued = s.issueSeal(id, booking.revision, seal);
  const note = s.weighWith(id, booking.revision, seal, issued.result.id, kg, units);
  s.approve(id, note);
  s.place(id, note.result);
  return { booking, issued: issued.result, note: note.result };
}

function departAndReceive(s: Session, manifestId: string, seal: string, booking: string,
  kg: number, units: number, explanation?: string) {
  s.now = base + 8_000;
  const manifest = s.command<Manifest>(clerk, "manifest.issue", { id: manifestId,
    slot: "slot-one", revision: s.store.query(state => state.slots["slot-one"]!.revision) });
  s.now += 1_000;
  const receipt = s.command<ReceiptBatch>(receiver, "receipt.record", { id: "receipt-" + manifestId,
    manifest: manifest.result.id, hash: manifest.result.hash,
    rows: [{ booking, at: s.now, load: { kg, units }, seal, evidence: evidence("c"), explanation }] });
  return { manifest: manifest.result, receipt: receipt.result };
}

test("同号可跨两班复用，旧清单和目的站补录仍指向原使用批次", t => {
  const s = new Session();
  t.after(() => s.close());
  const slot = s.bootstrap();
  const first = leg(s, "first", "seal-shared", 300, 1, slot.revision);
  const { manifest: one, receipt } = departAndReceive(s, "trip-one", "seal-shared", "first", 300, 1);
  assert.equal(receipt.rows[0]!.status, "matched");
  const returned = s.command<SealReturn>(receiver, "seal.receive", { id: "back-first",
    pass: first.issued.id, condition: "arrived", evidence: evidence("c") });
  // Movement receipt already closed and verified the same pass; repeating it is idempotent.
  assert.equal(returned.result.condition, "arrived");
  const trace = s.query<{ events: { pass: SealPass; return: SealReturn }[] }>(clerk,
    "seal.trace", { seal: "seal-shared" });
  assert.deepEqual(trace.events.map(item => item.pass.booking), ["first"]);
  assert.equal(trace.events[0]!.return.manifest, one.id);
  // A fresh slot on the same route receives a second trip with the reused number.
  s.command(planner, "slot.open", { id: "slot-two", origin: "kunming", destination: "vientiane",
    opens: base + 9_500, cutoff: base + 12_000, departs: base + 16_000, capacityKg: 2400,
    capacityUnits: 8, accepts: ["dry", "chilled"], priceBook: "winter" });
  s.now = base + 10_000;
  const second = s.book("second", 300, 1, "dry", carrier, "slot-two");
  const reuse = s.reuseSeal("second", second.revision, "seal-shared", returned.result.id);
  const note = s.weighWith("second", second.revision, "seal-shared", reuse.result.id, 300, 1);
  s.approve("second", note);
  s.place("second", note.result);
  s.now = base + 16_000;
  const manifest = s.command<Manifest>(clerk, "manifest.issue", { id: "trip-two", slot: "slot-two",
    revision: s.store.query(state => state.slots["slot-two"]!.revision) });
  assert.equal(manifest.result.rows[0]!.sealPass, reuse.result.id);
  const after = s.query<{ passes: SealPass[] }>(clerk, "seal.trace", { seal: "seal-shared" });
  assert.deepEqual(after.passes.map(item => item.booking), ["first", "second"]);
  assert.equal(after.passes[1]!.previous, first.issued.id);
  assert.deepEqual(inspectState(s.store.inspect().state), []);
});

test("发放前须核实上一段归还；待核期间只能登记事实不能发往别票", t => {
  const s = new Session();
  t.after(() => s.close());
  const slot = s.bootstrap();
  const first = leg(s, "dispatch", "seal-loop", 300, 1, slot.revision);
  const { receipt } = departAndReceive(s, "leg-one", "seal-loop", "dispatch", 290, 1, "到站复磅差异");
  assert.equal(receipt.rows[0]!.status, "disputed");
  // The disputed arrival leaves the number unverified: the destination recorded
  // that it saw the cargo, but nobody has confirmed the return yet.
  const held = s.command<SealReturn>(receiver, "seal.receive", { id: "held", pass: first.issued.id,
    condition: "arrived", evidence: evidence("c") });
  assert.equal(held.result.condition, "arrived");
  s.now = base + 9_500;
  s.command(planner, "slot.open", { id: "slot-three", origin: "kunming",
    destination: "vientiane", opens: base + 9_500, cutoff: base + 12_000, departs: base + 16_000,
    capacityKg: 900, capacityUnits: 4, accepts: ["dry"], priceBook: "winter" });
  s.now = base + 9_500;
  const next = s.book("next", 200, 1, "dry", carrier, "slot-three");
  blocked(() => s.command(gate, "seal.issue", { id: "premature", seal: "seal-loop",
    booking: "next", revision: next.revision }), "seal-return-unverified");
  const seen = s.command<SealObservation>(gate, "seal.observe", { id: "sighting", seal: "seal-loop",
    evidence: evidence("f"), reason: "库房先看到同号实物" });
  s.now = base + 9_600;
  blocked(() => s.reuseSeal("next", next.revision, "seal-loop", held.result.id),
    "seal-pending-verification");
  const reconcile = s.command<SealCheck>(clerk, "seal.verify", { id: "reconciled", ret: held.result.id,
    observation: seen.result.id, evidence: evidence("1"), reason: "确认前次归还" });
  assert.equal(reconcile.result.basis, "verified");
  const reuse = s.reuseSeal("next", next.revision, "seal-loop", held.result.id);
  assert.equal(reuse.result.previous, first.issued.id);
  assert.deepEqual(inspectState(s.store.inspect().state), []);
});

test("拆包换签、未装车退运与到站归还的条件各不相同", t => {
  const s = new Session();
  t.after(() => s.close());
  const slot = s.bootstrap();
  const cargo = s.book("cargo", 500, 2);
  const original = s.issueSeal("cargo", cargo.revision, "seal-old", "issue-old");
  const note = s.weighWith("cargo", cargo.revision, "seal-old", original.result.id, 500, 2);
  // Unload the cargo from the yard before reweighing it under a new seal.
  s.place("cargo", note.result);
  s.command(gate, "yard.remove", { id: s.query<{ items: { id: string; hash: string }[] }>(gate, "yard.status",
    { id: "cold" }).items[0]!.id, hash: s.query<{ items: { hash: string }[] }>(gate, "yard.status",
    { id: "cold" }).items[0]!.hash, reason: "拆包复磅" });
  blocked(() => s.reclaim("cargo", original.result.id, "arrived"), "forbidden-role");
  const back = s.reclaim("cargo", original.result.id, "replaced", "d");
  assert.equal((back.result as SealReturn).condition, "replaced");
  const next = s.reuseSeal("cargo", s.store.query(state => state.bookings.cargo!.revision), "seal-old", (back.result as SealReturn).id);
  const second = s.weighWith("cargo", s.store.query(state => state.bookings.cargo!.revision), "seal-old", next.result.id, 510, 2, note.result.hash, "2");
  assert.equal(second.result.sealPass, next.result.id);
  // A never-loaded consignment can still be returned before the truck leaves.
  const absent = s.book("absent", 120, 1);
  const pendingSeal = s.issueSeal("absent", absent.revision, "seal-absent", "issue-absent");
  blocked(() => s.command(clerk, "manifest.issue", { id: "early", slot: "slot-one",
    revision: slot.revision }), "departure-too-early");
  assert.deepEqual(inspectState(s.store.inspect().state), []);
});

test("旧收货来件延迟重发不能释放后来那票的封签", t => {
  const s = new Session();
  t.after(() => s.close());
  const s0 = s.bootstrap();
  // First leg, received with a dispute so its return is not yet verified.
  const first = leg(s, "earlier", "seal-recycled", 300, 1, s0.revision);
  const { manifest: older, receipt } = departAndReceive(s, "trip-old", "seal-recycled", "earlier", 300, 1);
  assert.equal(receipt.rows[0]!.status, "matched");
  const back = s.command<SealReturn>(receiver, "seal.receive", { id: "older-back", pass: first.issued.id,
    condition: "arrived", evidence: evidence("c") });
  // A later trip on a fresh slot reuses the checked number for another consignment.
  s.now = base + 9_500;
  s.command(planner, "slot.open", { id: "slot-later", origin: "kunming", destination: "vientiane",
    opens: base + 9_500, cutoff: base + 12_000, departs: base + 16_000, capacityKg: 900,
    capacityUnits: 4, accepts: ["dry"], priceBook: "winter" });
  const later = s.book("later", 200, 1, "dry", carrier, "slot-later");
  const reuse = s.reuseSeal("later", later.revision, "seal-recycled", back.result.id);
  const note = s.weighWith("later", later.revision, "seal-recycled", reuse.result.id, 200, 1);
  s.approve("later", note);
  s.place("later", note.result);
  s.now = base + 16_000;
  const manifest = s.command<Manifest>(clerk, "manifest.issue", { id: "trip-new", slot: "slot-later",
    revision: s.store.query(state => state.slots["slot-later"]!.revision) });
  assert.equal(manifest.result.rows[0]!.sealPass, reuse.result.id);
  s.now = base + 17_000;
  // A delayed re-delivery of the older trip's handover arrives after the reuse.
  // It names the old pass, so it can only reaffirm that leg, never the new one.
  const replay = s.command<SealReturn>(receiver, "seal.receive", { id: "trip-old-replay",
    pass: first.issued.id, condition: "arrived", evidence: evidence("9") });
  assert.equal(replay.result.pass, first.issued.id);
  assert.equal(replay.result.manifest, older.id);
  // The later consignment's pass must still be open; only the old one was closed again.
  assert.equal(s.store.query(state => state.seals.byPass[reuse.result.id]), undefined);
  assert.equal(s.store.query(state => state.seals.byPass[first.issued.id]), back.result.id);
  const station = s.query<{ todo: Record<string, string[]>; items: { pass: string; where: string }[] }>(
    clerk, "seal.station", { terminal: "kunming" });
  assert.deepEqual(station.items.map(item => [item.pass, item.where]),
    [[first.issued.id, "returned"], [reuse.result.id, "in-transit"]]);
  assert.deepEqual(station.todo.unverifiedReturn, []);
  assert.deepEqual(inspectState(s.store.inspect().state), []);
});

test("起运站可看到封签在库内、暂存仓位与运输中，并给出缺失与待核待办", t => {
  const s = new Session();
  t.after(() => s.close());
  const slot = s.bootstrap();
  const here = leg(s, "here", "seal-here", 300, 1, slot.revision);
  const leaves = leg(s, "leaves", "seal-leaves", 200, 1, slot.revision);
  const absent = s.book("absent", 100, 1);
  s.issueSeal("absent", absent.revision, "seal-absent");
  const before = s.query<{ items: { pass: string; where: string; bay?: string }[];
    todo: Record<string, string[]> }>(clerk, "seal.station", { terminal: "kunming" });
  assert.deepEqual(before.items.map(item => [item.pass, item.where]).sort((a, b) =>
    String(a[0]).localeCompare(String(b[0]))),
  [["issue-absent", "in-yard"], [here.issued.id, "in-yard"], [leaves.issued.id, "in-yard"]]
    .sort((a, b) =>
    String(a[0]).localeCompare(String(b[0]))));
  assert.equal(before.items.find(item => item.pass === here.issued.id)?.bay, "cold");
  s.now = base + 9_000;
  const manifest = s.command<Manifest>(clerk, "manifest.issue", { id: "ship", slot: "slot-one",
    revision: s.store.query(state => state.slots["slot-one"]!.revision) });
  assert.deepEqual(manifest.result.omissions.map(item => [item.booking, item.outcome]),
    [["absent", "no-show"]]);
  const after = s.query<{ items: { pass: string; where: string; returned?: string }[];
    todo: Record<string, string[]> }>(clerk, "seal.station", { terminal: "kunming" });
  const where = new Map(after.items.map(item => [item.pass, item.where]));
  assert.equal(where.get(here.issued.id), "in-transit");
  assert.equal(where.get(leaves.issued.id), "in-transit");
  assert.equal(where.get("issue-absent"), "unknown");
  // The never-measured consignment still holds a seal that must be returned.
  assert.deepEqual(after.todo.missingReturn, ["seal-absent"]);
  assert.deepEqual(after.todo.occupiedTwice, []);
  assert.deepEqual(inspectState(s.store.inspect().state), []);
});
