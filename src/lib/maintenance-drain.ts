import type { PrismaClient } from "@prisma/client";

export async function readMaintenanceDrain(db: PrismaClient, companyId: string) {
  const groups = await Promise.all([
    db.outboundOperation.groupBy({ by: ["status"], where: { companyId, status: { in: ["PREPARED", "RESERVED", "DISPATCHING", "UNKNOWN"] } }, _count: true }),
    db.manualTextSendIntent.groupBy({ by: ["status"], where: { companyId, status: { in: ["PREPARED", "DISPATCHING", "ACCEPTED", "UNKNOWN"] } }, _count: true }),
    db.manualMediaSendIntent.groupBy({ by: ["status"], where: { companyId, status: { in: ["PREPARED", "UPLOADING", "DISPATCHING", "ACCEPTED", "UNKNOWN"] } }, _count: true }),
    db.chatbotOutbox.count({ where: { companyId, leaseToken: { not: null } } }),
    db.openCreditLeadMaterialization.count({ where: { companyId, leaseToken: { not: null } } }),
    db.openCreditCltPrequalification.count({ where: { companyId, leaseToken: { not: null } } }),
    db.chatbotEvent.count({ where: { companyId, kind: "GENERIC_COMMERCIAL_HANDOFF_V1", status: "PENDING" } }),
    db.campaignRecipient.count({ where: { campaign: { companyId, status: "SENDING" }, status: "PENDING" } }),
  ]);
  const [outbound, manualText, manualMedia, chatbotLeases, materializationLeases, prequalificationLeases, pendingHandoff, pendingCampaignRecipients] = groups;
  return { enabled: true, outbound, manualText, manualMedia, chatbotLeases, materializationLeases, prequalificationLeases, pendingHandoff, pendingCampaignRecipients };
}
