import { NextResponse, type NextRequest } from "next/server";
import { getSessionFromRequest } from "@/lib/auth";
import { conversationInclude, mapConversation } from "@/lib/conversations";
import { prisma } from "@/lib/db";
import { canAccessConversation } from "@/lib/permissions";
import { ConversationReadError, markConversationRead } from "@/lib/conversation-read.service";

type RouteContext = {
  params: Promise<{ id: string }>;
};

export async function POST(request: NextRequest, context: RouteContext) {
  try {
    const session = await getSessionFromRequest(request);

    if (!session) {
      return NextResponse.json({ error: "Nao autenticado." }, { status: 401 });
    }

    const readAt = new Date();
    const conversation = await prisma.conversation.findFirst({
      where: {
        id: (await context.params).id,
        contact: { companyId: session.companyId }
      },
      select: { id: true, agentId: true, inboundEventSequence: true }
    });

    if (!conversation) {
      return NextResponse.json({ error: "Conversa nao encontrada." }, { status: 404 });
    }

    if (!canAccessConversation({ session, agentId: conversation.agentId })) {
      return NextResponse.json({ error: "Conversa atribuida a outro atendente." }, { status: 403 });
    }

    const updated = await markConversationRead(prisma, {
      session, conversationId: conversation.id, boundary: { sequence: conversation.inboundEventSequence, at: readAt }
    });

    if (request.headers.get("X-Qevora-Read-Ack") === "compact-v1") {
      return NextResponse.json({ readAck: { ...updated, inboundEventSequence: updated.inboundEventSequence.toString() } }, { headers: { "Cache-Control": "no-store" } });
    }

    // Compatibility for existing clients; current UI does not hydrate history to acknowledge reading.
    const detailed = await prisma.conversation.findFirst({ where: { id: conversation.id, contact: { companyId: session.companyId } }, include: conversationInclude });
    if (!detailed) {
      return NextResponse.json({ error: "Conversa nao encontrada." }, { status: 404 });
    }

    if (!canAccessConversation({ session, agentId: detailed.agentId })) throw new ConversationReadError("FORBIDDEN");
    return NextResponse.json({ conversation: mapConversation(detailed), unreadCount: detailed.unreadCount, readAt: detailed.lastReadAt }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof ConversationReadError) return NextResponse.json({
      error: error.code === "FORBIDDEN" ? "Conversa atribuida a outro atendente." : "Conversa nao encontrada."
    }, { status: error.code === "FORBIDDEN" ? 403 : 404 });
    return NextResponse.json(
      { error: "Nao foi possivel marcar conversa como lida." },
      { status: 500 }
    );
  }
}
