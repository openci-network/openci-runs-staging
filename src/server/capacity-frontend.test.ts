import { expect, test } from "bun:test";
import { LOCALES } from "./locales";

const dist = (name: string) => Bun.file(new URL(`../dist/${name}`, import.meta.url)).text();
const source = `${await dist("i18n.js")}\n${await dist("capacity.js")}`;
const pageText = async (page: string) => ({ textContent: (await dist(page)).match(/<script type="application\/json" id="text">(.*?)<\/script>/)![1]! });
const text = await pageText("index.html");

type FakeEl = {
  tag: string;
  className: string;
  children: (FakeEl | string)[];
  textContent: string;
  title: string;
  append(...kids: unknown[]): void;
  replaceChildren(...kids: unknown[]): void;
  querySelector(sel: string): FakeEl | null;
};

function el(tag: string): FakeEl {
  const node: FakeEl = {
    tag,
    className: "",
    children: [],
    get textContent() {
      return node.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
    },
    set textContent(v: string) {
      node.children = [v];
    },
    title: "",
    append(...kids: unknown[]) {
      for (const k of kids) node.children.push(k as FakeEl | string);
    },
    replaceChildren(...kids: unknown[]) {
      node.children = kids as (FakeEl | string)[];
    },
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

type Doc = {
  documentElement: { lang: string; dataset: { home: string } };
  getElementById(id: string): { textContent: string };
  querySelector(sel: string): null;
  hidden: boolean;
  addEventListener(type: string, fn: () => void): void;
  createElement(tag: string): FakeEl;
  querySelectorAll(sel: string): FakeEl[];
};

type Reply = { ok: boolean; status?: number; json(): Promise<unknown> };

function mountCapacity(first: () => unknown, lang = "en", words = text) {
  const start = Date.UTC(2026, 11, 20, 12, 0, 0);
  let now = start;
  let seq = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const root = el("div");
  const calls: string[] = [];
  let handler = first;
  let visibility: (() => void) | null = null;
  const doc: Doc = {
    documentElement: { lang, dataset: { home: "/" } },
    getElementById: () => words,
    querySelector: () => null,
    hidden: false,
    addEventListener(type, fn) {
      if (type === "visibilitychange") visibility = fn;
    },
    createElement: (tag) => el(tag),
    querySelectorAll: (sel) => (sel === "[data-capacity]" ? [root] : []),
  };
  const fetchFake = async (url: string): Promise<Reply> => {
    calls.push(url);
    return (await handler()) as Reply;
  };
  const setTimeoutFake = (fn: () => void, ms: number) => {
    const id = ++seq;
    timers.set(id, { at: now + ms, run: fn });
    return id;
  };
  const clearTimeoutFake = (id: number) => {
    timers.delete(id);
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
  const script = new Function("document", "fetch", "setTimeout", "clearTimeout", "Date", source);
  return {
    root,
    calls,
    advance,
    now: () => now,
    setHandler: (fn: () => unknown) => {
      handler = fn;
    },
    triggerVisibility: () => visibility?.(),
    setHidden: (v: boolean) => {
      doc.hidden = v;
    },
    start: () => script(doc, fetchFake, setTimeoutFake, clearTimeoutFake, { now: () => now }),
  };
}

function deferredReply() {
  let resolve!: (r: Reply) => void;
  const promise = new Promise<Reply>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const payload = (asOf: number, runnersOnline = 3) => ({
  runnersOnline,
  vcpu: 12,
  memoryGib: 24,
  runningNow: 1,
  buildsToday: 5,
  buildsTodayAtLeast: false,
  avgStartWaitSec: 30,
  waitSamples: 2,
  lastJobAt: null,
  supplyChangedAt: null,
  asOf,
});

async function settle() {
  for (let i = 0; i < 80; i++) await Promise.resolve();
}

test("a failed capacity reload keeps its error visible past the 30 s age tick, and the age line resumes only after a later success", async () => {
  const h = mountCapacity(() => ({ ok: true, json: async () => payload(h.now() - 40_000) }));
  h.start();
  await settle();

  const src = () => h.root.querySelector(".cap-src");
  expect(h.calls).toEqual(["/api/capacity"]);
  expect(src()?.textContent).toContain("real public-market values");
  expect(src()?.textContent).toContain("updated now");

  // A later load fails (RED reproduction: visibilitychange with a failing fetch).
  h.setHandler(() => {
    throw new Error("network down");
  });
  h.triggerVisibility();
  await settle();
  expect(h.calls).toEqual(["/api/capacity", "/api/capacity"]);
  expect(src()?.textContent).toBe("Could not load compute.");

  // The success load's 30 s age timer must not replace the error with the stale update note.
  h.advance(30_000);
  expect(src()?.textContent).toBe("Could not load compute.");
  h.advance(90_000);
  expect(src()?.textContent).toBe("Could not load compute.");

  // A successful load restores the data and the 30 s age refresh.
  h.setHandler(() => ({ ok: true, json: async () => payload(h.now() - 40_000) }));
  h.triggerVisibility();
  await settle();
  expect(src()?.textContent).toContain("real public-market values");
  expect(src()?.textContent).toContain("updated now");
  h.advance(30_000);
  expect(src()?.textContent).toContain("updated 1 minute ago");
});

for (const locale of LOCALES) {
  test(`${locale.code}: a supply change from five days ago is shown by its age, not as a clock time (#510)`, async () => {
    const words = await pageText(`${locale.home.slice(1)}index.html`);
    const h = mountCapacity(() => ({ ok: true, json: async () => ({ ...payload(h.now()), supplyChangedAt: h.now() - 5 * 86_400_000 }) }), locale.tag, words);
    h.start();
    await settle();
    const line = h.root.querySelector(".cap-src")!.textContent;
    const age = new Intl.RelativeTimeFormat(locale.tag, { numeric: "auto" }).format(-5, "day");
    expect(line).toContain(JSON.parse(words.textContent).capacity.changed.replace("{time}", age));
    expect(line).not.toMatch(/\d:\d\d/);
  });
}

test("a non-OK capacity response also keeps its error visible past the 30 s age tick", async () => {
  const h = mountCapacity(() => ({ ok: true, json: async () => payload(h.now() - 40_000) }));
  h.start();
  await settle();
  h.setHandler(() => ({ ok: false, status: 503, json: async () => ({}) }));
  h.triggerVisibility();
  await settle();
  h.advance(30_000);
  expect(h.root.querySelector(".cap-src")?.textContent).toBe("Could not load compute.");
});

test("an older overlapping load does not overwrite a newer successful response", async () => {
  const pending = [deferredReply(), deferredReply()];
  let next = 0;
  const h = mountCapacity(() => pending[next++]!.promise);
  h.start();
  await settle();
  h.triggerVisibility();
  await settle();
  expect(h.calls).toEqual(["/api/capacity", "/api/capacity"]);

  pending[1]!.resolve({ ok: true, json: async () => payload(h.now(), 222) });
  await settle();
  expect(h.root.textContent).toContain("222Runners online");

  pending[0]!.resolve({ ok: true, json: async () => payload(h.now() - 60_000, 111) });
  await settle();
  expect(h.root.textContent).toContain("222Runners online");
  expect(h.root.textContent).not.toContain("111Runners online");
});

test("an older overlapping failure does not overwrite a newer successful response", async () => {
  const pending = [deferredReply(), deferredReply()];
  let next = 0;
  const h = mountCapacity(() => pending[next++]!.promise);
  h.start();
  await settle();
  h.triggerVisibility();
  await settle();
  pending[1]!.resolve({ ok: true, json: async () => payload(h.now(), 222) });
  await settle();
  pending[0]!.resolve({ ok: false, status: 503, json: async () => ({}) });
  await settle();
  expect(h.root.textContent).toContain("222Runners online");
  expect(h.root.textContent).not.toContain("Could not load compute.");
});

test("an older overlapping success does not overwrite a newer error", async () => {
  const pending = [deferredReply(), deferredReply()];
  let next = 0;
  const h = mountCapacity(() => pending[next++]!.promise);
  h.start();
  await settle();
  h.triggerVisibility();
  await settle();
  pending[1]!.resolve({ ok: false, status: 503, json: async () => ({}) });
  await settle();
  pending[0]!.resolve({ ok: true, json: async () => payload(h.now(), 111) });
  await settle();
  expect(h.root.textContent).toContain("Could not load compute.");
  expect(h.root.textContent).not.toContain("111Runners online");
});

test("hiding the tab clears the 10-minute refresh timer; returning visible refreshes once", async () => {
  const h = mountCapacity(() => ({ ok: true, json: async () => payload(h.now()) }));
  h.start();
  await settle();
  expect(h.calls).toEqual(["/api/capacity"]);
  h.setHidden(true);
  h.triggerVisibility();
  await settle();
  h.advance(600_000);
  await settle();
  expect(h.calls).toEqual(["/api/capacity"]);
  h.setHidden(false);
  h.triggerVisibility();
  await settle();
  expect(h.calls).toEqual(["/api/capacity", "/api/capacity"]);
  h.advance(600_000);
  await settle();
  expect(h.calls).toEqual(["/api/capacity", "/api/capacity", "/api/capacity"]);
});

test("hiding the tab stops the 30 s age timer; returning visible resumes it", async () => {
  const h = mountCapacity(() => ({ ok: true, json: async () => payload(h.now() - 40_000) }));
  h.start();
  await settle();
  const src = () => h.root.querySelector(".cap-src");
  expect(src()?.textContent).toContain("updated now");

  h.setHidden(true);
  h.triggerVisibility();
  await settle();
  h.advance(30_000);
  expect(src()?.textContent).toContain("updated now");
  h.advance(60_000);
  expect(src()?.textContent).toContain("updated now");
  expect(h.calls).toEqual(["/api/capacity"]);

  h.setHidden(false);
  h.triggerVisibility();
  await settle();
  expect(h.calls).toEqual(["/api/capacity", "/api/capacity"]);
  expect(src()?.textContent).toContain("updated now");
  h.advance(30_000);
  expect(src()?.textContent).toContain("updated 1 minute ago");
});

test("a capacity load that finishes while hidden does not tick the age label", async () => {
  const pending = deferredReply();
  const h = mountCapacity(() => pending.promise);
  h.start();
  await settle();
  h.setHidden(true);
  h.triggerVisibility();
  await settle();

  pending.resolve({ ok: true, json: async () => payload(h.now() - 40_000) });
  await settle();
  const src = () => h.root.querySelector(".cap-src");
  expect(src()?.textContent).toBe("");
  h.advance(30_000);
  expect(src()?.textContent).toBe("");
  h.advance(60_000);
  expect(src()?.textContent).toBe("");
});
