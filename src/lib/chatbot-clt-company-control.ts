import type { AuthorityDatabase, AuthorityTx } from "./conversation-authority-storage";
import { authorityStorage } from "./conversation-authority-storage";
import { ChatbotError } from "./chatbot-definition";

// Shared company row lock fences every new authorization against the emergency stop.
// Disable takes an exclusive row lock; it never locks conversation rows.
export async function lockCltCompanyGate(tx: AuthorityTx, provider: AuthorityDatabase["provider"], companyId: string) {
  if (provider === "postgresql") {
    await tx.$queryRaw`SELECT id FROM "Company" WHERE id = ${companyId} FOR SHARE`;
  }
  return (await tx.company.findUnique({ where: { id: companyId }, select: { cltChatbotEnabled: true } }))?.cltChatbotEnabled === true;
}
export async function setCltCompanyEnabled(database: AuthorityDatabase, input: { companyId: string; actorUserId: string; enabled: boolean }) {
  const { companyId, actorUserId, enabled } = input;
  if (typeof enabled !== "boolean") throw new ChatbotError("INVALID_CONFIG");
  return authorityStorage(database).transaction(async tx => {
    const actor = await tx.user.findFirst({ where: { id: actorUserId, companyId, role: "ADMIN" }, select: { id: true } });
    if (!actor) throw new ChatbotError("FORBIDDEN");
    if (database.provider === "postgresql") await tx.$queryRaw`SELECT id FROM "Company" WHERE id = ${companyId} FOR UPDATE`;
    const company = await tx.company.update({ where: { id: companyId }, data: { cltChatbotEnabled: enabled, ...(enabled ? {} : { genericChatbotCommercialEnabled: false }) }, select: { cltChatbotEnabled: true } });
    // Re-enabling never reactivates old campaigns; each needs explicit activation.
    if (!enabled) await tx.cltChatbotCampaignBinding.updateMany({ where: { companyId, enabled: true }, data: { enabled: false } });
    if (!enabled) {
      const sessions = await tx.chatbotSession.findMany({ where: { companyId, runtimeAdapter: { in: ["GENERIC_ISOLATED_V1", "GENERIC_COMMERCIAL_V1"] }, status: "ACTIVE" }, select: { id: true } });
      await tx.chatbotSession.updateMany({ where: { companyId, id: { in: sessions.map(row => row.id) }, status: "ACTIVE" },
        data: { status: "CLOSED", activeConversationId: null, endedAt: await authorityStorage(database).now(tx),
          closureReason: "CANCELED", revision: { increment: 1 } } });
      await tx.chatbotEvent.updateMany({ where: { companyId, sessionId: { in: sessions.map(row => row.id) },
        status: { in: ["PENDING", "PROCESSING", "ERROR"] } }, data: { status: "DEAD", errorCode: "CHATBOT_DISABLED", leaseToken: null, leaseUntil: null } });
      await tx.outboundOperation.updateMany({ where: { companyId, origin: { in: ["CHATBOT_GENERIC", "CHATBOT_GENERIC_COMMERCIAL"] }, status: { in: ["PREPARED", "RESERVED"] } },
        data: { status: "CANCELED", activeSlot: null, reservationToken: null, leaseUntil: null } });
    }
    return { enabled: company.cltChatbotEnabled };
  });
}
