import { compactMutation, invalidMutationVersion, conversationMutationResponse } from "@/lib/conversation-mutation-response";
import { NextResponse, type NextRequest } from "next/server";
import { getSessionFromRequest } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { createManualTextDelivery } from "@/lib/manual-text-delivery";
import { manualTextDeliveryErrorResponse } from "@/lib/manual-text-delivery-response";
import { CltPilotSendConflict } from "@/lib/chatbot-clt-outbound-policy";
import { InvalidMessageReplyError } from "@/lib/outbound-message-reply";
import { publicErrorResponse } from "@/lib/http-error-response";
import { enforceRateLimits, rateLimitPolicies } from "@/lib/rate-limit";
import { safeLogError } from "@/lib/safe-logger";
import { observeTextOutboundAuthority } from "@/lib/authority-text-shadow-runtime";
import { canAccessConversation } from "@/lib/permissions";
import { isOpenCreditConversation, openCreditChannelRef, conversationMatchesChannel } from "@/lib/conversation-channel.service";
import { normalizeContactPhone } from "@/lib/contacts";

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const invalidVersion = invalidMutationVersion(request);
    if (invalidVersion) return invalidVersion;
    const compactResponse = compactMutation(request);
    const session = await getSessionFromRequest(request);
    if (!session) return publicErrorResponse({ code: "UNAUTHENTICATED", status: 401 });
    const { id } = await context.params;
    const body = await request.json().catch(() => null) as {
      conversationId?: string; to?: string; body?: string; replyToMessageId?: string; intentId?: string; reconcileOnly?: boolean;
    } | null;
    if (!body || (!body.reconcileOnly && (typeof body.body !== "string" || !body.body.trim() || typeof body.to !== "string" || !body.to.trim()))) {
      return publicErrorResponse({ code: "CHANNEL_INVALID_INPUT", status: 400 });
    }
    if (body.conversationId) {
      const conversation = await prisma.conversation.findFirst({ where: { id: body.conversationId, contact: { companyId: session.companyId } },
        include: { contact: true, channelRef: openCreditChannelRef } });
      if (!conversation) return publicErrorResponse({ code: "NOT_FOUND", status: 404 });
      if (isOpenCreditConversation(conversation) || !canAccessConversation({ session, agentId: conversation.agentId })) return publicErrorResponse({ code: "FORBIDDEN", status: 403 });
      if (!conversationMatchesChannel(conversation, id)) return publicErrorResponse({ code: "CONFLICT", status: 409 });
      if (body.to && normalizeContactPhone(body.to) !== normalizeContactPhone(conversation.contact.phone)) return publicErrorResponse({ code: "INVALID_REQUEST", status: 400 });
    }
    const limited = await enforceRateLimits([{ category: "message-send", identifiers: [session.companyId, session.id], ...rateLimitPolicies.messageSend }]);
    if (limited) return limited;
    const result = await createManualTextDelivery({ db: prisma,
      provider: /^postgres(?:ql)?:/.test(process.env.DATABASE_URL ?? "") ? "postgresql" : "sqlite" }, undefined,
      scope => observeTextOutboundAuthority(request, { ...scope, source: "CHANNEL_TEXT" })).send({ compactResponse,
        session, channelId: id, conversationId: body.conversationId, to: body.to, body: body.body,
      replyToMessageId: body.replyToMessageId, intentId: body.intentId, reconcileOnly: body.reconcileOnly === true, assignAgent: false
    });
    return conversationMutationResponse({ ok: true, ...result }, compactResponse);
  } catch (error) {
    const deliveryError = manualTextDeliveryErrorResponse(error);
    if (deliveryError) return deliveryError;
    if (error instanceof CltPilotSendConflict) return publicErrorResponse({ code: "CONFLICT", status: 409 });
    if (error instanceof InvalidMessageReplyError) return NextResponse.json({ error: error.message }, { status: 400 });
    safeLogError("http-api", error, { operation: "channel-message-send", publicErrorCode: "MESSAGE_SEND_FAILED" });
    return publicErrorResponse({ code: "MESSAGE_SEND_FAILED", status: 500 });
  }
}
