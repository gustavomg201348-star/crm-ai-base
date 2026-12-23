import { compactMutation, invalidMutationVersion, conversationMutationResponse } from "@/lib/conversation-mutation-response";
import { NextResponse, type NextRequest } from "next/server";
import { getSessionFromRequest, sessionCookie, validateSessionToken, type SessionSecurityUser } from "@/lib/auth";
import { resolveConversationAccess } from "@/lib/conversation-access-control";
import { prisma } from "@/lib/db";
import { publicErrorResponse } from "@/lib/http-error-response";
import { enforceRateLimits, rateLimitPolicies } from "@/lib/rate-limit";
import { maxMediaSize } from "@/lib/whatsapp-media.service";
import { createManualMediaDelivery, ManualMediaDeliveryError } from "@/lib/manual-media-delivery";
import { InvalidMessageReplyError } from "@/lib/outbound-message-reply";
import { CltPilotSendConflict } from "@/lib/chatbot-clt-outbound-policy";
import { AuthorityError } from "@/lib/conversation-authority-contract";
import { isOpenCreditConversation, openCreditChannelRef } from "@/lib/conversation-channel.service";

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const invalidVersion = invalidMutationVersion(request);
    if (invalidVersion) return invalidVersion;
    const compactResponse = compactMutation(request);
    const session = await getSessionFromRequest(request);
    if (!session) return NextResponse.json({ error: "Nao autenticado." }, { status: 401 });
    const access = await resolveConversationAccess({ db: prisma, session, conversationId: (await context.params).id });
    if (access.status === "not_found") return NextResponse.json({ error: "Conversa nao encontrada." }, { status: 404 });
    if (access.status === "forbidden") return NextResponse.json({ error: "Conversa atribuida a outro atendente." }, { status: 403 });
    const channel = await prisma.conversation.findFirst({ where: { id: access.conversation.id, contact: { companyId: session.companyId } },
      select: { channel: true, channelRef: openCreditChannelRef } });
    if (!channel) return publicErrorResponse({ code: "NOT_FOUND", status: 404 });
    if (isOpenCreditConversation(channel)) return publicErrorResponse({ code: "FORBIDDEN", status: 403 });
    const limited = await enforceRateLimits([{ category: "media-upload", identifiers: [session.companyId, session.id], ...rateLimitPolicies.mediaUpload }]);
    if (limited) return limited;
    const form = await request.formData(), file = form.get("file"), caption = form.get("caption"), reply = form.get("replyToMessageId");
    const reconcileOnly = form.get("reconcileOnly") === "true";
    if (!reconcileOnly && (!(file instanceof File) || !file.size || file.size > maxMediaSize)) return NextResponse.json({ error: "Arquivo obrigatorio, com no maximo 16 MB." }, { status: 400 });
    const service = createManualMediaDelivery({ db: prisma, provider: /^postgres(?:ql)?:/.test(process.env.DATABASE_URL ?? "") ? "postgresql" : "sqlite" });
    const token = request.cookies.get(sessionCookie.name)?.value;
    const result = await service.send({ compactResponse, session, conversationId: access.conversation.id, intentId: form.get("intentId"), reconcileOnly,
      retryUpload: form.get("retryUpload") === "true", caption: typeof caption === "string" ? caption : undefined,
      replyToMessageId: typeof reply === "string" ? reply : undefined,
      file: !reconcileOnly && file instanceof File ? { fileName: file.name || "arquivo", mimeType: file.type || "application/octet-stream",
        bytes: Buffer.from(await file.arrayBuffer()), recordedAudio: form.get("recordedAudio") === "true" } : undefined,
      signal: request.signal,
      authorize: async tx => {
        // Bypass the initial request cache; the service holds User/Conversation locks at dispatch.
        const fresh = await validateSessionToken(token, id => tx.user.findUnique({ where: { id },
          select: { id: true, companyId: true, name: true, email: true, role: true, passwordHash: true }
        }) as Promise<SessionSecurityUser | null>);
        return fresh?.user.id === session.id && fresh.user.companyId === session.companyId && fresh.user.role === session.role;
      }
    });
    return conversationMutationResponse(result, compactResponse);
  } catch (error) {
    if (error instanceof InvalidMessageReplyError) return NextResponse.json({ error: error.message }, { status: 400, headers: { "Cache-Control": "no-store" } });
    if (error instanceof ManualMediaDeliveryError) {
      const message = error.code === "MEDIA_ACCEPTED_PENDING" ? "Midia aceita. Aguardando confirmacao no historico; verifique sem reenviar."
        : error.code === "MEDIA_INTENT_CONFLICT" ? "Arquivo ou contexto diferente da intencao pendente. Verifique a midia anterior ou escolha criar outra intencao de midia."
        : error.code === "MEDIA_NOT_COMPLETED" ? "Ainda nao ha recibo suficiente para confirmar esta midia. Nao reenvie automaticamente; a verificacao nao realiza novo envio."
        : error.code === "MEDIA_SEND_UNCERTAIN" ? "Resultado do envio incerto. Verifique sem reenviar."
        : error.code === "MEDIA_UPLOAD_UNCONFIRMED" ? "Upload nao confirmado. Nenhuma mensagem foi despachada; tente novamente com o mesmo arquivo."
        : "Nao foi possivel concluir esta intencao de midia. Verifique o estado antes de tentar novamente.";
      return NextResponse.json({ error: message, code: error.code, ...(error.delivery ? { delivery: error.delivery } : {}) },
        { status: error.status, headers: { "Cache-Control": "no-store" } });
    }
    if (error instanceof CltPilotSendConflict || error instanceof AuthorityError) return publicErrorResponse({ code: "CONFLICT", status: 409 });
    // Never manufacture a failed Message for an ambiguous send or expose provider/DB exceptions.
    return NextResponse.json({ error: "Resultado indisponivel. Preserve a intencao e verifique sem reenviar." }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
