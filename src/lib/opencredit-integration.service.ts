import { Prisma, type OpenCreditIntegration, type PrismaClient } from "@prisma/client";
import type { SecretEncryptionOptions } from "./secret-encryption";
import { createOpenCreditPublicWebhookId, createOpenCreditWebhookSecret, prepareOpenCreditWebhookSecret, resolveOpenCreditWebhookSecret } from "./opencredit-secrets";
import { parseOpenCreditProviderScope } from "./opencredit-commercial-identity-policy";

export type OpenCreditStatus = "ACTIVE" | "PAUSED" | "DISABLED";
export type SafeOpenCreditIntegration = {
  id: string; companyId: string; materializationEnabled: boolean; publicWebhookId: string; enabled: boolean; status: OpenCreditStatus;
  createdAt: string; updatedAt: string; hasWebhookSecret: boolean; webhookPath: string;
  passiveInboundEnabled: boolean; passiveInboundPath: string;
};

function statusOf(row: Pick<OpenCreditIntegration, "enabled" | "paused">): OpenCreditStatus {
  if (!row.enabled) return "DISABLED";
  return row.paused ? "PAUSED" : "ACTIVE";
}

export function mapOpenCreditIntegration(row: OpenCreditIntegration): SafeOpenCreditIntegration {
  return {
    id: row.id, companyId: row.companyId, materializationEnabled: row.materializationEnabled,
    publicWebhookId: row.publicWebhookId, enabled: row.enabled, status: statusOf(row),
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
    hasWebhookSecret: Boolean(row.webhookSecret),
    webhookPath: `/api/integrations/opencredit/webhooks/${row.publicWebhookId}`,
    passiveInboundEnabled: row.passiveInboundEnabled,
    passiveInboundPath: `/api/integrations/opencredit/inbound/${row.publicWebhookId}`
  };
}

export class OpenCreditConfigurationError extends Error {
  constructor(readonly code: "NOT_FOUND" | "CONFLICT" | "INVALID_REQUEST", readonly status: number) {
    super(code);
  }
}

type Db = Pick<PrismaClient, "$transaction" | "openCreditIntegration" | "openCreditLead" | "openCreditAiSimulation">;
type IntegrationDelegate = Pick<PrismaClient["openCreditIntegration"], "update">;

