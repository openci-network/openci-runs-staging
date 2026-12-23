import { expect, test } from "bun:test";

const dist = (name: string) => Bun.file(new URL(`../dist/${name}`, import.meta.url)).text();
const source = `${await dist("i18n.js")}\n${await dist("activity.js")}`;
const text = { textContent: (await dist("activity/index.html")).match(/<script type="application\/json" id="text">(.*?)<\/script>/)![1]! };

type FakeEl = {
  tag: string;
  className: string;
  children: (FakeEl | string)[];
  dataset: Record<string, string>;
  attrs: Record<string, string>;
  title: string;
  textContent: string;
  append(...kids: unknown[]): void;
  prepend(...kids: unknown[]): void;
  replaceChildren(...kids: unknown[]): void;
  setAttribute(k: string, v: string): void;
  removeAttribute(k: string): void;
  remove(): void;
  querySelector(sel: string): FakeEl | null;
};

function el(tag: string): FakeEl {
  const node: FakeEl = {
    tag,
    className: "",
    children: [],
    dataset: {},
    attrs: {},
    title: "",
    get textContent() {
      return node.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
    },
    set textContent(v: string) {
      node.children = [v];
    },
    append(...kids: unknown[]) {
      for (const k of kids) node.children.push(k as FakeEl | string);
    },
    prepend(...kids: unknown[]) {
      for (const k of kids) node.children.unshift(k as FakeEl | string);
    },
    replaceChildren(...kids: unknown[]) {
      node.children = kids as (FakeEl | string)[];
    },
    setAttribute(k: string, v: string) {
      node.attrs[k] = v;
    },
    removeAttribute(k: string) {
      delete node.attrs[k];
    },
    remove() {},
    querySelector(sel: string) {
      return find(node, sel);
    },
  };
  return node;
}

function find(node: FakeEl, sel: string): FakeEl | null {
  for (const child of node.children) {
    if (typeof child === "string") continue;
    const hit = sel.startsWith(".") ? child.className.split(/\s+/).includes(sel.slice(1)) : child.tag === sel;
    if (hit) return child;
    const nested = find(child, sel);
    if (nested) return nested;
  }
  return null;
}

function all(root: FakeEl, pred: (n: FakeEl) => boolean, out: FakeEl[] = []): FakeEl[] {
  for (const child of root.children) {
    if (typeof child === "string") continue;
    if (pred(child)) out.push(child);
    all(child, pred, out);
  }
  return out;
}

const hasClass = (n: FakeEl, name: string) => n.className.split(/\s+/).includes(name);

type Reply = { ok: boolean; status?: number; json(): Promise<unknown> };

const activity = (runningNow: number, secondsToday: number, seconds: number, asOf: number) => ({
  runningNow,
  secondsToday,
  asOf,
  recent: [
    { repo: "a/b", sha: "abcdef1234", pr: null, runner: "Open-abc123", status: "running", startedAt: asOf, seconds, reason: null, internal: true },
  ],
});

function mountActivity(mode: "strip" | "full") {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const root = el("section");
  root.dataset.live = mode;
  let handler: () => unknown = () => ({ ok: false });
  let visibility: (() => void) | null = null;
  let tick: (() => void) | null = null;
  const doc = {
    documentElement: { lang: "en", dataset: { home: "/" } },
    getElementById: () => text,
    querySelector: () => null,
    hidden: false,
    addEventListener(type: string, fn: () => void) {
      if (type === "visibilitychange") visibility = fn;
    },
    createElement: (tag: string) => el(tag),
    querySelectorAll: (sel: string) => {
      if (sel === "[data-live]") return [root];
      if (sel === "[data-live] time[data-rel]") return all(root, (n) => n.tag === "time" && "rel" in n.dataset);
      if (sel === "[data-live] .dur[data-base]") return all(root, (n) => hasClass(n, "dur") && "base" in n.dataset);
      return [];
    },
  };
  const setTimeoutFake = (fn: () => void, ms: number) => {
    const id = ++seq;
    timers.set(id, { at: now + ms, run: fn });
    return id;
  };
  const clearTimeoutFake = (id: number) => {
    timers.delete(id);
  };
  const setIntervalFake = (fn: () => void) => {
    tick = fn;
    return 1;
  };
  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      let next: [number, { at: number; run: () => void }] | null = null;
      for (const entry of timers) {
        if (entry[1].at > end) continue;
        if (!next || entry[1].at < next[1].at || (entry[1].at === next[1].at && entry[0] < next[0])) next = entry;
      }
      if (!next) break;
      timers.delete(next[0]);
      now = next[1].at;
      next[1].run();
    }
    now = end;
  };
  const script = new Function("document", "fetch", "setTimeout", "clearTimeout", "setInterval", "performance", source);
  return {
    root,
    doc,
    setHandler: (fn: () => unknown) => {
      handler = fn;
    },
    advance,
    tick: (ms: number) => {
      now += ms;
      tick?.();
    },
    triggerVisibility: () => visibility?.(),
    start: () => script(doc, async (): Promise<Reply> => (await handler()) as Reply, setTimeoutFake, clearTimeoutFake, setIntervalFake, { now: () => now }),
  };
}

