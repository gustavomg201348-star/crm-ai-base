import { Prisma } from "@prisma/client";
import { authorityStorage, type AuthorityDatabase } from "./conversation-authority-storage";
import { AuthorityError, authorityScope, requireAuthority, type AuthorityScope } from "./conversation-authority-contract";
import { cltBlocksAiSend } from "./chatbot-clt-outbound-policy";
import { normalizeContactPhone } from "./contacts";

type Policy = (input: { companyMode: string; conversationMode: string | null; aiPaused: boolean; agentId: string | null }) => boolean;
type Channel = { id: string; phoneNumberId: string | null; wabaId: string | null };

/** Capture before preparation, so an authority handoff and return cannot revive an old reply. */
export async function prepareAutomaticAiDispatch(database: AuthorityDatabase, scope: AuthorityScope) {
  scope = authorityScope(scope);
  const expected = await database.db.conversationAuthority.findFirst({ where: scope });
  let attempted = false;
  return {
    async dispatch<T>(input: {
      channel: Channel;
      policy: Policy;
      expectedDestination?: string;
      validate?: (tx: Prisma.TransactionClient) => Promise<boolean>;
      // Must initiate the transport synchronously, without an await before the request.
      send: (destination: string) => Promise<T>;
    }): Promise<{ value: T } | null> {
      if (attempted) return null;
      attempted = true;
      const storage = authorityStorage(database);
      try {
        // Deliberately NOT storage.transaction: that helper retries transactions.
        // A transport invocation must never be replayed after an ambiguous commit.
        const dispatched = await database.db.$transaction(async tx => {
          if (database.provider === "postgresql") {
            await tx.$queryRaw`SELECT set_config('lock_timeout', '1000ms', true), set_config('statement_timeout', '2000ms', true)`;
            // Same conversation row lock as human authority, including unbound legacy rows.
            await tx.$queryRaw`SELECT c.id FROM "Conversation" c JOIN "Contact" p ON p.id = c."contactId"
              WHERE c.id = ${scope.conversationId} AND p."companyId" = ${scope.companyId} FOR UPDATE OF c`;
          } else {
            // SQLite has no row locks. Reserve the writer before reading authorization.
            await tx.$executeRaw`UPDATE "Conversation" SET id = id WHERE id = ${scope.conversationId}
              AND "contactId" IN (SELECT id FROM "Contact" WHERE "companyId" = ${scope.companyId})`;
          }
          const c = await tx.conversation.findFirst({ where: { id: scope.conversationId, contact: { companyId: scope.companyId, archivedAt: null } } });
          requireAuthority(c && (c.channelId === null || c.channelId === scope.channelId) && ["OPEN", "PENDING", "BOT"].includes(c.status), "AUTO_DISPATCH_DENIED");
          // Same lock/order as human authority. The conversation lock also fences lazy adoption.
          const current = await tx.conversationAuthority.findFirst({ where: scope });
          const authority = current ? await storage.lock(tx, scope) : null;
          requireAuthority(expected ? authority?.id === expected.id && authority.generation === expected.generation
            : authority === null, "AUTO_DISPATCH_DENIED");
          requireAuthority(!authority || (authority.ownerUserId === null && ["AI", "HUMAN_QUEUE"].includes(authority.state)), "AUTO_DISPATCH_DENIED");
          if (database.provider === "postgresql") {
            // Coordinate with ordinary configuration/contact/channel UPDATEs too.
            await tx.$queryRaw`SELECT id FROM "Company" WHERE id = ${scope.companyId} FOR SHARE`;
            await tx.$queryRaw`SELECT id FROM "Contact" WHERE id = ${c.contactId} AND "companyId" = ${scope.companyId} FOR SHARE`;
            await tx.$queryRaw`SELECT id FROM "Channel" WHERE id = ${scope.channelId} AND "companyId" = ${scope.companyId} FOR SHARE`;
          }
          const company = await tx.company.findUnique({ where: { id: scope.companyId }, select: { aiMode: true } });
          const contact = await tx.contact.findFirst({ where: { id: c.contactId, companyId: scope.companyId, archivedAt: null }, select: { phone: true } });
          const channel = await tx.channel.findFirst({ where: { id: scope.channelId, companyId: scope.companyId,
            provider: "meta", type: "whatsapp", status: { in: ["ACTIVE", "CONNECTED"] } } });
          if (c.channelId === null) {
            const candidates = await tx.channel.findMany({ where: { companyId: scope.companyId, provider: "meta", type: "whatsapp",
              status: { in: ["ACTIVE", "CONNECTED"] } }, take: 2, select: { id: true } });
            requireAuthority(candidates.length === 1 && candidates[0].id === scope.channelId, "AUTO_DISPATCH_DENIED");
          }
          requireAuthority(company && contact && channel && channel.id === input.channel.id &&
            channel.phoneNumberId === input.channel.phoneNumberId && channel.wabaId === input.channel.wabaId &&
            input.policy({ companyMode: company.aiMode, conversationMode: c.aiMode, aiPaused: c.aiPaused, agentId: c.agentId }), "AUTO_DISPATCH_DENIED");
          requireAuthority(!await cltBlocksAiSend(tx, scope), "AUTO_DISPATCH_DENIED");
          requireAuthority(input.expectedDestination === undefined || normalizeContactPhone(contact.phone) === input.expectedDestination, "AUTO_DISPATCH_DENIED");
          requireAuthority(!input.validate || await input.validate(tx), "AUTO_DISPATCH_DENIED");
          // Linearization point: invoke fetch while conflicting transitions remain locked.
          // Only request initiation is inside the transaction, never the network response.
          const pending = input.send(contact.phone);
          void pending.catch(() => {}); // also absorb rejection if COMMIT itself fails
          return { pending };
        }, { isolationLevel: database.provider === "postgresql" ? Prisma.TransactionIsolationLevel.ReadCommitted
          : Prisma.TransactionIsolationLevel.Serializable, maxWait: 2000, timeout: 5000 });
        return { value: await dispatched.pending };
      } catch (error) {
        if (error instanceof AuthorityError && error.code === "AUTO_DISPATCH_DENIED") return null;
        throw error;
      }
    }
  };
}
