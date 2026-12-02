import type { SessionUser } from "@/lib/auth";
import type { mapNotification } from "@/lib/notifications";

type NotificationPayload = ReturnType<typeof mapNotification>;

type Client = {
  id: string;
  companyId: string;
  userId: string;
  send: (event: string, payload: unknown) => void | Promise<void>;
  onError?: () => void | Promise<void>;
};

const globalForNotifications = globalThis as typeof globalThis & {
  crmNotificationClients?: Map<string, Client>;
};

const clients =
  globalForNotifications.crmNotificationClients ?? new Map<string, Client>();

globalForNotifications.crmNotificationClients = clients;

function clientCanReceive(
  client: Client,
  companyId: string,
  targetUserId?: string | null
) {
  return (
    client.companyId === companyId &&
    (!targetUserId || targetUserId === client.userId)
  );
}

export function registerNotificationClient({
  session,
  send,
  onError
}: {
  session: SessionUser;
  send: Client["send"];
  onError?: Client["onError"];
}) {
  const id = crypto.randomUUID();
  clients.set(id, {
    id,
    companyId: session.companyId,
    userId: session.id,
    send,
    onError
  });

  return () => {
    clients.delete(id);
  };
}

function removeFailedClient(client: Client) {
  if (!clients.delete(client.id)) return;
  try { void Promise.resolve(client.onError?.()).catch(() => {}); } catch { /* cleanup cannot interrupt publication */ }
}

export function publishInboundNotification({
  companyId,
  userId,
  notification
}: {
  companyId: string;
  userId?: string | null;
  notification: NotificationPayload;
}) {
  Array.from(clients.values()).forEach((client) => {
    if (clients.has(client.id) && clientCanReceive(client, companyId, userId)) {
      try {
        const pending = client.send("new_inbound_message", notification);
        if (pending) void Promise.resolve(pending).catch(() => removeFailedClient(client));
      } catch { removeFailedClient(client); }
    }
  });
}
