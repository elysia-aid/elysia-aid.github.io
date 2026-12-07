import { afterEach, describe, expect, it, vi } from "vitest";
import type { VaultApi } from "../src/api.js";
import { b64u } from "../src/b64.js";
import { enablePush, resyncPush } from "../src/push.js";

const KEY = new Uint8Array(65).fill(7);
KEY[0] = 4;
const OTHER = new Uint8Array(65).fill(9);

function fakeSub(key: Uint8Array) {
  return {
    options: { applicationServerKey: key.buffer.slice(0) },
    unsubscribe: vi.fn(async () => true),
    toJSON: () => ({ endpoint: "https://fcm.googleapis.com/fcm/send/x", expirationTime: null, keys: { p256dh: "p", auth: "a" } }),
  };
}

function setup(existing: ReturnType<typeof fakeSub> | null, perm: NotificationPermission = "granted") {
  const created = fakeSub(KEY);
  const pushManager = {
    getSubscription: vi.fn(async () => existing),
    subscribe: vi.fn(async (_o: PushSubscriptionOptionsInit) => created),
  };
  vi.spyOn(navigator.serviceWorker, "ready", "get").mockReturnValue(Promise.resolve({ pushManager } as unknown as ServiceWorkerRegistration));
  vi.spyOn(Notification, "requestPermission").mockResolvedValue(perm);
  vi.spyOn(Notification, "permission", "get").mockReturnValue(perm);
  const api = {
    mode: "server",
    pushKey: vi.fn(async () => b64u(KEY)),
    pushSubscription: vi.fn(async () => {}),
  } as unknown as VaultApi & { pushKey: ReturnType<typeof vi.fn>; pushSubscription: ReturnType<typeof vi.fn> };
  return { api, pushManager, created };
}

afterEach(() => vi.restoreAllMocks());

describe("web push subscription", () => {
  it("asks permission, subscribes with the server key, sends the subscription", async () => {
    const { api, pushManager } = setup(null);
    expect(await enablePush(api)).toBe("subscribed");
    const opts = pushManager.subscribe.mock.calls[0]![0];
    expect(opts.userVisibleOnly).toBe(true);
    expect(Array.from(opts.applicationServerKey as Uint8Array)).toEqual(Array.from(KEY));
    expect(api.pushSubscription).toHaveBeenCalledWith(expect.objectContaining({ endpoint: "https://fcm.googleapis.com/fcm/send/x" }));
  });

  it("denied permission: no key request, no subscription", async () => {
    const { api, pushManager } = setup(null, "denied");
    expect(await enablePush(api)).toBe("denied");
    expect(api.pushKey).not.toHaveBeenCalled();
    expect(pushManager.subscribe).not.toHaveBeenCalled();
  });

  it("reuses a subscription for the same key, replaces one made with another key", async () => {
    const same = fakeSub(KEY);
    let s = setup(same);
    await enablePush(s.api);
    expect(s.pushManager.subscribe).not.toHaveBeenCalled();
    expect(same.unsubscribe).not.toHaveBeenCalled();
    vi.restoreAllMocks();

    const stale = fakeSub(OTHER);
    s = setup(stale);
    await enablePush(s.api);
    expect(stale.unsubscribe).toHaveBeenCalled();
    expect(s.pushManager.subscribe).toHaveBeenCalledOnce();
  });

  it("resync on open: only with permission already granted, never prompts, swallows errors", async () => {
    let s = setup(null, "default");
    expect(await resyncPush(s.api)).toBe(false);
    expect(Notification.requestPermission).not.toHaveBeenCalled();
    vi.restoreAllMocks();

    s = setup(null, "granted");
    s.api.pushSubscription.mockRejectedValueOnce(new Error("offline"));
    expect(await resyncPush(s.api)).toBe(false);
    expect(await resyncPush(s.api)).toBe(true);
    expect(Notification.requestPermission).not.toHaveBeenCalled();
  });

  it("demo mode has no server key", async () => {
    const { api } = setup(null);
    api.pushKey.mockResolvedValueOnce(null);
    expect(await enablePush(api)).toBe("demo");
  });
});
