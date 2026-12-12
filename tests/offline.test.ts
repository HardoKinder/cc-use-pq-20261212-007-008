import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { consume, hash } from "../src/stream/framing.js";
import { openProgram } from "../src/program/intake.js";
import { assembleBoard } from "../src/signs/boards.js";
import { OFFLINE_LIMIT, encodeLine, offlinePackage, signLine, type OfflinePackage } from "../src/signs/offline.js";
import { captionHash } from "../src/signs/localized.js";
import { verifyPayload } from "../src/stream/provenance.js";
import { command } from "../src/main.js";
import { area, layout, parts, program, project, window } from "../examples/fixtures.js";
import type { Caption, Event, Review } from "../src/program/events.js";

function fragmented(routeSource: Uint8Array, captionSource: Uint8Array, routeChunk: number, captionChunk = routeChunk) {
  return openProgram([
    { id: "route", data: consume("route", parts(routeSource, routeChunk)) },
    { id: "editors", data: consume("editors", parts(captionSource, captionChunk)) },
  ]);
}

function reconstructed(pack: OfflinePackage) {
  return Buffer.concat(pack.lines.map(encodeLine));
}

test("offline package is identical for any fragmentation and keeps whole characters", () => {
  const p = project();
  const accented: Caption = { ...p.second, text: "Hill walk café" };
  const approved: Review = { ...p.c2, textHash: captionHash(accented.text) };
  const captionSource = layout([p.first, accented, p.c1, approved]);
  const packs = [1, 2, 3, 7, 13, 64, 1024, 4096, 131072].map(chunk =>
    offlinePackage(assembleBoard(fragmented(p.routeSource, captionSource, chunk), area, 1, ...window, ["zh", "en", "yue"])));
  const reference = packs[0];
  for (const pack of packs) {
    assert.deepEqual(pack, reference);
  }
  const staggered = offlinePackage(assembleBoard(fragmented(p.routeSource, captionSource, 1, 131072),
    area, 1, ...window, ["zh", "en", "yue"]));
  assert.deepEqual(staggered, reference);

  assert.equal(reference.limit, OFFLINE_LIMIT);
  assert.deepEqual(reference.locales, ["en", "yue", "zh"]);
  assert.deepEqual(reference.lines.map(row => [row.requested, row.language, row.fallback]),
    [["en", "en", false], ["yue", "zh", true], ["zh", "zh", false]]);
  assert.deepEqual(reference.pending, []);
  assert.deepEqual(reference.held, []);
  assert.deepEqual(reference.issues, []);
  assert.deepEqual(reference.groups, [{ display: "show", languages: ["en", "zh"], fallbacks: ["yue"], held: [] }]);
  assert.deepEqual(reference.simultaneous, ["en", "zh"]);

  const en = reference.lines.find(row => row.language === "en")!;
  assert.equal(en.text, "Hill walk café");
  const enBytes = encodeLine(en);
  assert.ok(enBytes.indexOf(Buffer.from("café", "utf-8")) >= 0);
  assert.equal(enBytes.indexOf(Buffer.from("café", "utf-8")), -1);
  const zh = reference.lines.find(row => row.requested === "zh")!;
  assert.equal(zh.text, "山风与陶笛 🎐");
  assert.ok(encodeLine(zh).indexOf(Buffer.from("🎐", "utf-8")) >= 0);
  assert.ok(reference.lines.every(row => !row.text.includes("�")));

  const payload = reconstructed(reference);
  assert.equal(payload.length, reference.bytes);
  assert.equal(hash(payload), reference.digest);
  assert.equal(reference.bytes, reference.lines.reduce((sum, row) => sum + encodeLine(row).length, 0));

  const buffers: Record<string, Uint8Array> = { route: p.routeSource, editors: captionSource };
  assert.ok(reference.witnesses.length > 0);
  for (const proof of reference.witnesses) {
    assert.equal(verifyPayload(proof, parts(buffers[proof.source], 7)).valid, true);
  }
});

