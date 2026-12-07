import type { PrismaClient } from "@prisma/client";
import { TriggerBindingError, triggerReference } from "./chatbot-trigger-contract";

// Shared precondition for administrative delete paths. The FK remains authoritative under races.
export async function requireUnreferencedTriggerCampaign(db: PrismaClient, companyId: string, campaignId: string) {
  triggerReference(companyId); triggerReference(campaignId);
  if (await db.chatbotTriggerBinding.findFirst({ where: { companyId, campaignId }, select: { id: true } }) ||
      await db.chatbotTriggerBindingEvent.findFirst({ where: { companyId, campaignId }, select: { id: true } })) {
    throw new TriggerBindingError("CAMPAIGN_HAS_PROTECTED_CHATBOT_HISTORY", 409);
  }
}
