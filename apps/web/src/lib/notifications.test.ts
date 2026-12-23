import assert from "node:assert";
import { describe, test, beforeEach, afterEach } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import {
  buildEscrowNotification,
  enableEscrowNotifications,
  getNotificationPermission,
  isNotificationSupported,
  normalizeResolutionStatus,
  notifyEscrowResolution,
  registerNotificationServiceWorker,
  requestNotificationPermission,
  resetNotificationState,
} from "./notifications";
import {
  applyEscrowUpdateToCache,
  escrowQueryKey,
  type EscrowCacheEntry,
} from "../hooks/useEscrowSocket";

type GlobalRecord = Record<string, unknown>;
const g = globalThis as unknown as GlobalRecord;

let savedDescriptors: Map<string, PropertyDescriptor | undefined>;
let notificationCalls: Array<{ title: string; options?: NotificationOptions }>;
let requestPermissionCalls: number;
let swRegisterCalls: Array<{ url: string; options?: unknown }>;

class MockNotification {
  static permission: NotificationPermission = "default";
  static requestPermissionImpl: () => Promise<NotificationPermission> = async () =>
    MockNotification.permission;
  static requestPermission = (): Promise<NotificationPermission> => {
    requestPermissionCalls += 1;
    return MockNotification.requestPermissionImpl();
  };
  constructor(title: string, options?: NotificationOptions) {
    notificationCalls.push({ title, options });
  }
}

function setGlobal(name: string, value: unknown): void {
  Object.defineProperty(g, name, { value, configurable: true, writable: true });
}

function removeGlobal(name: string): void {
  delete g[name];
}