test("the 512 KiB ceiling packs whole lines only and lists the rest as to-do", () => {
  const p = project();
  const displays = 2100;
  const events: Event[] = [];
  const captions: Caption[] = [];
  const reviews: Review[] = [];
  for (let i = 0; i < displays; i++) {
    const display = "show-" + String(i).padStart(4, "0");
    events.push({ ...p.event, display });
    const zh: Caption = { ...p.first, display, text: `山风与陶笛 🎐 ${i}` };
    const en: Caption = { ...p.second, display, text: `Hill walk café ${i}` };
    captions.push(zh, en);
    reviews.push({ ...p.c1, display, textHash: captionHash(zh.text) },
      { ...p.c2, display, textHash: captionHash(en.text) });
  }
  const build = (chunk: number) => {
    const data = openProgram([
      { id: "route", data: consume("route", parts(layout([p.route, ...events]), chunk)) },
      { id: "captions", data: consume("captions", parts(layout(captions), chunk)) },
      { id: "reviews", data: consume("reviews", parts(layout(reviews), chunk)) },
    ]);
    const board = assembleBoard(data, area, 1, ...window, ["zh", "en"]);
    const total = board.notices.reduce((sum, row) => sum + encodeLine(signLine(row)).length, 0);
    return { pack: offlinePackage(board), total };
  };
  const { pack, total } = build(4096);
  for (const chunk of [7, 131072]) {
    assert.deepEqual(build(chunk).pack, pack);
  }
  assert.ok(total > OFFLINE_LIMIT);
  assert.equal(pack.limit, OFFLINE_LIMIT);
  assert.ok(pack.bytes <= OFFLINE_LIMIT);
  assert.equal(pack.lines.length + pack.pending.length, displays * 2);
  assert.ok(pack.pending.length > 0);
  assert.ok(pack.bytes + pack.pending[0].needed > OFFLINE_LIMIT);
  assert.equal(pack.bytes + pack.pending.reduce((sum, row) => sum + row.needed, 0), total);
  const payload = reconstructed(pack);
  assert.equal(payload.length, pack.bytes);
  assert.equal(hash(payload), pack.digest);
  assert.ok(pack.lines.every(row => !row.text.includes("�")));
  assert.ok(pack.lines.some(row => row.text.includes("🎐")));
  assert.deepEqual(pack.simultaneous, ["en", "zh"]);
});

test("one byte short and no free slot move whole lines to the to-do list", () => {
  const p = project();
  const board = assembleBoard(p.programs(), area, 1, ...window, ["zh", "en", "yue"]);
  const sizes = board.notices.map(row => encodeLine(signLine(row)).length);
  const total = sizes.reduce((sum, size) => sum + size, 0);

  const exact = offlinePackage(board, total);
  assert.equal(exact.bytes, total);
  assert.equal(exact.lines.length, 3);
  assert.deepEqual(exact.pending, []);

  const short = offlinePackage(board, total - 1);
  assert.equal(short.bytes, total - sizes[2]);
  assert.deepEqual(short.pending, [{ display: "show", requested: "zh", language: "zh", fallback: false, needed: sizes[2] }]);
  assert.equal(hash(reconstructed(short)), short.digest);
  assert.ok(short.lines.every(row => !row.text.includes("�")));

  const zhLine = encodeLine(signLine(board.notices[2]));
  const iconAt = zhLine.indexOf(Buffer.from("🎐", "utf-8"));
  assert.ok(iconAt > 0);
  assert.ok(iconAt + 2 < sizes[2]);
  const midIcon = offlinePackage(board, sizes[0] + sizes[1] + iconAt + 2);
  assert.equal(midIcon.bytes, sizes[0] + sizes[1]);
  assert.equal(midIcon.pending.length, 1);
  assert.equal(midIcon.pending[0].needed, sizes[2]);
  const packed = reconstructed(midIcon);
  assert.deepEqual(packed.toString("utf-8").trimEnd().split("\n").map(row => JSON.parse(row)), midIcon.lines.map(row => JSON.parse(JSON.stringify(row))));
  assert.ok(midIcon.lines.every(row => row.requested !== "zh"));

  const none = offlinePackage(board, Math.min(...sizes) - 1);
  assert.equal(none.bytes, 0);
  assert.equal(none.lines.length, 0);
  assert.equal(none.pending.length, 3);
  assert.equal(none.digest, hash(Buffer.alloc(0)));
  assert.deepEqual(none.pending.map(row => row.needed), sizes);

  assert.throws(() => offlinePackage(board, 0), /offline package budget/);
  assert.throws(() => offlinePackage(board, OFFLINE_LIMIT + 1), /offline package budget/);
  assert.doesNotThrow(() => offlinePackage(board, OFFLINE_LIMIT));
});