async function settle() {
  for (let i = 0; i < 80; i++) await Promise.resolve();
}

const durations = (root: FakeEl) => all(root, (n) => hasClass(n, "dur")).map((n) => n.textContent);
const header = (root: FakeEl) => all(root, (n) => n.tag === "dd").map((n) => n.textContent);
const alertShown = (root: FakeEl) => all(root, (n) => hasClass(n, "live-err")).length > 0;
const stampText = (root: FakeEl) => all(root, (n) => hasClass(n, "live-stamp"))[0]?.textContent ?? "";

test("after a failed refresh the running duration and header freeze, the page keeps the last update time, and the next success restores them at once (openci#410)", async () => {
  const h = mountActivity("full");
  const ok1 = { ok: true, json: async () => activity(1, 61, 60, 1000) };
  h.setHandler(() => ok1);
  h.start();
  await settle();
  expect(durations(h.root)).toEqual(["1m 0s"]);
  expect(header(h.root)).toEqual(["1", "1 min"]);
  const firstStamp = stampText(h.root);
  expect(firstStamp).toContain("Updated");
  expect(alertShown(h.root)).toBe(false);
  expect(h.root.dataset.stale).toBeUndefined();

  h.setHandler(() => {
    throw new Error("network down");
  });
  h.advance(15000);
  await settle();
  expect(alertShown(h.root)).toBe(true);
  expect(h.root.dataset.stale).toBe("true");
  expect(stampText(h.root)).toBe(firstStamp);

  // Ten minutes pass without a successful refresh: the finished run's time must not keep counting up.
  h.tick(600000);
  expect(durations(h.root)).toEqual(["1m 0s"]);
  expect(header(h.root)).toEqual(["1", "1 min"]);

  // The next successful refresh replaces the stale figures at once.
  h.setHandler(() => ({ ok: true, json: async () => activity(2, 125, 90, 601000) }));
  h.advance(15000);
  await settle();
  expect(alertShown(h.root)).toBe(false);
  expect(h.root.dataset.stale).toBeUndefined();
  expect(durations(h.root)).toEqual(["1m 30s"]);
  expect(header(h.root)).toEqual(["2", "2.1 min"]);
  expect(stampText(h.root)).not.toBe(firstStamp);
});

test("the homepage strip freezes its running duration after a failed refresh too (openci#410)", async () => {
  const h = mountActivity("strip");
  h.setHandler(() => ({ ok: true, json: async () => activity(1, 61, 60, 1000) }));
  h.start();
  await settle();
  h.setHandler(() => {
    throw new Error("network down");
  });
  h.advance(15000);
  await settle();
  h.tick(600000);
  expect(alertShown(h.root)).toBe(true);
  expect(durations(h.root)).toEqual(["1m 0s"]);
  expect(header(h.root)).toEqual(["1", "1 min"]);
});

test("when the first load fails there are no stale figures left on screen", async () => {
  const h = mountActivity("full");
  h.setHandler(() => {
    throw new Error("network down");
  });
  h.start();
  await settle();
  expect(alertShown(h.root)).toBe(true);
  expect(header(h.root)).toEqual(["—", "—"]);
  expect(stampText(h.root)).toBe("");
  h.tick(60000);
  expect(durations(h.root)).toEqual([]);
});

