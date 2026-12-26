const reads = new Set([
  "/api/auth/session",
  "/api/health",
  "/api/system/readiness",
  "/api/conversations",
  "/api/contacts",
  "/api/campaigns",
  "/api/dashboard",
  "/api/kanban",
  "/api/tasks",
  "/api/settings/tags",
  "/api/settings/users",
]);

const conversationRead = /^\/api\/conversations\/[^/]+(?:\/messages\/history)?$/;

export function maintenanceAllowsRequest(method: string, pathname: string) {
  if (pathname === "/api/webhooks/whatsapp" && method === "POST") return true;
  if (method !== "GET" && method !== "HEAD") return false;
  return pathname === "/api/webhooks/whatsapp" || reads.has(pathname) || conversationRead.test(pathname);
}