describe("browser push notifications for escrow resolution", () => {
  beforeEach(() => {
    savedDescriptors = new Map();
    for (const name of ["Notification", "navigator", "isSecureContext"]) {
      savedDescriptors.set(name, Object.getOwnPropertyDescriptor(g, name));
    }
    notificationCalls = [];
    requestPermissionCalls = 0;
    swRegisterCalls = [];
    MockNotification.permission = "default";
    MockNotification.requestPermissionImpl = async () => MockNotification.permission;
    resetNotificationState();
  });

  afterEach(() => {
    for (const [name, descriptor] of savedDescriptors) {
      if (descriptor) Object.defineProperty(g, name, descriptor);
      else removeGlobal(name);
    }
    resetNotificationState();
  });

  test("unsupported Notification API is handled without throwing", async () => {
    removeGlobal("Notification");
    setGlobal("isSecureContext", true);

    assert.strictEqual(isNotificationSupported(), false);
    assert.strictEqual(getNotificationPermission(), "unsupported");
    assert.strictEqual(await requestNotificationPermission(), "unsupported");
    assert.strictEqual(notifyEscrowResolution("42", "confirmed"), false);
    assert.strictEqual(notificationCalls.length, 0);
  });

  test("insecure context is treated as unsupported", async () => {
    setGlobal("Notification", MockNotification);
    setGlobal("isSecureContext", false);

    assert.strictEqual(isNotificationSupported(), false);
    assert.strictEqual(await requestNotificationPermission(), "unsupported");
    assert.strictEqual(requestPermissionCalls, 0);
    assert.strictEqual(notifyEscrowResolution("42", "confirmed"), false);
  });

  test("permission is requested only through an explicit user action", async () => {
    setGlobal("Notification", MockNotification);
    setGlobal("isSecureContext", true);

    // Visiting/importing the module does not prompt.
    assert.strictEqual(requestPermissionCalls, 0);
    assert.strictEqual(getNotificationPermission(), "default");
    assert.strictEqual(requestPermissionCalls, 0);

    MockNotification.requestPermissionImpl = async () => {
      MockNotification.permission = "granted";
      return "granted";
    };
    const result = await requestNotificationPermission();
    assert.strictEqual(result, "granted");
    assert.strictEqual(requestPermissionCalls, 1);

    // Already granted: never prompt again.
    assert.strictEqual(await requestNotificationPermission(), "granted");
    assert.strictEqual(requestPermissionCalls, 1);

    // Denied: respected, never re-prompted.
    MockNotification.permission = "denied";
    assert.strictEqual(await requestNotificationPermission(), "denied");
    assert.strictEqual(requestPermissionCalls, 1);
  });

  test("granted permission permits the notification flow", () => {
    setGlobal("Notification", MockNotification);
    setGlobal("isSecureContext", true);
    MockNotification.permission = "granted";

    assert.strictEqual(getNotificationPermission(), "granted");
    assert.strictEqual(notifyEscrowResolution("42", "confirmed"), true);
    assert.strictEqual(notificationCalls.length, 1);
    assert.match(notificationCalls[0].title, /Escrow #42 confirmed/);
    assert.match(String(notificationCalls[0].options?.body), /confirmed/);
    // Content is concise and carries no secrets or payment details.
    const serialized = JSON.stringify(notificationCalls[0]);
    assert.ok(!serialized.includes("secret"));
    assert.ok(!serialized.includes("private"));
  });

  test("denied permission is respected and no notification is emitted", () => {
    setGlobal("Notification", MockNotification);
    setGlobal("isSecureContext", true);
    MockNotification.permission = "denied";

    assert.strictEqual(notifyEscrowResolution("42", "confirmed"), false);
    assert.strictEqual(notifyEscrowResolution("42", "disbursed"), false);
    assert.strictEqual(notificationCalls.length, 0);
  });

  test("service-worker registration succeeds and is invoked safely", async () => {
    const registration = { scope: "/" };
    let capturedUrl = "";
    setGlobal("isSecureContext", true);
    setGlobal("navigator", {
      serviceWorker: {
        register: async (url: string) => {
          capturedUrl = url;
          swRegisterCalls.push({ url });
          return registration;
        },
      },
    });

    const result = await registerNotificationServiceWorker();
    assert.strictEqual(result, registration);
    assert.strictEqual(capturedUrl, "/sw.js");
    assert.strictEqual(swRegisterCalls.length, 1);
  });

  test("missing service-worker support and registration rejection are handled gracefully", async () => {
    setGlobal("isSecureContext", true);
    setGlobal("navigator", {});
    assert.strictEqual(await registerNotificationServiceWorker(), null);

    setGlobal("navigator", {
      serviceWorker: {
        register: async () => {
          throw new Error("registration failed");
        },
      },
    });
    assert.strictEqual(await registerNotificationServiceWorker(), null);
  });

  test("enabling notifications registers the worker only when granted", async () => {
    setGlobal("Notification", MockNotification);
    setGlobal("isSecureContext", true);
    setGlobal("navigator", {
      serviceWorker: {
        register: async (url: string) => {
          swRegisterCalls.push({ url });
          return { scope: "/" };
        },
      },
    });

    MockNotification.permission = "denied";
    assert.strictEqual(await enableEscrowNotifications(), false);
    assert.strictEqual(swRegisterCalls.length, 0);

    MockNotification.permission = "default";
    MockNotification.requestPermissionImpl = async () => {
      MockNotification.permission = "granted";
      return "granted";
    };
    assert.strictEqual(await enableEscrowNotifications(), true);
    assert.strictEqual(swRegisterCalls.length, 1);
  });

  test("escrow transition to confirmed triggers the expected notification", () => {
    setGlobal("Notification", MockNotification);
    setGlobal("isSecureContext", true);
    MockNotification.permission = "granted";

    // Relay status casing is normalized.
    assert.strictEqual(notifyEscrowResolution("42", "Confirmed"), true);
    assert.strictEqual(notificationCalls.length, 1);
    assert.strictEqual(notificationCalls[0].title, "Escrow #42 confirmed");
  });

  test("escrow transition to disbursed triggers the expected notification", () => {
    setGlobal("Notification", MockNotification);
    setGlobal("isSecureContext", true);
    MockNotification.permission = "granted";

    assert.strictEqual(notifyEscrowResolution("42", "disbursed"), true);
    assert.strictEqual(notificationCalls.length, 1);
    assert.strictEqual(notificationCalls[0].title, "Escrow #42 disbursed");
    assert.deepStrictEqual(notificationCalls[0].options?.data, {
      escrowId: "42",
      status: "disbursed",
      url: "/escrow/42",
    });
  });

  test("non-resolution statuses do not notify", () => {
    setGlobal("Notification", MockNotification);
    setGlobal("isSecureContext", true);
    MockNotification.permission = "granted";

    assert.strictEqual(normalizeResolutionStatus("Funded"), null);
    assert.strictEqual(normalizeResolutionStatus("Disputed"), null);
    assert.strictEqual(notifyEscrowResolution("42", "Funded"), false);
    assert.strictEqual(notifyEscrowResolution("42", "Refunded"), false);
    assert.strictEqual(notificationCalls.length, 0);
  });

  test("repeated updates for the same resolution do not duplicate notifications", () => {
    setGlobal("Notification", MockNotification);
    setGlobal("isSecureContext", true);
    MockNotification.permission = "granted";

    assert.strictEqual(notifyEscrowResolution("42", "confirmed"), true);
    assert.strictEqual(notifyEscrowResolution("42", "confirmed"), false);
    assert.strictEqual(notifyEscrowResolution("42", "CONFIRMED"), false);
    assert.strictEqual(notificationCalls.length, 1);

    // A different resolution for the same escrow still notifies once.
    assert.strictEqual(notifyEscrowResolution("42", "disbursed"), true);
    assert.strictEqual(notifyEscrowResolution("42", "disbursed"), false);
    assert.strictEqual(notificationCalls.length, 2);
  });

  test("notification failures do not interrupt the underlying escrow state update", () => {
    class ThrowingNotification {
      static permission: NotificationPermission = "granted";
      constructor() {
        throw new Error("notification failure");
      }
    }
    setGlobal("Notification", ThrowingNotification);
    setGlobal("isSecureContext", true);

    const queryClient = new QueryClient();
    const update = {
      escrow_id: "42",
      status: "disbursed",
      payout_amount: "1000",
      timestamp: "2026-12-23T10:00:00Z",
    };

    assert.doesNotThrow(() => {
      applyEscrowUpdateToCache(queryClient, update);
      const notified = notifyEscrowResolution(update.escrow_id, update.status);
      assert.strictEqual(notified, false);
    });

    const cached = queryClient.getQueryData<EscrowCacheEntry>(escrowQueryKey("42"));
    assert.strictEqual(cached?.status, "disbursed");
    assert.strictEqual(cached?.payoutAmount, "1000");
  });

  test("buildEscrowNotification keeps content concise", () => {
    const built = buildEscrowNotification("7", "confirmed");
    assert.strictEqual(built.title, "Escrow #7 confirmed");
    assert.strictEqual(built.options.tag, "escrow-7-confirmed");
    assert.ok(String(built.options.body).length < 80);
  });
});
