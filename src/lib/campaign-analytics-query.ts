import { Prisma } from "@prisma/client";
import type { ReplyProvider } from "./meta-reply-storage";
import type { CampaignAnalyticsFilters } from "./campaign-analytics-policy";

export function analyticsCte(
  companyId: string,
  f: CampaignAnalyticsFilters,
  provider: ReplyProvider,
) {
  const pg = provider === "postgresql";
  const safe = pg
    ? Prisma.sql`CASE WHEN pg_input_is_valid(i."metaReplySnapshot",'jsonb') THEN i."metaReplySnapshot"::jsonb ELSE '{}'::jsonb END`
    : Prisma.sql`CASE WHEN json_valid(i."metaReplySnapshot") THEN i."metaReplySnapshot" ELSE '{}' END`;
  const j = (...path: string[]) =>
    pg
      ? Prisma.sql`(parsed.snapshot #>> ${"{" + path.join(",") + "}"}::text[])`
      : Prisma.sql`CAST(json_extract(${safe}, ${"$." + path.join(".")}) AS TEXT)`;
  const catalog = pg
    ? Prisma.sql`CASE WHEN pg_input_is_valid(sm."templateVariables",'jsonb') THEN sm."templateVariables"::jsonb ELSE '{}'::jsonb END`
    : Prisma.sql`CASE WHEN json_valid(sm."templateVariables") THEN sm."templateVariables" ELSE '{}' END`;
  // OFFSET 0 prevents expression pull-up: validate/decode each matched JSON once,
  // rather than expanding the same CASE/cast in every binding and proof predicate.
  const decoded = pg ? Prisma.sql`CROSS JOIN LATERAL (SELECT ${safe} AS snapshot,${catalog} AS catalog OFFSET 0) parsed` : Prisma.empty;
  const decodedCatalog = pg ? Prisma.sql`parsed.catalog` : catalog;
  const buttonProof = pg
    ? Prisma.sql`(COALESCE(jsonb_typeof(${decodedCatalog}->'buttons'),'missing')<>'array' OR EXISTS(SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${decodedCatalog}->'buttons')='array' THEN ${decodedCatalog}->'buttons' ELSE '[]'::jsonb END) btn WHERE btn->>'type'='QUICK_REPLY' AND btn->>'text'=COALESCE(${j("metadata", "optionTitle")},${j("metadata", "optionId")})))`
    : Prisma.sql`(COALESCE(json_type(${catalog},'$.buttons'),'missing')<>'array' OR EXISTS(SELECT 1 FROM json_each(${catalog},'$.buttons') btn WHERE CASE WHEN btn.type='object' THEN json_extract(btn.value,'$.type') END='QUICK_REPLY' AND CASE WHEN btn.type='object' THEN json_extract(btn.value,'$.text') END=COALESCE(${j("metadata", "optionTitle")},${j("metadata", "optionId")})))`;
  const date = (value: Date) => (pg ? value : value.getTime());
  const search = pg
    ? Prisma.sql`AND strpos(LOWER(p.name), ${f.search.toLowerCase()})>0`
    : Prisma.sql`AND instr(LOWER(p.name), ${f.search.toLowerCase()})>0`;
  const day = pg
    ? Prisma.sql`to_char((f."cohortAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Sao_Paulo','YYYY-MM-DD')`
    : Prisma.sql`strftime('%Y-%m-%d',f."cohortAt"/1000,'unixepoch','-3 hours')`;
  const status: Record<string, Prisma.Sql> = {
    ALL: Prisma.sql`1=1`,
    SENT: Prisma.sql`f.sent=1`,
    DELIVERED: Prisma.sql`f.delivered=1`,
    READ: Prisma.sql`f."officialRead"=1`,
    PENDING: Prisma.sql`f.status='PENDING'`,
    FAILED: Prisma.sql`f.status='FAILED'`,
    CANCELED: Prisma.sql`f.status='CANCELED'`,
    NO_RECEIPT: Prisma.sql`f.delivered=0 AND f."clickEvents"=0 AND f."textEvents"=0`,
  };
  const interaction: Record<string, Prisma.Sql> = {
    ALL: Prisma.sql`1=1`,
    CLICKED: Prisma.sql`f."clickEvents">0`,
    TEXT_REPLY: Prisma.sql`f."textEvents">0`,
    INTERACTED: Prisma.sql`f."clickEvents">0 OR f."textEvents">0`,
    NO_INTERACTION: Prisma.sql`f."clickEvents"=0 AND f."textEvents"=0`,
    IDENTIFIED: Prisma.sql`f."officialRead"=1 OR f."clickEvents">0 OR f."textEvents">0`,
    ADDITIONAL_READ: Prisma.sql`f."officialRead"=0 AND (f."clickEvents">0 OR f."textEvents">0)`,
  };
  // The PostgreSQL plan must start with the matching provider message, not
  // repeatedly enumerate the entire channel and company for every recipient.
  // OFFSET 0 fences the EXISTS scope probes against semi-join pull-up. PKs
  // guarantee one conversation/contact per message, so COUNT(*) is unchanged.
  // Keep all outbound collisions, even non-template messages, fail-closed.
  const uniqueOutboundSource = pg
    ? Prisma.sql`(SELECT COUNT(*) FROM "Message" mx
       WHERE mx."providerMessageId"=r."providerMessageId" AND mx.direction='outbound'
       AND EXISTS (SELECT 1 FROM "Conversation" vx
         WHERE vx.id=mx."conversationId" AND vx."channelId"=c."channelId"
         AND EXISTS (SELECT 1 FROM "Contact" px
           WHERE px.id=vx."contactId" AND px."companyId"=c."companyId" OFFSET 0)
         OFFSET 0))=1`
    : Prisma.sql`(SELECT COUNT(*) FROM "Message" mx JOIN "Conversation" vx ON vx.id=mx."conversationId" JOIN "Contact" px ON px.id=vx."contactId"
      WHERE mx."providerMessageId"=r."providerMessageId" AND mx.direction='outbound' AND px."companyId"=c."companyId" AND vx."channelId"=c."channelId")=1`;
  const baseKeys = ["id", "campaignId", "contactId", "conversationId", "providerMessageId", "status", "sentAt", "deliveredAt", "failedAt",
    "cohortAt", "campaignName", "channelId", "channelName", "templateName", "contactName", "phone", "sourceMessageId", "readAt", "messageStatus"];
  const columns = (alias: "e" | "f") => Prisma.join(baseKeys.map(key => Prisma.raw(alias + '."' + key + '"')));
  // Equality of MIN/MAX is COUNT(DISTINCT)=1 without a candidates self-join.
  // Recipient/kind and coalesced options are non-null. Digest aggregates ignore
  // nulls; an all-null partition fails, as the original COUNT(DISTINCT)=0 did.
  // A transient SQL anchor per recipient retains sends without events. Window
  // rollups replace repeated low-cardinality CTE joins; only anchors form facts.
  return {
    day,
    sql: Prisma.sql`WITH base AS (
 SELECT r.id,r."campaignId",r."contactId",r."conversationId",r."providerMessageId",r.status,r."sentAt",r."deliveredAt",r."failedAt",
 COALESCE(r."sentAt",r."createdAt") AS "cohortAt",c.name AS "campaignName",c."channelId",ch.name AS "channelName",c."templateName",p.name AS "contactName",p.phone,
 m.id AS "sourceMessageId",m."readAt",m.status AS "messageStatus"
 FROM "CampaignRecipient" r JOIN "Campaign" c ON c.id=r."campaignId"
 JOIN "Contact" p ON p.id=r."contactId" AND p."companyId"=c."companyId"
 JOIN "Channel" ch ON ch.id=c."channelId" AND ch."companyId"=c."companyId"
 LEFT JOIN "Conversation" v ON v.id=r."conversationId" AND v."contactId"=r."contactId" AND v."channelId"=c."channelId"
 LEFT JOIN "Message" m ON m."conversationId"=v.id AND m.direction='outbound' AND m.type='template' AND m."providerMessageId"=r."providerMessageId"
 AND (m."templateName"=c."templateName" OR m."templateName" IS NULL)
 AND ${uniqueOutboundSource}
 AND (SELECT COUNT(*) FROM "CampaignRecipient" rx JOIN "Campaign" cx ON cx.id=rx."campaignId"
      WHERE rx."providerMessageId"=r."providerMessageId" AND cx."companyId"=c."companyId" AND cx."channelId"=c."channelId")=1
 WHERE c."companyId"=${companyId} AND c."messageType"='TEMPLATE'
 AND COALESCE(r."sentAt",r."createdAt")>=${date(f.from)} AND COALESCE(r."sentAt",r."createdAt")<=${date(f.to)}
 ${f.campaignId ? Prisma.sql`AND c.id=${f.campaignId}` : Prisma.empty}
 ${f.channelId ? Prisma.sql`AND c."channelId"=${f.channelId}` : Prisma.empty}
 ${f.templateName ? Prisma.sql`AND c."templateName"=${f.templateName}` : Prisma.empty}
 ${f.search ? search : Prisma.empty}
 ), candidates AS (
 SELECT b.*,b.id AS "recipientId",i.id AS "inboundId",i."providerMessageId" AS "inboundProviderId",i."createdAt",
 ${j("metadata", "interactionType")} AS kind,${j("metadata", "optionId")} AS "optionId",${j("metadata", "optionTitle")} AS "optionTitle",${j("contentDigest")} AS digest,
 ROW_NUMBER() OVER(PARTITION BY b."channelId",i."providerMessageId" ORDER BY i.id) AS rn
 FROM base b JOIN "Message" sm ON sm.id=b."sourceMessageId" JOIN "Message" i ON i."conversationId"=b."conversationId" AND i."replyToProviderMessageId"=b."providerMessageId"
 JOIN "ConversationInboundEvent" e ON e."messageId"=i.id AND e."companyId"=${companyId} AND e."channelId"=b."channelId" AND e."contactId"=b."contactId" AND e."conversationId"=b."conversationId"
 ${decoded}
 WHERE b."sourceMessageId" IS NOT NULL AND i.direction='inbound' AND i."senderType"='customer' AND i."providerMessageId" IS NOT NULL
 AND i."metaReplyConflictSnapshot" IS NULL AND i."metaReplySnapshot" IS NOT NULL
 AND e."provenanceKind"='META_WEBHOOK_HMAC_SHA256_VERIFIED' AND e."provenanceVersion"=1
 AND ${j("version")}='1' AND ${j("companyId")}=${companyId} AND ${j("channelId")}=b."channelId"
 AND ${j("conversationId")}=b."conversationId" AND ${j("contactId")}=b."contactId"
 AND ${j("providerMessageId")}=i."providerMessageId" AND ${j("contextProviderMessageId")}=b."providerMessageId"
 AND ((${j("metadata", "interactionType")}='TEMPLATE_BUTTON' AND i.type='button') OR (${j("metadata", "interactionType")}='TEXT' AND i.type='text'))
 AND (${j("metadata", "interactionType")}='TEXT' OR ${buttonProof})
 AND NOT EXISTS(SELECT 1 FROM "ChatbotReplyCorrelation" q WHERE q."inboundMessageId"=i.id AND q.status IN ('CONFLICT','AMBIGUOUS'))
 ), consistent AS (
 SELECT c.*,
 MIN("recipientId") OVER proof=MAX("recipientId") OVER proof AS "sameRecipient",
 MIN(kind) OVER proof=MAX(kind) OVER proof AS "sameKind",
 MIN(COALESCE("optionId",'')) OVER proof=MAX(COALESCE("optionId",'')) OVER proof AS "sameOption",
 MIN(COALESCE("optionTitle",'')) OVER proof=MAX(COALESCE("optionTitle",'')) OVER proof AS "sameTitle",
 MIN(digest) OVER proof=MAX(digest) OVER proof AS "sameDigest"
 FROM candidates c WINDOW proof AS (PARTITION BY "channelId","inboundProviderId")
 ), events AS (
 SELECT c.* FROM consistent c WHERE c.rn=1 AND c."sameRecipient" AND c."sameKind" AND c."sameOption" AND c."sameTitle" AND c."sameDigest"
 ), recipientRows AS (
 SELECT b.*,NULL AS "inboundId",NULL AS kind,NULL AS "optionId",NULL AS "optionTitle",NULL AS "createdAt" FROM base b
 UNION ALL
 SELECT ${columns("e")},e."inboundId",e.kind,e."optionId",e."optionTitle",e."createdAt" FROM events e
 ), enriched AS (
 SELECT b.*,SUM(CASE WHEN kind='TEMPLATE_BUTTON' THEN 1 ELSE 0 END) OVER recipient AS "clickEvents",
 SUM(CASE WHEN kind='TEXT' THEN 1 ELSE 0 END) OVER recipient AS "textEvents",MAX("createdAt") OVER recipient AS "lastInteractionAt",
 FIRST_VALUE(CASE WHEN kind='TEMPLATE_BUTTON' THEN "optionTitle" ELSE NULL END) OVER latest AS "lastButton",
 CASE WHEN b."sentAt" IS NOT NULL OR b."sourceMessageId" IS NOT NULL OR b."deliveredAt" IS NOT NULL THEN 1 ELSE 0 END AS sent,
 CASE WHEN b."deliveredAt" IS NOT NULL OR b."readAt" IS NOT NULL OR b."messageStatus"='delivered' THEN 1 ELSE 0 END AS delivered,
 CASE WHEN b."readAt" IS NOT NULL THEN 1 ELSE 0 END AS "officialRead"
 FROM recipientRows b WINDOW recipient AS (PARTITION BY id),
 latest AS (PARTITION BY id ORDER BY CASE WHEN kind='TEMPLATE_BUTTON' THEN 1 ELSE 0 END DESC,"createdAt" DESC,"inboundId" DESC)
 ), facts AS (
 SELECT ${columns("f")},f."clickEvents",f."textEvents",f."lastInteractionAt",f.sent,f.delivered,f."officialRead",f."lastButton"
 FROM enriched f WHERE f."inboundId" IS NULL
 ), filteredEvents AS (
 SELECT f.* FROM enriched f WHERE f."inboundId" IS NOT NULL AND (${status[f.status]}) AND (${interaction[f.interaction]})
 ), filtered AS (SELECT f.* FROM facts f WHERE (${status[f.status]}) AND (${interaction[f.interaction]}))`,
  };
}
