import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const workerScript = new Script(
  readFileSync(new URL("../public/service-worker.js", import.meta.url), "utf8"),
  { filename: "service-worker.js" },
);
const origin = "https://example.test";

type LifecycleEvent = {
  waitUntil: (completion: Promise<unknown>) => void;
};
type WorkerFetchEvent = {
  request: Pick<Request, "method" | "mode" | "url">;
  respondWith: (response: Promise<Response>) => void;
};
type WorkerEvents = {
  install: LifecycleEvent;
  activate: LifecycleEvent;
  fetch: WorkerFetchEvent;
};

function loadWorker() {
  const listeners = new Map<keyof WorkerEvents, (event: never) => void>();
  const cache = {
    addAll: vi.fn<(urls: string[]) => Promise<void>>().mockResolvedValue(),
    put: vi.fn(),
  };
  const caches = {
    open: vi
      .fn<(name: string) => Promise<typeof cache>>()
      .mockResolvedValue(cache),
    keys: vi.fn<() => Promise<string[]>>().mockResolvedValue([]),
    delete: vi.fn<(name: string) => Promise<boolean>>().mockResolvedValue(true),
    match: vi
      .fn<(request: Request | string) => Promise<Response | undefined>>()
      .mockResolvedValue(undefined),
  };
  const fetch = vi.fn<typeof globalThis.fetch>();
  const claim = vi.fn<() => Promise<void>>().mockResolvedValue();

  workerScript.runInNewContext({
    URL,
    caches,
    fetch,
    self: {
      addEventListener: (
        type: keyof WorkerEvents,
        handler: (event: never) => void,
      ) => listeners.set(type, handler),
      location: { origin },
      skipWaiting: vi.fn(),
      clients: { claim },
    },
  });

  function dispatch<Type extends keyof WorkerEvents>(
    type: Type,
    event: WorkerEvents[Type],
  ) {
    const listener = listeners.get(type);
    if (!listener) throw new Error(`${type} イベントのリスナーがありません。`);
    listener(event as never);
  }

  return { cache, caches, claim, dispatch, fetch };
}

function settlesBeforeNextTurn(completion: Promise<unknown>) {
  return Promise.race([
    completion.then(() => true),
    new Promise<boolean>((resolve) => setImmediate(() => resolve(false))),
  ]);
}

describe("Service Workerのキャッシュ", () => {
  it("静的な案内とアイコンを事前取得し、古いキャッシュを削除してページを制御する", async () => {
    const { cache, caches, claim, dispatch } = loadWorker();
    const precache = Promise.withResolvers<void>();
    cache.addAll.mockReturnValue(precache.promise);
    const install = vi.fn<LifecycleEvent["waitUntil"]>();
    dispatch("install", { waitUntil: install });
    expect(install).toHaveBeenCalled();
    const installing = Promise.all(install.mock.calls.map(([work]) => work));
    expect(await settlesBeforeNextTurn(installing)).toBe(false);
    expect(new Set(cache.addAll.mock.calls.flatMap(([urls]) => urls))).toEqual(
      new Set([
        "/offline.html",
        "/manifest.webmanifest",
        "/icon.svg",
        "/icons/icon-maskable.svg",
        "/icons/icon-192.png",
        "/icons/icon-512.png",
        "/icons/icon-maskable.png",
        "/icons/apple-touch-icon.png",
        "/icons/shortcut-note.png",
        "/icons/shortcut-globe.png",
      ]),
    );
    precache.resolve();
    await installing;

    const currentCache = caches.open.mock.calls[0][0];
    caches.keys.mockResolvedValue(["old-cache", currentCache]);
    const removal = Promise.withResolvers<boolean>();
    caches.delete.mockReturnValue(removal.promise);
    const activate = vi.fn<LifecycleEvent["waitUntil"]>();
    dispatch("activate", { waitUntil: activate });
    expect(activate).toHaveBeenCalled();
    const activating = Promise.all(activate.mock.calls.map(([work]) => work));
    expect(await settlesBeforeNextTurn(activating)).toBe(false);
    expect(caches.delete).toHaveBeenCalledExactlyOnceWith("old-cache");
    expect(claim).not.toHaveBeenCalled();
    removal.resolve(true);
    await activating;
    expect(claim).toHaveBeenCalledOnce();
  });

  it.each(["/api/memos", "/static/app-deadbeef.js"])(
    "事前取得の対象外である %s の取得に介入しない",
    (path) => {
      const { caches, dispatch, fetch } = loadWorker();
      const respondWith = vi.fn();
      dispatch("fetch", { request: new Request(origin + path), respondWith });
      expect(respondWith).not.toHaveBeenCalled();
      expect(caches.match).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("対象アイコンはキャッシュを使い、未取得でもネットワーク応答を保存しない", async () => {
    const { cache, caches, dispatch, fetch } = loadWorker();
    const request = new Request(`${origin}/icon.svg`);
    const entries = new Map([
      [request.url, new Response("cached icon")],
      [`${origin}/offline.html`, new Response("offline page")],
    ]);
    caches.match.mockImplementation(async (key) =>
      entries.get(
        typeof key === "string" ? new URL(key, origin).href : key.url,
      ),
    );
    fetch.mockImplementation(async (input) => {
      const url = new URL(input instanceof Request ? input.url : input, origin);
      return new Response(
        url.href === request.url ? "network icon" : "unknown asset",
      );
    });
    const respondWith = vi.fn<WorkerFetchEvent["respondWith"]>();

    dispatch("fetch", { request, respondWith });
    expect(await (await respondWith.mock.calls[0][0]).text()).toBe(
      "cached icon",
    );
    expect(fetch).not.toHaveBeenCalled();

    entries.delete(request.url);
    dispatch("fetch", { request, respondWith });
    expect(await (await respondWith.mock.calls[1][0]).text()).toBe(
      "network icon",
    );
    expect(fetch).toHaveBeenCalledOnce();
    expect(cache.put).not.toHaveBeenCalled();
  });

  it("ページ遷移の応答を保存せず、オフライン時だけ代替ページを返す", async () => {
    const { cache, caches, dispatch, fetch } = loadWorker();
    const network = new Response("memo page");
    const offline = new Response("offline page");
    fetch
      .mockResolvedValueOnce(network)
      .mockRejectedValueOnce(new Error("offline"));
    caches.match.mockResolvedValue(offline);
    const request = {
      method: "GET",
      mode: "navigate",
      url: `${origin}/`,
    } as const;
    const respondWith = vi.fn<WorkerFetchEvent["respondWith"]>();

    dispatch("fetch", { request, respondWith });
    await expect(respondWith.mock.calls[0][0]).resolves.toBe(network);
    expect(caches.match).not.toHaveBeenCalled();

    dispatch("fetch", { request, respondWith });
    await expect(respondWith.mock.calls[1][0]).resolves.toBe(offline);
    expect(caches.match).toHaveBeenCalledExactlyOnceWith("/offline.html");
    expect(cache.put).not.toHaveBeenCalled();
  });
});