test.each(["answers", "fails"])("returning to the tab during a poll fetches at once, and the older poll that %s late changes nothing (openci#533)", async (outcome) => {
  const h = mountActivity("full");
  const replies: PromiseWithResolvers<Reply>[] = [];
  h.setHandler(() => {
    const reply = Promise.withResolvers<Reply>();
    replies.push(reply);
    return reply.promise;
  });
  h.start();
  h.doc.hidden = true;
  h.triggerVisibility();
  h.doc.hidden = false;
  h.triggerVisibility();
  expect(replies.length).toBe(2);

  replies[1]!.resolve({ ok: true, json: async () => activity(2, 125, 90, 601000) });
  await settle();
  expect(header(h.root)).toEqual(["2", "2.1 min"]);

  h.advance(10000);
  if (outcome === "fails") replies[0]!.reject(new Error("network down"));
  else replies[0]!.resolve({ ok: true, json: async () => activity(1, 61, 60, 1000) });
  await settle();
  expect(header(h.root)).toEqual(["2", "2.1 min"]);
  expect(alertShown(h.root)).toBe(false);

  // The next poll stays 15 s after the newest answer, and there is only one.
  h.advance(4999);
  expect(replies.length).toBe(2);
  h.advance(1);
  expect(replies.length).toBe(3);
  h.advance(60000);
  expect(replies.length).toBe(3);
});

test("a run OpenCI closed says why and whether it was charged, whatever else the row holds", async () => {
  const h = mountActivity("full");
  const base = activity(0, 0, 100, 1000);
  const run = { ...base.recent[0], status: "error", reason: "English from the server", closed: "not-accepted" };
  h.setHandler(() => ({ ok: true, json: async () => ({ ...base, recent: [run, { ...run, billedSeconds: 41 }, { ...run, closed: "toString" }] }) }));
  h.start();
  await settle();
  const texts = JSON.parse(await Bun.file(new URL("../site/text/en.json", import.meta.url)).text()).run;
  expect(all(h.root, (n) => hasClass(n, "reason")).map((n) => n.textContent)).toEqual([
    `${texts.closed["not-accepted"]} ${texts.closedFree}`, `${texts.closed["not-accepted"]} ${texts.closedCharged}`, "English from the server",
  ]);
});

test("a passed run says which part of the CI it covered (#560)", async () => {
  const h = mountActivity("full");
  const base = activity(0, 0, 100, 1000);
  const run = (coverage: unknown, status = "passed") => ({ ...base.recent[0], status, reason: null, coverage });
  h.setHandler(() => ({ ok: true, json: async () => ({ ...base, recent: [
    run({ jobs: 1, total: 12 }), run({ jobs: 1, total: 60, more: true }, "failed"), run({ jobs: 1, total: 2, uncounted: true }), run({ uncounted: true }), run({ unknown: true }),
    run(undefined), run(null), run({}), run({ jobs: "1", total: "2" }), run({ jobs: 1, total: 47, more: true }),
  ] }) }));
  h.start();
  await settle();
  expect(all(h.root, (n) => hasClass(n, "reason")).map((n) => n.textContent)).toEqual([
    "Ran 1 of 12 workflow jobs", "Ran 1 of at least 60 workflow jobs", "Ran 1 of 2 workflow jobs · No test results found in the log",
    "No test results found in the log", "Unknown which jobs ran", "Ran 1 of at least 47 workflow jobs",
  ]);
  // A pass that left jobs out must not have the badge of a whole pass; a failure keeps its own.
  expect(all(h.root, (n) => hasClass(n, "st")).map((n) => [n.className, n.textContent])).toEqual([
    ["st passed partial", "Passed 1/12"], ["st failed", "Tests failed"], ["st passed partial", "Passed 1/2"], ["st passed", "Passed"], ["st passed partial", "Passed"],
    ...Array(4).fill(["st passed", "Passed"]), ["st passed partial", "Passed 1/47+"],
  ]);
});

test("a runner that cannot start the job's sandbox is an OpenCI error, other unsupported layouts stay unsupported", async () => {
  const h = mountActivity("full");
  const base = activity(0, 0, 100, 1000);
  const run = (reason: string) => ({ ...base.recent[0], status: "error", reason });
  h.setHandler(() => ({
    ok: true,
    json: async () => ({
      ...base,
      recent: [run("no supported test layout: this runner cannot start a sandbox inside the job (nested user namespaces are blocked on the host)"), run("no supported test layout")],
    }),
  }));
  h.start();
  await settle();
  expect(all(h.root, (n) => hasClass(n, "st")).map((n) => n.className)).toEqual(["st error", "st unsupported"]);
  const reasons = all(h.root, (n) => hasClass(n, "reason")).map((n) => n.textContent);
  expect(reasons[0]).not.toContain("runs-on");
  expect(reasons[1]).toContain("runs-on");
});
