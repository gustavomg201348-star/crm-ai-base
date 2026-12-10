import type { AuthorityDatabase, AuthorityTx } from "./conversation-authority-storage";
import { setGeneralChatbotActivation } from "./chatbot-activation.service";
import { activationDatabase } from "./chatbot-activation-database";

// Shared company row lock fences every new authorization against the emergency stop.
// Disable takes an exclusive row lock; it never locks conversation rows.
export async function lockCltCompanyGate(tx: AuthorityTx, provider: AuthorityDatabase["provider"], companyId: string) {
  if (provider === "postgresql") {
    await tx.$queryRaw`SELECT id FROM "Company" WHERE id = ${companyId} FOR SHARE`;
  }
  return (await tx.company.findUnique({ where: { id: companyId }, select: { cltChatbotEnabled: true } }))?.cltChatbotEnabled === true;
}
export async function setCltCompanyEnabled(database: AuthorityDatabase, input: { companyId: string; actorUserId: string; enabled: boolean }) {
  return setGeneralChatbotActivation(await activationDatabase(database), input);
}