export function createOpenCreditIntegrationService(db: Db, encryption?: SecretEncryptionOptions | null) {
  const encrypt = (secret: string) => prepareOpenCreditWebhookSecret(secret, encryption);
  const find = async (companyId: string, id: string) => {
    const row = await db.openCreditIntegration.findFirst({ where: { id, companyId } });
    if (!row) throw new OpenCreditConfigurationError("NOT_FOUND", 404);
    return row;
  };
  const change = async (delegate: IntegrationDelegate, row: OpenCreditIntegration,
    data: { enabled?: boolean; paused?: boolean; webhookSecret?: string; passiveInboundEnabled?: boolean }) => {
    try {
      return await delegate.update({
        where: { id: row.id, companyId: row.companyId, updatedAt: row.updatedAt,
          providerScope: row.providerScope, materializationEnabled: row.materializationEnabled,
          enabled: row.enabled, paused: row.paused, webhookSecret: row.webhookSecret,
          passiveInboundEnabled: row.passiveInboundEnabled,
          ...(data.enabled === true || data.webhookSecret !== undefined ? { materializationEnabled: false } : {}) }, data
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
        throw new OpenCreditConfigurationError("CONFLICT", 409);
      }
      throw error;
    }
  };

  async function setStatus(companyId: string, id: string, status: OpenCreditStatus) {
    const row = await find(companyId, id);
    const data = { enabled: status !== "DISABLED", paused: status === "PAUSED" };
    if (data.enabled && row.materializationEnabled) throw new OpenCreditConfigurationError("CONFLICT", 409);
    if (data.enabled) resolveOpenCreditWebhookSecret(row.webhookSecret, encryption);
    if (status !== "ACTIVE") {
      return { integration: mapOpenCreditIntegration(await change(db.openCreditIntegration, row, data)) };
    }
    try {
      const changed = await db.$transaction(async tx => {
        const integration = await change(tx.openCreditIntegration, row, data);
        await tx.openCreditLead.updateMany({
          where: { companyId, integrationId: id, held: true },
          data: { held: false }
        });
        return integration;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      return { integration: mapOpenCreditIntegration(changed) };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034") {
        throw new OpenCreditConfigurationError("CONFLICT", 409);
      }
      throw error;
    }
  }

  return {
    async list(companyId: string) {
      const rows = await db.openCreditIntegration.findMany({ where: { companyId }, orderBy: { createdAt: "desc" } });
      return rows.map(mapOpenCreditIntegration);
    },
    async create(companyId: string) {
      const setupSecret = createOpenCreditWebhookSecret();
      const webhookSecret = encrypt(setupSecret);
      const row = await db.openCreditIntegration.create({ data: {
        companyId, publicWebhookId: createOpenCreditPublicWebhookId(), webhookSecret,
        enabled: false, paused: false, passiveInboundEnabled: false
      } });
      return { integration: mapOpenCreditIntegration(row), setupSecret };
    },
    setStatus,
    async passiveInboundImpact(companyId: string, id: string) {
      const row = await find(companyId, id);
      if (!row.providerScope) return { integration: mapOpenCreditIntegration(row), sessions: { items: [], hasMore: false } };
      // Advisory, bounded projection only: no contact, facts, authorization or payload is read.
      const sessions = await db.openCreditAiSimulation.findMany({ where: {
        companyId, providerScope: row.providerScope,
        OR: [{ state: { in: ["RUNNING", "PENDING", "WAITING_AUTHORIZATION", "UNKNOWN"] } },
          { state: "COMPLETED", deadlineAt: { gt: new Date() } }],
        conversation: { openCreditWhatsappMetas: { some: { companyId, integrationId: id,
          providerScope: row.providerScope, state: "SENT" } } },
      }, select: { id: true, conversationId: true, state: true, deadlineAt: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 21 });
      return { integration: mapOpenCreditIntegration(row), sessions: {
        items: sessions.slice(0, 20).map(s => ({ ...s, deadlineAt: s.deadlineAt.toISOString() })), hasMore: sessions.length > 20,
      } };
    },
    async setPassiveInbound(companyId: string, id: string, passiveInboundEnabled: boolean, expectedUpdatedAt: string) {
      if (typeof passiveInboundEnabled !== "boolean" || typeof expectedUpdatedAt !== "string"
        || !Number.isFinite(Date.parse(expectedUpdatedAt)) || new Date(expectedUpdatedAt).toISOString() !== expectedUpdatedAt) {
        throw new OpenCreditConfigurationError("INVALID_REQUEST", 400);
      }
      const row = await find(companyId, id);
      if (row.updatedAt.toISOString() !== expectedUpdatedAt) throw new OpenCreditConfigurationError("CONFLICT", 409);
      if (passiveInboundEnabled) {
        if (row.enabled || row.paused) throw new OpenCreditConfigurationError("CONFLICT", 409);
        try {
          parseOpenCreditProviderScope(row.providerScope);
          if (!resolveOpenCreditWebhookSecret(row.webhookSecret, encryption)) throw new Error("SECRET_UNAVAILABLE");
        } catch { throw new OpenCreditConfigurationError("CONFLICT", 409); }
      }
      // Disabling is always available, even when a key is unavailable. No other gate is changed.
      if (row.passiveInboundEnabled === passiveInboundEnabled) return { integration: mapOpenCreditIntegration(row) };
      return { integration: mapOpenCreditIntegration(await change(db.openCreditIntegration, row, { passiveInboundEnabled })) };
    },
    async setEnabled(companyId: string, id: string, enabled: boolean) {
      return setStatus(companyId, id, enabled ? "ACTIVE" : "DISABLED");
    },
    async rotate(companyId: string, id: string) {
      const row = await find(companyId, id);
      if (row.materializationEnabled) throw new OpenCreditConfigurationError("CONFLICT", 409);
      const setupSecret = createOpenCreditWebhookSecret();
      const webhookSecret = encrypt(setupSecret);
      const integration = await change(db.openCreditIntegration, row, {
        webhookSecret, enabled: false, paused: false, passiveInboundEnabled: false
      });
      return { integration: mapOpenCreditIntegration(integration), setupSecret };
    }
  };
}
