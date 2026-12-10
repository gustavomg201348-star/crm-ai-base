import { authorityStorage, type AuthorityDatabase } from "./conversation-authority-storage";
import { createCommercialChatbotSessionStore, closeDisabledIsolatedSession, commercialAdapter, commercialHandoffKind } from "./chatbot-generic-session-store";
import { sessionActivationAllowed } from "./chatbot-activation-policy";
import { createCltSessionRuntime } from "./chatbot-clt-session-runtime";
import { activationRequire } from "./chatbot-activation-contract";

// Epochs are the durable work marker: interrupted cleanup is picked up by the existing drain.
// No external calls, no Company exclusive lock, and no replacement of a later human generation.
export async function revokeInvalidChatbotSessions(database: AuthorityDatabase,
  target?: { companyId: string; actorUserId: string; scope: string; targetId?: string }): Promise<boolean> {
  if (target) {
    target = { ...target };
    activationRequire([target.companyId,target.actorUserId].every(id=>typeof id==="string" && /^[a-z0-9_-]{1,120}$/i.test(id)) &&
      ["GENERAL","COMMERCIAL","FLOW","BINDING"].includes(target.scope), "INVALID_SCOPE", 400);
    if (["FLOW","BINDING"].includes(target.scope)) activationRequire(
      typeof target.targetId==="string" && /^[a-z0-9_-]{1,120}$/i.test(target.targetId), "INVALID_TARGET", 400);
  }
  const { db, provider } = database;
  const storage = authorityStorage(database);
  let remaining = false;
  if (!target) {
    const disabled = provider==="postgresql" ? await db.$queryRaw<Array<{id:string}>>`
      SELECT p.id FROM "Company" p WHERE NOT p."cltChatbotEnabled" AND (
        EXISTS(SELECT 1 FROM "CltChatbotCampaignBinding" b WHERE b."companyId"=p.id AND b.enabled)
        OR EXISTS(SELECT 1 FROM "ChatbotSession" s WHERE s."companyId"=p.id AND s.status='ACTIVE'
          AND (s."runtimeAdapter"='GENERIC_ISOLATED_V1' OR s."runtimeActorId" IS NOT NULL)))
      ORDER BY p.id LIMIT 20` : [];
    for (const company of disabled) {
      const stop = await db.chatbotActivationEvent.findFirst({where:{companyId:company.id,scope:"GENERAL",desiredEnabled:false},
        orderBy:[{createdAt:"desc"},{id:"desc"}],select:{actorUserId:true}});
      if (stop) {
        try { remaining = await revokeInvalidChatbotSessions(database, { companyId: company.id, actorUserId:stop.actorUserId, scope: "GENERAL" }) || remaining; }
        catch { remaining = true; }
      } else remaining = true;
    }
  }
  if (target?.scope === "GENERAL") {
    // Revoke legacy bindings even when a later session needs a fresh privileged actor.
    await storage.transaction(async tx => {
      if (provider === "postgresql") await tx.$queryRaw`SELECT id FROM "Company" WHERE id=${target.companyId} FOR SHARE`;
      const company = await tx.company.findUnique({ where: { id: target.companyId } });
      if (!company?.cltChatbotEnabled) await tx.cltChatbotCampaignBinding.updateMany({
        where: { companyId: target.companyId, enabled: true }, data: { enabled: false } });
    });
    const isolated = await db.chatbotSession.findMany({ where: { companyId: target.companyId,
      status: "ACTIVE", runtimeAdapter: "GENERIC_ISOLATED_V1",
      channel: { company: { cltChatbotEnabled: false } } }, take: 21 });
    for (const session of isolated.slice(0, 20)) {
      try { await closeDisabledIsolatedSession(database, session, target.actorUserId); }
      catch { remaining = true; }
    }
    remaining = isolated.length > 20 || remaining;
  }
  if (provider !== "postgresql") return remaining;
  if (target?.scope === "GENERAL") {
    const legacy = await db.chatbotSession.findMany({ where: { companyId: target.companyId,
      status: "ACTIVE", runtimeAdapter: null, runtimeActorId: { not: null },
      channel: { company: { cltChatbotEnabled: false } } }, take: 21 });
    const runtime = createCltSessionRuntime(database);
    for (const session of legacy.slice(0,20)) {
      try { await runtime.closeUnavailable({
        companyId: session.companyId, channelId: session.channelId, conversationId: session.conversationId }, session.id); }
      catch { remaining = true; }
    }
    remaining = legacy.length > 20 || remaining;
  }
  const invalid = await db.$queryRaw<Array<{ id: string }>>`
    SELECT s.id FROM "ChatbotSession" s
    LEFT JOIN "ChatbotTriggerBindingEvent" e ON e.id=s."commercialBindingEventId" AND e."companyId"=s."companyId"
    WHERE s."runtimeAdapter"='GENERIC_COMMERCIAL_V1' AND s.status='ACTIVE'
      AND (${target?.companyId ?? null}::text IS NULL OR s."companyId"=${target?.companyId ?? null})
      AND (${target?.scope === "FLOW" ? target.targetId : null}::text IS NULL OR s."flowId"=${target?.scope === "FLOW" ? target.targetId : null})
      AND (${target?.scope === "BINDING" ? target.targetId : null}::text IS NULL OR e."bindingId"=${target?.scope === "BINDING" ? target.targetId : null})
      AND NOT qevora_chatbot_activation_allowed(to_jsonb(s))
    ORDER BY s."updatedAt",s.id LIMIT 21`;
  const store = createCommercialChatbotSessionStore(database);
  for (const { id } of invalid.slice(0, 20)) {
    const s = await db.chatbotSession.findUniqueOrThrow({ where: { id } });
    await store.recover({ companyId: s.companyId, channelId: s.channelId, conversationId: s.conversationId,
      contactId: s.contactId, flowId: s.flowId, flowVersionId: s.flowVersionId, sessionId: s.id });
  }
  const handoffs = await db.chatbotEvent.findMany({ where: { ...(target ? { companyId: target.companyId } : {}),
    kind: commercialHandoffKind, status: "PENDING", session: { runtimeAdapter: commercialAdapter,
      ...(target?.scope==="FLOW"?{flowId:target.targetId}:{}),
      ...(target?.scope==="BINDING"?{commercialBindingEvent:{bindingId:target.targetId}}:{}) } },
    include: { session: true }, orderBy: { createdAt: "asc" }, take: 21 });
  for (const event of handoffs.slice(0,20)) await storage.transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "Company" WHERE id=${event.companyId} FOR SHARE`;
    if (!await sessionActivationAllowed(tx, provider, event.session)) await tx.chatbotEvent.updateMany({
      where: { id: event.id, companyId: event.companyId, status: "PENDING" },
      data: { status: "DEAD", errorCode: "ACTIVATION_REVOKED", leaseToken: null, leaseUntil: null } });
  });
  return remaining || invalid.length > 20 || handoffs.length > 20;
}
