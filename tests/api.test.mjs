import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";

import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs the production bundle (dist/index.cjs) against a throwaway SQLite DB.
// Usage: npm test   (builds first)
const PORT = 5077, B = `http://localhost:${PORT}`, DB = join(tmpdir(), `bbhc-test-${process.pid}.db`);
let srv;
const j = async (m, p, body) => {
  const r = await fetch(B + p, { method: m, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let d; try { d = JSON.parse(t); } catch { d = t; }
  return { s: r.status, d };
};
before(async () => {
  rmSync(DB, { force: true });
  srv = spawn("node", [process.env.SERVER_ENTRY || "dist/index.cjs"], { cwd: process.cwd(), env: { ...process.env, NODE_ENV: "production", PORT: String(PORT), DB_PATH: DB }, stdio: "ignore" });
  for (let i = 0; i < 40; i++) { try { if ((await fetch(B + "/api/games")).ok) return; } catch {} await new Promise(r => setTimeout(r, 250)); }
  throw new Error("server did not start");
});
after(() => { srv?.kill(); rmSync(DB, { force: true }); });

// Smoke (mirrors CI)
test("smoke: GET /api/games returns JSON array", async () => { const r = await j("GET", "/api/games"); assert.equal(r.s, 200); assert.ok(Array.isArray(r.d)); });
test("static: GET / serves SPA index.html", async () => { const r = await fetch(B + "/"); assert.equal(r.status, 200); assert.match(await r.text(), /<div id="root">/); });

// Games CRUD
let gid;
test("games: POST valid -> 201", async () => { const r = await j("POST", "/api/games", { date: "2027-01-10", time: "9:00 PM", location: "Test Rink" }); assert.equal(r.s, 201); gid = r.d.id; assert.equal(r.d.status, "upcoming"); });
test("games: POST missing required -> 400", async () => { const r = await j("POST", "/api/games", { time: "9 PM" }); assert.equal(r.s, 400); });
test("games: GET by id", async () => { const r = await j("GET", `/api/games/${gid}`); assert.equal(r.s, 200); assert.equal(r.d.location, "Test Rink"); });
test("games: GET unknown -> 404", async () => { assert.equal((await j("GET", "/api/games/99999")).s, 404); });
test("games: PATCH score", async () => { const r = await j("PATCH", `/api/games/${gid}`, { homeScore: 3, awayScore: 1, status: "completed" }); assert.equal(r.s, 200); assert.equal(r.d.homeScore, 3); });
test("games: PATCH rejects invalid status value", { todo: "enum validation not implemented yet" }, async () => { const r = await j("PATCH", `/api/games/${gid}`, { status: "banana" }); assert.equal(r.s, 400, `expected 400, got ${r.s} with status=${r.d?.status}`); });
test("games: GET non-numeric id -> 404", async () => { assert.equal((await j("GET", "/api/games/abc")).s, 404); });

// Players / registration
let pid;
const reg = { firstName: "Test", lastName: "Skater", email: "t.skater@example.com", position: "defense", skillLevel: "intermediate", password: "Secret12" };
test("players: register valid -> 201, no hash in response", async () => { const r = await j("POST", "/api/players", reg); assert.equal(r.s, 201); pid = r.d.id; assert.equal(r.d.passwordHash, undefined); assert.equal(r.d.avatarInitials, "TS"); });
test("players: register duplicate email (case-insensitive) -> 400", async () => { const r = await j("POST", "/api/players", { ...reg, email: "T.SKATER@example.com" }); assert.equal(r.s, 400); });
test("players: short password -> 400", async () => { assert.equal((await j("POST", "/api/players", { ...reg, email: "a@x.com", password: "Ab1" })).s, 400); });
test("players: no uppercase -> 400", async () => { assert.equal((await j("POST", "/api/players", { ...reg, email: "b@x.com", password: "secret12" })).s, 400); });
test("players: no digit -> 400", async () => { assert.equal((await j("POST", "/api/players", { ...reg, email: "c@x.com", password: "Secretxx" })).s, 400); });
test("players: GET /api/players must not expose passwordHash", async () => {
  const r = await j("GET", "/api/players"); assert.equal(r.s, 200);
  const leaked = r.d.filter(p => p.passwordHash);
  assert.equal(leaked.length, 0, `${leaked.length} player(s) leak bcrypt hash, e.g. ${leaked[0]?.passwordHash?.slice(0, 7)}...`);
});
test("players: GET /api/players/:id must not expose passwordHash", async () => { const r = await j("GET", `/api/players/${pid}`); assert.equal(r.s, 200); assert.equal(r.d.passwordHash, undefined, "single-player endpoint leaks bcrypt hash"); });
test("players: position 'defense' from form is preserved", { todo: "fixed on fix/position-mapping" }, async () => { const r = await j("GET", `/api/players/${pid}`); assert.equal(r.d.position, "defense", `form sent 'defense', stored '${r.d.position}'`); });
test("players: legacy POST cannot set passwordHash directly", async () => { const r = await j("POST", "/api/players", { name: "Legacy", passwordHash: "plaintext" }); assert.ok(r.s === 400 || r.d.passwordHash === undefined, `legacy path accepted and returned passwordHash='${r.d.passwordHash}'`); });
test("players: PATCH cannot overwrite passwordHash", async () => { const r = await j("PATCH", `/api/players/${pid}`, { passwordHash: "x" }); assert.ok(r.s === 400 || r.d.passwordHash !== "x", "PATCH passes arbitrary body to DB, hash overwritten"); });
test("attendance: GET must not expose passwordHash", async () => {
  await j("POST", `/api/games/${gid}/attendance`, { playerId: pid, status: "in" });
  const r = await j("GET", `/api/games/${gid}/attendance`);
  assert.ok(r.d.length > 0); assert.ok(r.d.every(a => a.player && a.player.passwordHash === undefined), "attendance join leaks hash");
});
test("messages: GET must not expose passwordHash", async () => {
  await j("POST", "/api/messages", { playerId: pid, playerName: "Test Skater", content: "leak check" });
  const r = await j("GET", "/api/messages");
  assert.ok(r.d.some(m => m.player)); assert.ok(r.d.every(m => !m.player || m.player.passwordHash === undefined), "messages join leaks hash");
});
test("players: PATCH still updates normal fields", async () => { const r = await j("PATCH", `/api/players/${pid}`, { phone: "555-0100" }); assert.equal(r.s, 200); assert.equal(r.d.phone, "555-0100"); assert.equal(r.d.passwordHash, undefined); });
test("players: GET unknown -> 404", async () => { assert.equal((await j("GET", "/api/players/99999")).s, 404); });

// Attendance
test("attendance: missing fields -> 400", async () => { assert.equal((await j("POST", `/api/games/${gid}/attendance`, {})).s, 400); });
test("attendance: upsert 'in' then 'out'", async () => {
  assert.equal((await j("POST", `/api/games/${gid}/attendance`, { playerId: pid, status: "in" })).s, 200);
  await j("POST", `/api/games/${gid}/attendance`, { playerId: pid, status: "out" });
  const r = await j("GET", `/api/games/${gid}/attendance`); const mine = r.d.filter(a => a.playerId === pid);
  assert.equal(mine.length, 1, "upsert created duplicates"); assert.equal(mine[0].status, "out");
});
test("attendance: rejects invalid status value", { todo: "enum validation not implemented yet" }, async () => { const r = await j("POST", `/api/games/${gid}/attendance`, { playerId: pid, status: "banana" }); assert.equal(r.s, 400, `expected 400, got ${r.s}`); });
test("attendance: unknown game -> 4xx (not 200/500)", { todo: "FK violation returns 500" }, async () => { const r = await j("POST", `/api/games/99999/attendance`, { playerId: pid, status: "in" }); assert.ok(r.s >= 400 && r.s < 500, `got ${r.s}`); });

// Messages
let mid;
test("messages: POST valid -> 201", async () => { const r = await j("POST", "/api/messages", { playerName: "Test", content: "hi", gameId: gid }); assert.equal(r.s, 201); mid = r.d.id; });
test("messages: POST missing content -> 400", async () => { assert.equal((await j("POST", "/api/messages", { playerName: "Test" })).s, 400); });
test("messages: filter by gameId", async () => { const r = await j("GET", `/api/messages?gameId=${gid}`); assert.ok(r.d.every(m => m.gameId === gid)); assert.ok(r.d.some(m => m.id === mid)); });
test("messages: DELETE -> 204", async () => { assert.equal((await j("DELETE", `/api/messages/${mid}`)).s, 204); });

// Deletes
test("players: DELETE player with attendance -> 204 (no FK crash)", { todo: "needs cascade delete" }, async () => { const r = await j("DELETE", `/api/players/${pid}`); assert.equal(r.s, 204, `got ${r.s}: ${JSON.stringify(r.d).slice(0,200)}`); });
test("games: DELETE game -> 204 (no FK crash)", { todo: "needs cascade delete" }, async () => { const r = await j("DELETE", `/api/games/${gid}`); assert.equal(r.s, 204, `got ${r.s}: ${JSON.stringify(r.d).slice(0,200)}`); });