test("similar old drafts and another version's approval never reach the sign", () => {
  const p = project();
  const older = { ...p.first, text: "山风与陶笛🎐" };
  const mixed = program([p.route, p.event], [p.first, older, p.second, p.c1, p.c2], 1);
  const heldPack = offlinePackage(assembleBoard(mixed, area, 1, ...window, ["zh", "en", "yue"]));
  assert.deepEqual(heldPack.held.map(row => [row.language, row.cause]),
    [["yue", "caption pending"], ["zh", "caption contested"]]);
  assert.deepEqual(heldPack.simultaneous, ["en"]);
  assert.deepEqual(heldPack.groups[0].languages, ["en"]);
  assert.deepEqual(heldPack.groups[0].fallbacks, []);
  assert.deepEqual(heldPack.lines.map(row => row.language), ["en"]);

  const stale = program([p.route, p.event], [p.first, p.second, p.c1, { ...p.c2, textHash: captionHash(older.text) }], 1);
  const stalePack = offlinePackage(assembleBoard(stale, area, 1, ...window, ["en"]));
  assert.deepEqual(stalePack.lines, []);
  assert.deepEqual(stalePack.held.map(row => row.cause), ["caption stale"]);

  const selfReview = program([p.route, p.event], [p.first, p.second, p.c1, { ...p.c2, reviewer: p.second.author }], 1);
  const selfPack = offlinePackage(assembleBoard(selfReview, area, 1, ...window, ["en"]));
  assert.deepEqual(selfPack.held.map(row => row.cause), ["caption same-editor"]);

  const rivalEvent = program([p.route, p.event, { ...p.event, stop: "lake" }], [p.first, p.second, p.c1, p.c2],  1);
  const rivalPack = offlinePackage(assembleBoard(rivalEvent, area, 1, ...window, ["zh"]));
  assert.deepEqual(rivalPack.held.map(row => [row.language, row.cause]), [[null, "different event records"]]);
  assert.equal(rivalPack.lines.length, 0);
  assert.deepEqual(rivalPack.simultaneous, []);
});

test("CLI package command enforces the ceiling and is chunk-invariant", async t => {
  const p = project();
  const root = await mkdtemp(join(tmpdir(), "offline-package-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const route = join(root, "route");
  const editors = join(root, "editors");
  await writeFile(route, p.routeSource);
  await writeFile(editors, p.captionSource);
  const paths = ["route=" + route, "editors=" + editors];
  const coarse = await command(["package", "131072", area, "1", "10", "120", "en,yue,zh", "524288", ...paths]);
  const fine = await command(["package", "1", area, "1", "10", "120", "en,yue,zh", "524288", ...paths]);
  assert.deepEqual(fine, coarse);
  assert.ok(coarse && typeof coarse === "object" && "simultaneous" in coarse && "limit" in coarse);
  assert.equal(coarse.limit, OFFLINE_LIMIT);
  assert.deepEqual(coarse.simultaneous, ["en", "zh"]);
  await assert.rejects(command(["package", "1", area, "1", "10", "120", "en", "524289", ...paths]), /invalid numeric/);
  await assert.rejects(command(["package", "1", area, "1", "10", "120", "en", "0", ...paths]), /invalid numeric/);
});
