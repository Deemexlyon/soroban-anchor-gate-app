/**
 * Browser push notification helpers for escrow resolution events (Issue 151).
 *
 * All browser API access is defensive: unsupported APIs, insecure contexts,
 * denied permission, and service-worker failures degrade to no-ops and never
 * throw into app flows.
 */

export type NotificationPermissionState = "default" | "granted" | "denied" | "unsupported";
export type EscrowResolutionStatus = "confirmed" | "disbursed";

interface NotificationConstructorLike {
  new (title: string, options?: NotificationOptions): Notification;
  permission?: NotificationPermission;
  requestPermission?: () => Promise<NotificationPermission>;
}

interface ServiceWorkerContainerLike {
  register(scriptUrl: string, options?: RegistrationOptions): Promise<ServiceWorkerRegistration>;
}

type NotificationGlobal = typeof globalThis & {
  Notification?: NotificationConstructorLike;
  navigator?: { serviceWorker?: ServiceWorkerContainerLike };
  isSecureContext?: boolean;
};

function globalScope(): NotificationGlobal {
  return globalThis as NotificationGlobal;
}

/** True when the Notification API exists and the context is secure enough to use it. */
export function isNotificationSupported(): boolean {
  try {
    const g = globalScope();
    if (g.isSecureContext === false) return false;
    return typeof g.Notification === "function";
  } catch {
    return false;
  }
}

/** Reads the current permission without ever prompting the user. */
export function getNotificationPermission(): NotificationPermissionState {
  try {
    if (!isNotificationSupported()) return "unsupported";
    const permission = globalScope().Notification?.permission;
    if (permission === "granted" || permission === "denied") return permission;
    return "default";
  } catch {
    return "unsupported";
  }
}

function normalizePermission(value: unknown): NotificationPermissionState {
  if (value === "granted" || value === "denied") return value;
  return "default";
}

/**
 * Requests notification permission. Call only from an explicit user action
 * (for example an "Enable notifications" button). Never re-prompts once the
 * permission is granted or denied.
 */
export async function requestNotificationPermission(): Promise<NotificationPermissionState> {
  try {
    if (!isNotificationSupported()) return "unsupported";
    const current = getNotificationPermission();
    if (current !== "default") return current;
    const NotificationCtor = globalScope().Notification;
    if (!NotificationCtor || typeof NotificationCtor.requestPermission !== "function") {
      return "unsupported";
    }
    const result = await NotificationCtor.requestPermission();
    return normalizePermission(result);
  } catch {
    return getNotificationPermission();
  }
}

/**
 * Registers the notification service worker. Returns the registration, or null
 * when service workers are unavailable or registration fails.
 */
export async function registerNotificationServiceWorker(
  scriptUrl = "/sw.js"
): Promise<ServiceWorkerRegistration | null> {
  try {
    const g = globalScope();
    if (g.isSecureContext === false) return null;
    const container = g.navigator?.serviceWorker;
    if (!container || typeof container.register !== "function") return null;
    const registration = await container.register(scriptUrl, { scope: "/" });
    return registration ?? null;
  } catch {
    return null;
  }
}

/**
 * Explicit opt-in flow for escrow resolution notifications. Requests permission
 * and, if granted, registers the service worker. Returns true when notifications
 * can be shown.
 */
export async function enableEscrowNotifications(): Promise<boolean> {
  const permission = await requestNotificationPermission();
  if (permission !== "granted") return false;
  await registerNotificationServiceWorker();
  return true;
}

/** Normalizes relay/contract status strings to a notifiable resolution status. */
export function normalizeResolutionStatus(status: unknown): EscrowResolutionStatus | null {
  if (typeof status !== "string") return null;
  const normalized = status.trim().toLowerCase();
  if (normalized === "confirmed" || normalized === "disbursed") return normalized;
  return null;
}

/** Concise, privacy-safe notification content: only escrow id and status. */
export function buildEscrowNotification(
  escrowId: string,
  status: EscrowResolutionStatus
): { title: string; options: NotificationOptions } {
  const label = status === "confirmed" ? "confirmed" : "disbursed";
  return {
    title: `Escrow #${escrowId} ${label}`,
    options: {
      body:
        status === "confirmed"
          ? `Escrow #${escrowId} was confirmed by the anchor.`
          : `Escrow #${escrowId} was disbursed by the anchor.`,
      tag: `escrow-${escrowId}-${status}`,
      data: { escrowId, status, url: `/escrow/${encodeURIComponent(escrowId)}` },
    },
  };
}

/** Resolution keys already notified in this session (dedup guard). */
const notifiedResolutions = new Set<string>();

/** Clears the duplicate-suppression guard. Intended for tests. */
export function resetNotificationState(): void {
  notifiedResolutions.clear();
}

/**
 * Emits a browser notification when an escrow resolves to `confirmed` or
 * `disbursed`. Resolves to true only when a notification was shown. Never
 * throws and never emits duplicates for the same escrow resolution.
 */
export function notifyEscrowResolution(escrowId: string, status: unknown): boolean {
  try {
    if (typeof escrowId !== "string" || escrowId.length === 0) return false;
    const resolution = normalizeResolutionStatus(status);
    if (!resolution) return false;
    if (getNotificationPermission() !== "granted") return false;

    const key = `${escrowId}:${resolution}`;
    if (notifiedResolutions.has(key)) return false;
    notifiedResolutions.add(key);

    const NotificationCtor = globalScope().Notification;
    if (!NotificationCtor) return false;
    const { title, options } = buildEscrowNotification(escrowId, resolution);
    new NotificationCtor(title, options);
    return true;
  } catch {
    return false;
  }
}
