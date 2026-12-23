import { afterEach, expect, test } from "bun:test";
import { loadConfig } from "./config";
import { openDb } from "./db";
import { Store } from "./store";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const loaded = loadConfig({
  OPENCI_ORIGIN: "https://openci.test", OPENCI_PUBLIC_REPOS: "1", OPENCI_WORKER_TOKEN: "x".repeat(40),
  GITHUB_APP_ID: "1", GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b", GITHUB_APP_SLUG: "test",
  GITHUB_PRIVATE_KEY: "fake", GITHUB_WEBHOOK_SECRET: "dummy", OPENCI_CREDIT_REFUSE: "-100",
});
if (!loaded.ok) throw new Error("bad test configuration");
const settings = loaded.config;
const dbs: ReturnType<typeof openDb>[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

function fixture(limits: Partial<typeof settings.limits> = {}) {
  const db = openDb(":memory:");
  dbs.push(db);
  let time = 1_800_000_000_000;
  let shas = 0;
  const store = new Store(db, { ...settings, limits: { ...settings.limits, ...limits } }, () => time);
  const repo = { id: 7, fullName: "acme/repo", installationId: 9, defaultBranch: "main" };
  const submit = (userId: number) => {
    store.enableRepo(repo, userId);
    return store.enqueue({ repo: store.getRepo(7)!, sha: String(++shas).padStart(40, "0"), pr: null, userId });
  };
  const run = (userId: number) => {
    const made = submit(userId);
    if (!made.ok) throw new Error(made.message);
    return made.run.id;
  };
  const spend = (userId: number, seconds: number) => {
    const id = run(userId);
    db.query("INSERT INTO fish_orders(run_id, state, requested_at, finished_at, seconds) VALUES (?, 'closed', ?, ?, ?)").run(id, time, time, seconds);
    db.query("UPDATE runs SET status = 'passed', finished_at = ? WHERE id = ?").run(time, id);
  };
  const kept = () => db.query("SELECT github_id, debt FROM deleted_usage").all();
  const links = () => db.query("SELECT github_id, run_id FROM deleted_runs").all();
  return { db, store, submit, run, spend, kept, links, tick: (ms: number) => { time += ms; } };
}

test("in every order of sign-ins and deletions a GitHub account reaches its own data only", () => {
  const people = [101, 102, 103];
  const emails = ["a@example.test", "b@example.test"];
  const steps = [...people.flatMap((person) => emails.map((email) => ({ person, email }))), ...people.map((person) => ({ person, email: null }))];
  const orders = steps.flatMap((a) => steps.flatMap((b) => steps.flatMap((c) => steps.map((d) => [a, b, c, d]))));
  const f = fixture();
  const note = f.db.query("INSERT INTO api_tokens(user_id, token_hash, name, hint, created_at) VALUES (?, ?, ?, '', 1)");
  for (const legacy of [false, true]) {
    for (const order of orders) {
      f.db.run("DELETE FROM users");
      const owned = new Map<number, string[]>();
      // 번호가 없는 옛 행은 이메일이 같아도 누구의 계정도 되지 않는다.
      if (legacy) {
        const { id } = f.db.query<{ id: number }, []>("INSERT INTO users(email, created_at) VALUES ('a@example.test', 1) RETURNING id").get()!;
        note.run(id, "legacy", "legacy");
      }
      order.forEach(({ person, email }, at) => {
        if (email === null) {
          const row = f.db.query<{ id: number }, [number]>("SELECT id FROM users WHERE github_id = ?").get(person);
          if (row) f.store.deleteUser(row.id);
          owned.delete(person);
          return;
        }
        const id = f.store.upsertUser(email, person);
        if (!owned.has(person)) owned.set(person, []);
        const seen = f.db.query<{ name: string }, [number]>("SELECT name FROM api_tokens WHERE user_id = ? ORDER BY id").all(id).map((row) => row.name);
        if (!Bun.deepEquals(seen, owned.get(person))) throw new Error(`${JSON.stringify(order)} step ${at}: ${seen} instead of ${owned.get(person)}`);
        expect(f.db.query("SELECT email, github_id FROM users WHERE id = ?").get(id)).toEqual({ email, github_id: person });
        note.run(id, String(at), String(at));
        owned.get(person)!.push(String(at));
      });
    }
  }
});

test("the GitHub id of an account can never be changed, removed or added later", () => {
  const { db, store } = fixture();
  const id = store.upsertUser("a@example.test", 101);
  for (const value of ["NULL", "102"]) expect(() => db.run(`UPDATE users SET github_id = ${value} WHERE id = ${id}`)).toThrow("never changes");
  db.run(`UPDATE users SET github_id = 101 WHERE id = ${id}`);
  db.run("INSERT INTO users(id, email, created_at) VALUES (9, 'old@example.test', 1)");
  expect(() => db.run("UPDATE users SET github_id = 102 WHERE id = 9")).toThrow("never changes");
});

test("credit debt follows the GitHub account through an email change, deletion and a new sign-up", () => {
  const f = fixture();
  const first = f.store.upsertUser("a@example.test", 101);
  f.spend(first, 500);
  expect(f.store.upsertUser("b@example.test", 101)).toBe(first);
  expect(f.submit(first)).toMatchObject({ ok: false, reason: "debt" });
  f.store.deleteUser(first);
  expect(f.kept()).toEqual([{ github_id: 101, debt: 500 }]);
  // 같은 이메일의 다른 GitHub 계정은 빚을 물려받지 않는다.
  expect(f.store.credit(f.store.upsertUser("b@example.test", 102)).balance).toBe(0);

  const second = f.store.upsertUser("c@example.test", 101);
  expect(f.store.credit(second)).toMatchObject({ balance: -500, standing: "refused" });
  expect(f.submit(second)).toMatchObject({ ok: false, reason: "debt" });
  f.store.deleteUser(second);
  const third = f.store.upsertUser("c@example.test", 101);
  f.tick(91 * DAY);
  f.store.purge();
  expect(f.store.credit(third).balance).toBe(-500);
  f.db.query("INSERT INTO credit_contributions(user_id, seconds, since, until, at) VALUES (?, 600, 0, 1, 1)").run(third);
  f.store.deleteUser(third);
  expect(f.kept()).toEqual([]);
});

test("an order settled after the deletion is charged its final seconds, whenever that happens", () => {
  // 삭제할 때의 run 상태와 그때까지 관찰한 초, 그리고 정산 결과. 다시 가입한 계정은 항상 정산한 초만큼만 빚진다.
  const cases = [
    { status: "running", seen: 60, final: 200, testsRan: 0, credit: 0, debt: 200 },
    { status: "queued", seen: null, final: 50, testsRan: 0, credit: 0, debt: 50 },
    { status: "cancelled", seen: 100, final: 100, testsRan: 0, credit: 0, debt: 100 },
    { status: "error", seen: 100, final: 100, testsRan: 1, credit: 0, debt: 100 },
    { status: "error", seen: 100, final: 100, testsRan: 0, credit: 0, debt: 0 },
    { status: "running", seen: 60, final: 200, testsRan: 0, credit: 150, debt: 200 },
  ];
  const steps = ["delete", "join", "purge", "delete", "join", "purge"];
  for (const { status, seen, final, testsRan, credit, debt } of cases) {
    for (let settleAfter = 1; settleAfter <= steps.length; settleAfter++) {
      const f = fixture();
      let id = f.store.upsertUser("a@example.test", 101);
      const run = f.run(id);
      if (credit) f.db.query("INSERT INTO credit_contributions(user_id, seconds, since, until, at) VALUES (?, ?, 0, 1, 1)").run(id, credit);
      f.db.query("UPDATE runs SET status = ? WHERE id = ?").run(status, run);
      f.db.query("INSERT INTO fish_orders(run_id, state, requested_at, seconds) VALUES (?, 'running', 1, ?)").run(run, seen);
      steps.forEach((step, at) => {
        if (step === "delete") f.store.deleteUser(id);
        if (step === "join") id = f.store.upsertUser("a@example.test", 101);
        if (step === "purge") { f.tick(2 * DAY); f.store.purge(); }
        if (at + 1 === settleAfter) f.db.query("UPDATE fish_orders SET finished_at = 2, seconds = ?, tests_ran = ? WHERE run_id = ?").run(final, testsRan, run);
      });
      f.store.purge();
      expect({ status, settleAfter, balance: f.store.credit(id).balance + 0 }).toEqual({ status, settleAfter, balance: 0 - debt });
      expect(f.links()).toEqual([]);
      expect(f.kept()).toEqual(debt ? [{ github_id: 101, debt }] : []);
    }
  }
});

test("unused credit of a deleted account never pays for a later account", () => {
  for (const settle of ["before the second deletion", "after it"]) {
    const f = fixture();
    const first = f.store.upsertUser("a@example.test", 101);
    const run = f.run(first);
    f.db.query("INSERT INTO credit_contributions(user_id, seconds, since, until, at) VALUES (?, 1000, 0, 1, 1)").run(first);
    f.db.query("INSERT INTO fish_orders(run_id, state, requested_at, seconds) VALUES (?, 'running', 1, 40)").run(run);
    const close = () => f.db.query("UPDATE fish_orders SET finished_at = 2, seconds = 30 WHERE run_id = ?").run(run);
    f.store.deleteUser(first);
    const second = f.store.upsertUser("a@example.test", 101);
    f.spend(second, 200);
    if (settle === "before the second deletion") close();
    f.store.deleteUser(second);
    close();
    expect(f.store.credit(f.store.upsertUser("a@example.test", 101)).balance).toBe(-230);
  }
});

test("seconds a later account already repaid are not owed again after its deletion", () => {
  const f = fixture();
  const first = f.store.upsertUser("a@example.test", 101);
  const run = f.run(first);
  f.db.query("INSERT INTO fish_orders(run_id, state, requested_at, seconds) VALUES (?, 'running', 1, 30)").run(run);
  f.store.deleteUser(first);
  f.db.query("UPDATE fish_orders SET finished_at = 2 WHERE run_id = ?").run(run);
  const second = f.store.upsertUser("a@example.test", 101);
  expect(f.store.credit(second).balance).toBe(-30);
  f.db.query("INSERT INTO credit_contributions(user_id, seconds, since, until, at) VALUES (?, 100, 0, 1, 1)").run(second);
  f.store.deleteUser(second);
  expect(f.store.credit(f.store.upsertUser("a@example.test", 101)).balance).toBe(0);
});

test("debt without an account is dropped after 90 days", () => {
  const f = fixture();
  const id = f.store.upsertUser("a@example.test", 101);
  f.spend(id, 500);
  f.store.deleteUser(id);
  f.tick(90 * DAY - 1);
  f.store.purge();
  expect(f.kept()).toHaveLength(1);
  f.tick(1);
  f.store.purge();
  expect(f.kept()).toEqual([]);
});

test("used hourly, daily and compute limits survive deletion for their own window and are then erased", () => {
  const f = fixture({ accountPerHour: 1, accountPerDay: 2, accountComputeSecPerDay: 1000 });
  const first = f.store.upsertUser("a@example.test", 101);
  const run = f.run(first);
  f.db.query("INSERT INTO attempts(run_id, user_id, started_at, limit_ms, ended_at) VALUES (?, ?, ?, 600000, ?)").run(run, first, 1_800_000_000_000 - 400_000, 1_800_000_000_000);
  f.store.deleteUser(first);
  const second = f.store.upsertUser("a@example.test", 101);
  expect(f.store.remainingComputeSec(second)).toBe(600);
  expect(f.submit(second)).toMatchObject({ ok: false, message: "You reached the hourly run limit" });
  f.tick(HOUR);
  f.run(second);
  f.tick(HOUR);
  expect(f.submit(second)).toMatchObject({ ok: false, message: "You reached the daily run limit" });
  f.tick(22 * HOUR);
  f.store.purge();
  expect(f.links()).toEqual([]);
  expect(f.store.remainingComputeSec(second)).toBe(1000);
  f.run(second);
});

test("deleting an account again does not extend the hour or the day of its earlier runs", () => {
  const f = fixture({ accountPerHour: 1, accountComputeSecPerDay: 1000 });
  let id = f.store.upsertUser("a@example.test", 101);
  const run = f.run(id);
  f.db.query("INSERT INTO attempts(run_id, user_id, started_at, limit_ms, ended_at) VALUES (?, ?, ?, 500000, ?)").run(run, id, 1_800_000_000_000 - 500_000, 1_800_000_000_000);
  const again = (ms: number) => { f.store.deleteUser(id); f.tick(ms); id = f.store.upsertUser("a@example.test", 101); };
  again(HOUR - 1);
  expect(f.submit(id)).toMatchObject({ ok: false, message: "You reached the hourly run limit" });
  again(1);
  expect(f.submit(id).ok).toBe(true);
  again(22 * HOUR);
  expect(f.store.remainingComputeSec(id)).toBe(500);
  again(HOUR);
  expect(f.store.remainingComputeSec(id)).toBe(1000);
});

test("deleting an account that owes nothing leaves nothing under its GitHub id", () => {
  const f = fixture();
  const id = f.store.upsertUser("a@example.test", 101);
  f.run(id);
  f.store.deleteUser(id);
  expect(f.kept()).toEqual([]);
  expect(f.links()).toEqual([]);
});
