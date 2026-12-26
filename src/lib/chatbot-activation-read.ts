import { authorityStorage, type AuthorityDatabase } from "./conversation-authority-storage";
import { activationRequire } from "./chatbot-activation-contract";
import { isChatbotPilotReleased, observeActivationAuthorization } from "./chatbot-activation-policy";

export async function readChatbotActivation(database: AuthorityDatabase,
  actor: { companyId: string; actorUserId: string },
  cursors: { flow?: string; binding?: string; event?: string; campaignId?: string } = {}) {
  const { companyId, actorUserId } = { ...actor };
  activationRequire([companyId, actorUserId, ...Object.values(cursors)].every(value =>
    typeof value === "string" && /^[a-z0-9_-]{1,120}$/i.test(value)), "INVALID_SCOPE", 400);
  return authorityStorage(database).transaction(async tx => {
    activationRequire(await tx.user.findFirst({ where: { id: actorUserId, companyId, role: "ADMIN" } }), "FORBIDDEN", 403);
    const company = await tx.company.findUniqueOrThrow({ where: { id: companyId } });
    const pilotReleased = await isChatbotPilotReleased(tx, database.provider);
    const flows = await tx.chatbotFlow.findMany({ where: { companyId, isActive: false,
      id: { startsWith: "visual-", ...(cursors.flow ? { gt: cursors.flow } : {}) } },
      select: { id: true, name: true, publishedVersion: { select: { number: true } },
        activationControls: true }, orderBy: { id: "asc" }, take: 21 });
    const bindings = await tx.chatbotTriggerBinding.findMany({ where: { companyId,
      ...(cursors.campaignId ? { campaignId: cursors.campaignId } : {}),
      ...(cursors.binding ? { id: { gt: cursors.binding } } : {}) },
      include: { campaign: { select: { name: true } }, version: { select: { number: true } },
        activationControls: true }, orderBy: { id: "asc" }, take: 21 });
    const events = await tx.chatbotActivationEvent.findMany({ where: { companyId,
      ...(cursors.event ? { id: { lt: cursors.event } } : {}) },
      select: { id: true, scope: true, kind: true, desiredEnabled: true, previousRevision: true,
        nextRevision: true, createdAt: true, actor: { select: { name: true } }, reason: true },
      orderBy: { id: "desc" }, take: 21 });
    const items = [];
    for (const binding of bindings.slice(0, 20)) {
      const control = binding.activationControls[0];
      const evidence = await tx.chatbotTriggerBindingEvent.findUnique({ where: {
        companyId_bindingId_nextRevision: { companyId, bindingId: binding.id, nextRevision: binding.revision } } });
      const decision = binding.state !== "CONFIGURED" ? { allowed: false, reason: "ARCHIVED" } :
        evidence ? await observeActivationAuthorization(tx, database.provider, { companyId,
          flowId: binding.flowId, bindingId: binding.id, bindingEventId: evidence.id }) :
          { allowed: false, reason: "AUTHORIZATION_EVIDENCE_MISSING" };
      items.push({ id: binding.id, flowId: binding.flowId, name: binding.campaign.name,
        version: binding.version.number, configured: control?.enabled ?? false, revision: control?.revision ?? 0,
        effective: decision.allowed, reason: decision.reason });
    }
    return {
      company: { general: company.cltChatbotEnabled, commercial: company.genericChatbotCommercialEnabled,
        revision: company.chatbotControlRevision, epoch: company.genericChatbotCommercialEpoch.toString() },
      pilotReleased,
      flows: flows.slice(0, 20).map(flow => {
        const control = flow.activationControls[0];
        const configured = control?.enabled ?? false;
        return { id: flow.id, name: flow.name, publishedVersion: flow.publishedVersion?.number ?? null,
          configured, revision: control?.revision ?? 0, effective: false,
          reason: !company.cltChatbotEnabled ? "GENERAL_DISABLED" : !company.genericChatbotCommercialEnabled ? "COMMERCIAL_DISABLED" :
            !configured ? "FLOW_DISABLED" : control?.companyEpoch !== company.genericChatbotCommercialEpoch ? "FLOW_AUTHORIZATION_REVOKED" :
              !pilotReleased ? "PILOT_NOT_RELEASED" : "BINDING_AUTHORIZATION_REQUIRED" };
      }),
      bindings: items, events: events.slice(0, 20),
      next: { flow: flows.length > 20 ? flows[19].id : null, binding: bindings.length > 20 ? bindings[19].id : null,
        event: events.length > 20 ? events[19].id : null }
    };
  });
}
export type ChatbotActivationView = Awaited<ReturnType<typeof readChatbotActivation>>;
