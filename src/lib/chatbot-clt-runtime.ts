import { isMaintenanceMode } from "../../scripts/maintenance-mode.mjs";
import { prisma } from "./db";
import { createCltSessionRuntime } from "./chatbot-clt-session-runtime";
import { maybeAutoAssignConversation } from "./lead-assignment";
import type { Message } from "@prisma/client";
import type { AuthorityTx } from "./conversation-authority-storage";
import { createCommercialChatbotRuntime } from "./chatbot-generic-commercial-runtime";
import { safeLogWarn } from "./safe-logger";

export const cltAuthorityDatabase = {
  db: prisma,
  provider: /^postgres(?:ql)?:/.test(process.env.DATABASE_URL ?? "") ? "postgresql" as const : "sqlite" as const,
};
export const cltChatbotRuntime = createCltSessionRuntime(cltAuthorityDatabase, undefined, maybeAutoAssignConversation);

export const commercialChatbotRuntime = createCommercialChatbotRuntime(cltAuthorityDatabase, undefined, maybeAutoAssignConversation);

export async function ingestVerifiedChatbots(tx: AuthorityTx, message: Message) {
  if (isMaintenanceMode()) return false;
  return await cltChatbotRuntime.ingestVerified(tx, message) || await commercialChatbotRuntime.ingestVerified(tx, message);
}

let timer: ReturnType<typeof setInterval> | undefined;
let running = false;

export function startCltChatbotWorker() {
  if (timer || isMaintenanceMode()) return;
  const report = () => safeLogWarn("clt-chatbot", "Falha no processamento da fila CLT.");
  const tick = async () => {
    if (running || isMaintenanceMode()) return;
    running = true;
    try {
      await cltChatbotRuntime.drain(report).catch(report);
      await commercialChatbotRuntime.drain(report);
    }
    catch { report(); }
    finally { running = false; }
  };
  timer = setInterval(() => void tick(), 1000);
  timer.unref();
}
