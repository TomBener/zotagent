import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AGENT_EDIT_TAG, runEdit } from "../../src/edit.js";

const overrides = { zoteroLibraryId: "123456", zoteroLibraryType: "user", zoteroApiKey: "secret" };
const BASE = "https://api.zotero.org/users/123456";

type Item = Record<string, unknown> & { key: string; version: number; itemType: string };

function article(key: string, extra: Record<string, unknown> = {}): Item {
  return {
    key,
    version: 10,
    itemType: "journalArticle",
    title: `Title ${key}`,
    creators: [{ creatorType: "author", lastName: "袁", firstName: "振杰" }],
    volume: "02",
    issue: "",
    pages: "97-102+128",
    tags: [{ tag: "keep" }, { tag: "auto", type: 1 }],
    collections: ["COLL0001"],
    relations: {},
    dateAdded: "2020-01-01T00:00:00Z",
    dateModified: "2020-01-01T00:00:00Z",
    ...extra,
  };
}

interface FakeOptions {
  /** Called before each POST is applied; may mutate the store (a concurrent edit). */
  beforePost?: (store: Map<string, Item>, postCount: number) => void;
  /** Return a Response (or throw) to override a request. */
  intercept?: (method: string, url: string, getCount: number) => Response | undefined;
}

/** A small in-memory Zotero: multi-key GET and versioned multi-object POST. */
function fakeZotero(items: Item[], options: FakeOptions = {}) {
  const store = new Map(items.map((item) => [item.key, structuredClone(item)]));
  const posts: Array<Array<Record<string, unknown>>> = [];
  const gets: string[] = [];
  let library = 100;
  const fetchMock: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    assert.equal(new Headers(init?.headers).get("Zotero-API-Key"), "secret");
    if (method === "GET") gets.push(url);
    const intercepted = options.intercept?.(method, url, gets.length);
    if (intercepted) return intercepted;
    if (method === "GET") {
      const parsed = new URL(url);
      assert.equal(parsed.pathname, "/users/123456/items");
      const keys = (parsed.searchParams.get("itemKey") ?? "").split(",");
      const rows = keys.flatMap((key) => (store.has(key) ? [{ key, data: structuredClone(store.get(key)) }] : []));
      return new Response(JSON.stringify(rows), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    assert.equal(method, "POST");
    assert.equal(url, `${BASE}/items`);
    const payloads = JSON.parse(String(init?.body)) as Array<Record<string, unknown>>;
    posts.push(payloads);
    options.beforePost?.(store, posts.length);
    const answer = { successful: {} as Record<string, unknown>, unchanged: {}, failed: {} as Record<string, unknown> };
    payloads.forEach((payload, index) => {
      const current = store.get(String(payload.key))!;
      if (payload.version !== current.version) {
        answer.failed[String(index)] = { key: payload.key, code: 412, message: "Item has been modified since specified version" };
        return;
      }
      library += 1;
      const { key: _key, version: _version, ...changes } = payload;
      Object.assign(current, changes, { version: library });
      answer.successful[String(index)] = { key: current.key, version: library, data: current };
    });
    return new Response(JSON.stringify(answer), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  return { fetchMock, store, posts, gets };
}

function inputFile(entries: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "zotagent-edit-"));
  const path = join(dir, "edits.json");
  writeFileSync(path, JSON.stringify(entries));
  return path;
}

test("a dry run reports old and new values and writes nothing", async () => {
  const zotero = fakeZotero([article("AAAA0001"), article("AAAA0002", { volume: "2" })]);
  const outcome = await runEdit(
    inputFile([
      { key: "AAAA0001", volume: "2", pages: "97-102, 128" },
      { key: "AAAA0002", volume: "2" },
      { key: "ZZZZ0000", volume: "1" },
      { key: "AAAA0001x" },
    ]),
    { apply: false },
    overrides,
    zotero.fetchMock,
  );

  assert.equal(outcome.applied, false);
  assert.deepEqual(outcome.summary, { wouldChange: 1, unchanged: 1, errors: 2 });
  assert.deepEqual(outcome.results[0], {
    key: "AAAA0001",
    status: "would-change",
    version: 10,
    itemType: "journalArticle",
    title: "Title AAAA0001",
    changes: [
      { field: "volume", old: "02", new: "2" },
      { field: "pages", old: "97-102+128", new: "97-102, 128" },
    ],
  });
  assert.equal(outcome.results[1]?.status, "unchanged");
  assert.equal(outcome.results[2]?.error?.code, "NOT_FOUND");
  assert.equal(outcome.results[3]?.error?.code, "INVALID_INPUT");
  assert.equal(zotero.posts.length, 0);
  assert.equal(zotero.gets.length, 1);
  const query = new URL(zotero.gets[0]!).searchParams;
  assert.equal(query.get("itemKey"), "AAAA0001,AAAA0002,ZZZZ0000");
  assert.equal(query.get("limit"), "50");
  assert.equal(query.get("includeTrashed"), "1");
});

test("apply sends only the changed fields, the fetched version, and the agent tag", async () => {
  const zotero = fakeZotero([article("AAAA0001"), article("AAAA0002", { volume: "2" })]);
  const outcome = await runEdit(
    inputFile([
      {
        key: "AAAA0001",
        volume: "2",
        issue: "",
        creators: [{ creatorType: "author", name: "袁振杰" }],
        addTags: ["new", "keep"],
        removeTags: ["auto"],
        addCollections: ["COLL0002"],
        removeCollections: ["COLL0001"],
      },
      { key: "AAAA0002", volume: "2" },
    ]),
    { apply: true },
    overrides,
    zotero.fetchMock,
  );

  assert.deepEqual(outcome.summary, { changed: 1, unchanged: 1, errors: 0 });
  assert.equal(zotero.posts.length, 1);
  assert.deepEqual(zotero.posts[0], [
    {
      key: "AAAA0001",
      version: 10,
      volume: "2",
      creators: [{ creatorType: "author", name: "袁振杰" }],
      collections: ["COLL0002"],
      tags: [{ tag: "keep" }, { tag: "new" }, { tag: AGENT_EDIT_TAG }],
    },
  ]);
  assert.deepEqual(
    outcome.results[0]?.changes?.map((change) => change.field),
    ["volume", "creators", "collections", "tags"],
  );
  assert.deepEqual(outcome.results[0]?.changes?.at(-1), {
    field: "tags",
    old: ["keep", "auto"],
    new: ["keep", "new"],
  });
});

test("the agent tag is not sent again when the item already carries it", async () => {
  const zotero = fakeZotero([article("AAAA0001", { tags: [{ tag: AGENT_EDIT_TAG }] })]);
  await runEdit(inputFile({ key: "AAAA0001", volume: "2" }), { apply: true }, overrides, zotero.fetchMock);
  assert.deepEqual(zotero.posts[0], [{ key: "AAAA0001", version: 10, volume: "2" }]);
});

test("a field the item type lacks fails that item only", async () => {
  const zotero = fakeZotero([article("AAAA0001"), article("AAAA0002")]);
  const outcome = await runEdit(
    inputFile([
      { key: "AAAA0001", university: "Harvard" },
      { key: "AAAA0002", volume: "2" },
    ]),
    { apply: true },
    overrides,
    zotero.fetchMock,
  );
  assert.deepEqual(outcome.results[0]?.error, {
    code: "INVALID_FIELD",
    message: "university is not a field of journalArticle items.",
  });
  assert.equal(outcome.results[1]?.status, "changed");
  assert.equal(zotero.posts[0]?.length, 1);
});

test("child items cannot be filed into collections", async () => {
  const attachment: Item = { key: "ATT00001", version: 5, itemType: "attachment", title: "PDF", path: "attachments:a.pdf", tags: [] };
  const zotero = fakeZotero([attachment]);
  const outcome = await runEdit(
    inputFile([{ key: "ATT00001", addCollections: ["COLL0001"] }]),
    { apply: false },
    overrides,
    zotero.fetchMock,
  );
  assert.equal(outcome.results[0]?.error?.code, "INVALID_FIELD");
});

test("an item changed elsewhere since the fetch is fetched, compared, and written once more", async () => {
  const zotero = fakeZotero([article("AAAA0001")], {
    beforePost: (store, postCount) => {
      if (postCount === 1) Object.assign(store.get("AAAA0001")!, { version: 11, abstractNote: "added meanwhile" });
    },
  });
  const outcome = await runEdit(inputFile({ key: "AAAA0001", volume: "2" }), { apply: true }, overrides, zotero.fetchMock);

  assert.equal(zotero.posts.length, 2);
  assert.equal(zotero.posts[1]?.[0]?.version, 11);
  assert.deepEqual(outcome.results[0]?.changes, [{ field: "volume", old: "02", new: "2" }]);
  assert.equal(outcome.results[0]?.status, "changed");
  assert.equal(outcome.results[0]?.version, 101);
  assert.equal(zotero.store.get("AAAA0001")?.volume, "2");
  assert.equal(zotero.store.get("AAAA0001")?.abstractNote, "added meanwhile");
});

test("a field someone else changed during the write is not overwritten", async () => {
  for (const [field, concurrent] of [
    ["volume", "3"],
    ["creators", [{ creatorType: "author", lastName: "袁", firstName: "振杰" }, { creatorType: "author", name: "新作者" }]],
  ] as const) {
    const zotero = fakeZotero([article("AAAA0001")], {
      beforePost: (store, postCount) => {
        if (postCount === 1) Object.assign(store.get("AAAA0001")!, { version: 11, [field]: concurrent });
      },
    });
    const outcome = await runEdit(
      inputFile({ key: "AAAA0001", volume: "2", creators: [{ creatorType: "author", name: "袁振杰" }] }),
      { apply: true },
      overrides,
      zotero.fetchMock,
    );
    assert.equal(zotero.posts.length, 1, field);
    assert.equal(outcome.results[0]?.error?.code, "VERSION_CONFLICT", field);
    assert.match(outcome.results[0]?.error?.message ?? "", new RegExp(`changed ${field}`));
    assert.deepEqual(zotero.store.get("AAAA0001")?.[field], concurrent);
  }
});

test("a pinned version refuses an item that changed since it was read", async () => {
  const zotero = fakeZotero([article("AAAA0001", { version: 12 })]);
  const dryRun = await runEdit(inputFile({ key: "AAAA0001", version: 10, volume: "2" }), { apply: false }, overrides, zotero.fetchMock);
  assert.equal(dryRun.results[0]?.error?.code, "VERSION_CONFLICT");
  assert.match(dryRun.results[0]?.error?.message ?? "", /changed since version 10 \(it is now version 12\)/);
  assert.equal(dryRun.results[0]?.version, 12);

  const applied = await runEdit(inputFile({ key: "AAAA0001", version: 10, volume: "2" }), { apply: true }, overrides, zotero.fetchMock);
  assert.equal(applied.results[0]?.error?.code, "VERSION_CONFLICT");
  assert.equal(zotero.posts.length, 0);
});

test("a write saved on an attempt whose answer was lost reads as unchanged after the resend", async () => {
  for (const pinned of [true, false]) {
    const store = article("AAAA0001");
    let posts = 0;
    const fetchMock: typeof fetch = async (input, init) => {
      if ((init?.method ?? "GET") === "GET") {
        return new Response(JSON.stringify([{ data: structuredClone(store) }]), { status: 200 });
      }
      posts += 1;
      const [payload] = JSON.parse(String(init?.body)) as Array<Record<string, unknown>>;
      if (posts === 1) {
        // Saved, but the answer is a 503 that asks for a retry.
        Object.assign(store, { volume: payload!.volume, version: 11 });
        return new Response("busy", { status: 503, headers: { "Retry-After": "0" } });
      }
      return new Response(JSON.stringify({ failed: { "0": { code: 412, message: "Item has been modified" } } }), { status: 200 });
    };
    const entry = { key: "AAAA0001", volume: "2", ...(pinned ? { version: 10 } : {}) };
    const outcome = await runEdit(inputFile(entry), { apply: true }, overrides, fetchMock, async () => {});
    assert.equal(outcome.results[0]?.status, "unchanged", `pinned: ${pinned}`);
    assert.equal(posts, 2, `pinned: ${pinned}`);
  }
});

test("an item that already holds the entry's values is unchanged, not a conflict", async () => {
  // Re-running a pinned batch after its answer was lost: the item moved on
  // to a newer version, but only because this very edit was saved.
  const saved = fakeZotero([article("AAAA0001", { version: 15, volume: "2" })]);
  const rerun = await runEdit(inputFile({ key: "AAAA0001", version: 10, volume: "2" }), { apply: true }, overrides, saved.fetchMock);
  assert.equal(rerun.results[0]?.status, "unchanged");
  assert.equal(saved.posts.length, 0);

  // Someone else set the same value while the write was in flight.
  const sameValue = fakeZotero([article("AAAA0001")], {
    beforePost: (store, postCount) => {
      if (postCount === 1) Object.assign(store.get("AAAA0001")!, { version: 11, volume: "2" });
    },
  });
  const raced = await runEdit(inputFile({ key: "AAAA0001", volume: "2" }), { apply: true }, overrides, sameValue.fetchMock);
  assert.equal(raced.results[0]?.status, "unchanged");
  assert.equal(sameValue.posts.length, 1);
});

test("a pinned version is sent as the precondition and a 412 is not written again", async () => {
  const unchangedSince = fakeZotero([article("AAAA0001")]);
  await runEdit(inputFile({ key: "AAAA0001", version: 10, volume: "2" }), { apply: true }, overrides, unchangedSince.fetchMock);
  assert.equal(unchangedSince.posts[0]?.[0]?.version, 10);

  const racing = fakeZotero([article("AAAA0001")], {
    beforePost: (store) => {
      store.get("AAAA0001")!.version = 11;
    },
  });
  const outcome = await runEdit(inputFile({ key: "AAAA0001", version: 10, volume: "2" }), { apply: true }, overrides, racing.fetchMock);
  assert.equal(racing.posts.length, 1);
  assert.equal(outcome.results[0]?.error?.code, "VERSION_CONFLICT");
});

test("a second conflict is reported, not retried", async () => {
  const zotero = fakeZotero([article("AAAA0001")], {
    beforePost: (store) => {
      store.get("AAAA0001")!.version += 1;
    },
  });
  const outcome = await runEdit(inputFile({ key: "AAAA0001", volume: "2" }), { apply: true }, overrides, zotero.fetchMock);
  assert.equal(zotero.posts.length, 2);
  assert.equal(outcome.results[0]?.error?.code, "VERSION_CONFLICT");
});

test("a failed chunk keeps the results of the chunks around it", async () => {
  const items = Array.from({ length: 120 }, (_, i) => article(`K${String(i).padStart(7, "0")}`));
  const zotero = fakeZotero(items, {
    intercept: (method, _url, getCount) =>
      method === "GET" && getCount === 2 ? new Response("server error", { status: 500 }) : undefined,
  });
  const outcome = await runEdit(
    inputFile(items.map((item) => ({ key: item.key, volume: "2" }))),
    { apply: true },
    overrides,
    zotero.fetchMock,
  );
  assert.deepEqual(outcome.summary, { changed: 70, unchanged: 0, errors: 50 });
  assert.equal(outcome.results[0]?.status, "changed");
  assert.equal(outcome.results[50]?.error?.code, "REQUEST_FAILED");
  assert.match(outcome.results[50]?.error?.message ?? "", /500/);
  assert.equal(outcome.results[100]?.status, "changed");
});

test("a write that gets no answer says it may have been saved", async () => {
  const zotero = fakeZotero([article("AAAA0001")], {
    intercept: (method) => {
      if (method === "POST") throw new Error("Request timed out after 30000ms");
      return undefined;
    },
  });
  const outcome = await runEdit(inputFile({ key: "AAAA0001", volume: "2" }), { apply: true }, overrides, zotero.fetchMock);
  assert.equal(outcome.results[0]?.error?.code, "REQUEST_FAILED");
  assert.match(outcome.results[0]?.error?.message ?? "", /may or may not have been saved/);
});

test("a server error on the write says it may have been saved; a 4xx says it was refused", async () => {
  for (const [status, message] of [
    [502, /may or may not have been saved/],
    [403, /^Zotero refused the write \(403\)/],
  ] as const) {
    const zotero = fakeZotero([article("AAAA0001")], {
      intercept: (method) => (method === "POST" ? new Response("upstream", { status }) : undefined),
    });
    const outcome = await runEdit(inputFile({ key: "AAAA0001", volume: "2" }), { apply: true }, overrides, zotero.fetchMock);
    assert.equal(outcome.results[0]?.error?.code, "REQUEST_FAILED");
    assert.match(outcome.results[0]?.error?.message ?? "", message);
  }
});

test("Zotero's per-object refusals are reported per item", async () => {
  const zotero = fakeZotero([article("AAAA0001")], {
    intercept: (method) =>
      method === "POST"
        ? new Response(JSON.stringify({ failed: { "0": { key: "AAAA0001", code: 400, message: "Invalid creator type" } } }), {
            status: 200,
          })
        : undefined,
  });
  const outcome = await runEdit(
    inputFile({ key: "AAAA0001", creators: [{ creatorType: "nobody", name: "X" }] }),
    { apply: true },
    overrides,
    zotero.fetchMock,
  );
  assert.deepEqual(outcome.results[0]?.error, { code: "WRITE_FAILED", message: "Zotero refused the change (400): Invalid creator type" });
});

test("after a 412, a failed re-fetch or a vanished item is reported for that item", async () => {
  const refetchFails = fakeZotero([article("AAAA0001")], {
    beforePost: (store) => {
      store.get("AAAA0001")!.version += 1;
    },
    intercept: (method, _url, getCount) =>
      method === "GET" && getCount === 2 ? new Response("down", { status: 500 }) : undefined,
  });
  const failed = await runEdit(inputFile({ key: "AAAA0001", volume: "2" }), { apply: true }, overrides, refetchFails.fetchMock);
  assert.equal(failed.results[0]?.error?.code, "REQUEST_FAILED");
  assert.match(failed.results[0]?.error?.message ?? "", /500/);

  const vanished = fakeZotero([article("AAAA0001")], {
    beforePost: (store) => {
      store.get("AAAA0001")!.version += 1;
    },
    intercept: (method, _url, getCount) =>
      method === "GET" && getCount === 2 ? new Response("[]", { status: 200 }) : undefined,
  });
  const gone = await runEdit(inputFile({ key: "AAAA0001", volume: "2" }), { apply: true }, overrides, vanished.fetchMock);
  assert.equal(gone.results[0]?.error?.code, "NOT_FOUND");
});

test("an empty creators list clears the creators", async () => {
  const zotero = fakeZotero([article("AAAA0001")]);
  const outcome = await runEdit(inputFile({ key: "AAAA0001", creators: [] }), { apply: true }, overrides, zotero.fetchMock);
  assert.equal(outcome.results[0]?.status, "changed");
  assert.deepEqual(zotero.posts[0]?.[0]?.creators, []);
});

test("an unreadable or incomplete write answer is reported per item", async () => {
  const notJson = fakeZotero([article("AAAA0001")], {
    intercept: (method) => (method === "POST" ? new Response("<html>ok</html>", { status: 200 }) : undefined),
  });
  const unreadable = await runEdit(inputFile({ key: "AAAA0001", volume: "2" }), { apply: true }, overrides, notJson.fetchMock);
  assert.equal(unreadable.results[0]?.error?.code, "REQUEST_FAILED");
  assert.match(unreadable.results[0]?.error?.message ?? "", /not JSON, so the write may or may not have been saved/);

  const silent = fakeZotero([article("AAAA0001")], {
    intercept: (method) => (method === "POST" ? new Response(JSON.stringify({ successful: {} }), { status: 200 }) : undefined),
  });
  const missing = await runEdit(inputFile({ key: "AAAA0001", volume: "2" }), { apply: true }, overrides, silent.fetchMock);
  assert.deepEqual(missing.results[0]?.error, { code: "WRITE_FAILED", message: "Zotero did not report this object." });
});

test("input checks reject entries edit cannot apply safely", async () => {
  const zotero = fakeZotero([article("AAAA0001")]);
  const cases: Array<[unknown, RegExp]> = [
    [{ key: "AAAA0001", tags: [{ tag: "x" }] }, /use addTags \/ removeTags/],
    [{ key: "AAAA0001", collections: ["COLL0001"] }, /use addCollections \/ removeCollections/],
    [{ key: "AAAA0001", itemType: "book" }, /cannot set itemType/],
    [{ key: "AAAA0001", deleted: true }, /cannot set deleted/],
    [{ key: "AAAA0001", version: "10", volume: "2" }, /version must be a positive integer/],
    [{ key: "AAAA0001", version: 10 }, /Nothing to change/],
    [{ key: "AAAA0001", volume: 2 }, /volume must be a string/],
    [{ key: "AAAA0001" }, /Nothing to change/],
    [{ key: "AAAA0001", addTags: ["a"], removeTags: ["a"] }, /both added and removed/],
    [{ key: "AAAA0001", removeTags: [AGENT_EDIT_TAG] }, /cannot remove it/],
    [{ key: "AAAA0001", addCollections: ["bad"] }, /Collection keys must be 8 characters/],
    [{ key: "AAAA0001", creators: [{ creatorType: "author", name: "A", lastName: "B" }] }, /mixes name/],
    [{ key: "AAAA0001", creators: [{ name: "A" }] }, /needs a creatorType/],
    [{ key: "abcd0001", volume: "2" }, /8-character Zotero item key/],
  ];
  for (const [entry, message] of cases) {
    const outcome = await runEdit(inputFile([entry]), { apply: true }, overrides, zotero.fetchMock);
    assert.equal(outcome.results[0]?.error?.code, "INVALID_INPUT", JSON.stringify(entry));
    assert.match(outcome.results[0]?.error?.message ?? "", message);
  }
  assert.equal(zotero.posts.length, 0);
});

test("a key repeated in the input fails the later entry", async () => {
  const zotero = fakeZotero([article("AAAA0001")]);
  const outcome = await runEdit(
    inputFile([
      { key: "AAAA0001", volume: "2" },
      { key: "AAAA0001", pages: "1" },
    ]),
    { apply: false },
    overrides,
    zotero.fetchMock,
  );
  assert.equal(outcome.results[0]?.status, "would-change");
  assert.match(outcome.results[1]?.error?.message ?? "", /same key appears earlier/);
});
