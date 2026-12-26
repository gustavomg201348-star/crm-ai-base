import { conversationResponseInclude, mapConversationResponse } from "@/lib/conversations";
import { compactMutation, invalidMutationVersion, conversationMutationResponse } from "@/lib/conversation-mutation-response";
import { NextResponse, type NextRequest } from "next/server";
import { isOpenCreditConversation, openCreditChannelRef, OpenCreditTransportBlockedError } from "@/lib/conversation-channel.service";
import { getSessionFromRequest, sessionCookie, validateSessionToken, type SessionSecurityUser } from "@/lib/auth";
import { CltPilotSendConflict } from "@/lib/chatbot-clt-outbound-policy";
import { createManualTextDelivery } from "@/lib/manual-text-delivery";
import { manualTextDeliveryErrorResponse } from "@/lib/manual-text-delivery-response";
import { observeTextOutboundAuthority } from "@/lib/authority-text-shadow-runtime";
import { createActivity } from "@/lib/activities";
import { getConversationIntegration } from "@/lib/conversation-message.service";
import { prisma } from "@/lib/db";
import { publicErrorResponse } from "@/lib/http-error-response";

import { InvalidMessageReplyError } from "@/lib/outbound-message-reply";
import { canAccessConversation } from "@/lib/permissions";

import { safeLogError } from "@/lib/safe-logger";
import { enforceRateLimits, rateLimitPolicies } from "@/lib/rate-limit";
import { createInboundMessageWithDurableEvent, inboundEventTransaction } from "@/lib/conversation-inbound-event";

type RouteContext = {
  params: Promise<{ id: string }>;
};

export async function POST(request: NextRequest, context: RouteContext) {
  try {
    const invalidVersion = invalidMutationVersion(request);
    if (invalidVersion) return invalidVersion;
    const compactResponse = compactMutation(request);
    const session = await getSessionFromRequest(request);

    if (!session) {
      return NextResponse.json({ error: "Nao autenticado." }, { status: 401 });
    }

    const body = (await request.json().catch(() => null)) as
      | {
          body?: string;
          direction?: "inbound" | "outbound";
          replyToMessageId?: string;
          intentId?: string;
          reconcileOnly?: boolean;
        }
      | null;

    const messageBody = body?.body?.trim();

    if (!messageBody && !body?.reconcileOnly) {
      return NextResponse.json({ error: "Mensagem vazia." }, { status: 400 });
    }

    const conversation = await prisma.conversation.findFirst({
      where: {
        id: (await context.params).id,
        contact: { companyId: session.companyId }
      },
      include: { contact: true, channelRef: openCreditChannelRef }
    });

    if (!conversation) {
      return NextResponse.json({ error: "Conversa nao encontrada." }, { status: 404 });
    }

    if (!canAccessConversation({ session, agentId: conversation.agentId })) {
      return NextResponse.json({ error: "Conversa atribuida a outro atendente." }, { status: 403 });
    }

    if (isOpenCreditConversation(conversation)) {
      return publicErrorResponse({ code: "FORBIDDEN", status: 403 });
    }

    const direction = body?.direction ?? "outbound";

    if (direction === "outbound") {
      const limited = await enforceRateLimits([
        {
          category: "message-send",
          identifiers: [session.companyId, session.id],
          ...rateLimitPolicies.messageSend
        }
      ]);
      if (limited) return limited;

      const existingIntent = typeof body?.intentId === "string" ? await prisma.manualTextSendIntent.findUnique({
        where: { companyId_intentId: { companyId: session.companyId, intentId: body.intentId.toLowerCase() } }, select: { channelId: true }
      }) : null;
      const channel = existingIntent ? { id: existingIntent.channelId }
        : (await getConversationIntegration({ conversationId: conversation.id, companyId: session.companyId })).channel;
      const result = await createManualTextDelivery({ db: prisma,
        provider: /^postgres(?:ql)?:/.test(process.env.DATABASE_URL ?? "") ? "postgresql" : "sqlite" }, undefined,
        scope => observeTextOutboundAuthority(request, { ...scope, source: "CONVERSATION_TEXT" })).send({ compactResponse,
        session, conversationId: conversation.id, channelId: channel.id, body: messageBody,
        intentId: body?.intentId, replyToMessageId: body?.replyToMessageId, reconcileOnly: body?.reconcileOnly === true,
        signal: request.signal,
        authorize: async tx => {
          const fresh = await validateSessionToken(request.cookies.get(sessionCookie.name)?.value, id => tx.user.findUnique({ where: { id },
            select: { id: true, companyId: true, name: true, email: true, role: true, passwordHash: true } }) as Promise<SessionSecurityUser | null>);
          return fresh?.user.id === session.id && fresh.user.companyId === session.companyId && fresh.user.role === session.role;
        }
      });
      return conversationMutationResponse(result, compactResponse);
    }
    if (!messageBody) return NextResponse.json({ error: "Mensagem vazia." }, { status: 400 });
    const updated = await inboundEventTransaction(prisma, async (tx) => {
      const now = new Date();

      const messageData = {
        conversationId: conversation.id,
        direction,
        senderType: "customer",
        body: messageBody,
        type: "text",
        status: "sent",
        readAt: null
      };
      if (direction === "inbound") {
        await createInboundMessageWithDurableEvent(tx, session.companyId, messageData);
      } else {
        await tx.message.create({ data: messageData });
      }

      await createActivity(tx, {
        contactId: conversation.contactId,
        userId: session.id,
        type: "MESSAGE_RECEIVED",
        title: "Mensagem recebida",
        detail: messageBody
      });

      return tx.conversation.update({
        where: { id: conversation.id },
        data: {
          lastMessageAt: now,
          lastMessagePreview: messageBody,
          lastInboundMessageAt: now,
          updatedAt: now,
          contact: {
            update: {
              lastMessage: messageBody
            }
          }
        },
        include: conversationResponseInclude(compactResponse)
      });
    });

    return conversationMutationResponse({ conversation: mapConversationResponse(updated) }, compactResponse);
  } catch (error) {
    const deliveryError = manualTextDeliveryErrorResponse(error);
    if (deliveryError) return deliveryError;
    if (error instanceof CltPilotSendConflict) return publicErrorResponse({ code: "CONFLICT", status: 409 });
    if (error instanceof OpenCreditTransportBlockedError) return publicErrorResponse({ code: "FORBIDDEN", status: 403 });
    if (error instanceof InvalidMessageReplyError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }

    safeLogError("http-api", error, {
      operation: "conversation-message-send",
      route: "/api/conversations/[id]/messages",
      publicErrorCode: "MESSAGE_SEND_FAILED",
      status: 500,
      conversationId: (await context.params).id
    });

    return publicErrorResponse({
      code: "MESSAGE_SEND_FAILED",
      status: 500
    });
  }
}
