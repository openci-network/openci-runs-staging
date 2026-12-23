import { afterEach, expect, test } from "bun:test";
import { loadConfig } from "./config";
import { openDb } from "./db";
import { Store } from "./store";

const loaded = loadConfig({
  OPENCI_ORIGIN: "https://openci.test",
  OPENCI_PUBLIC_REPOS: "1",
  OPENCI_WORKER_TOKEN: "x".repeat(40),
  GITHUB_APP_ID: "1",
  GITHUB_CLIENT_ID: "a",
  GITHUB_CLIENT_SECRET: "b",
  GITHUB_APP_SLUG: "test",
  GITHUB_PRIVATE_KEY: "fake",
  GITHUB_WEBHOOK_SECRET: "dummy",
});
if (!loaded.ok) throw new Error("bad test configuration");
const config = loaded.config;

const dbs: ReturnType<typeof openDb>[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function fixture() {
  const db = openDb(":memory:");
  dbs.push(db);
  const now = 1_800_000_000_000;
  const store = new Store(db, config, () => now);
  const alice = store.upsertUser("alice@example.test", 1);
  const bob = store.upsertUser("bob@example.test", 2);
  return { db, store, alice, bob };
}

// #417: 삭제·비공개·이전으로 꺼진 옛 행은 full_name 을 그대로 남기고, 같은 이름의 새 GitHub 저장소는 새 id 로 켜진다.
// 이름 조회가 옛 행을 고르면 API 실행이 403 으로 막히므로, 이름 조회는 활성 행을 고르고 소유 계정이 주어지면 그 계정 행만 고른다.
test("a name lookup skips the disabled duplicate row and prefers the caller's enabled row", () => {
  const { store, alice, bob } = fixture();
  const old = { id: 1, fullName: "acme/gopher", installationId: 10, defaultBranch: "main" };
  store.enableRepo(old, alice);
  store.disableRepos([old.id]);
  const recreated = { id: 2, fullName: "acme/gopher", installationId: 11, defaultBranch: "main" };
  store.enableRepo(recreated, alice);
  const bobRow = { id: 3, fullName: "acme/gopher", installationId: 12, defaultBranch: "main" };
  store.enableRepo(bobRow, bob);

  expect(store.getRepoByName("ACME/Gopher")?.id).toBe(bobRow.id);
  expect(store.getRepoByName("acme/gopher", alice)?.id).toBe(recreated.id);
  expect(store.getRepoByName("acme/gopher", bob)?.id).toBe(bobRow.id);
  expect(store.getRepoByName("acme/gopher", store.upsertUser("third@example.test", 3))).toBeUndefined();
});

test("a name lookup with no enabled row stays undefined instead of returning a disabled duplicate", () => {
  const { store, alice } = fixture();
  const gone = { id: 5, fullName: "acme/gone", installationId: 10, defaultBranch: "main" };
  store.enableRepo(gone, alice);
  store.disableRepos([gone.id]);

  expect(store.getRepoByName("acme/gone")).toBeUndefined();
  expect(store.getRepoByName("acme/gone", alice)).toBeUndefined();
});
