import { NextResponse, type NextRequest } from "next/server";
import { getSessionFromRequest } from "@/lib/auth";
import {
  conversationInclude,
  mapConversation
} from "@/lib/conversations";
import { prisma } from "@/lib/db";
import { canAccessConversation } from "@/lib/permissions";
import { updateConversationStatus, ConversationStatusError } from "@/lib/conversation-status.service";
import { InvalidConversationStatusInput, parseConversationStatusPatch } from "@/lib/conversation-status-contract";

type RouteContext = {
  params: Promise<{ id: string }>;
};

async function findOwnedConversation(id: string, companyId: string) {
  return prisma.conversation.findFirst({
    where: {
      id,
      contact: { companyId }
    },
    include: conversationInclude
  });
}

export async function GET(request: NextRequest, context: RouteContext) {
  try {
    const session = await getSessionFromRequest(request);

    if (!session) {
      return NextResponse.json({ error: "Nao autenticado." }, { status: 401 });
    }

    const conversation = await findOwnedConversation(
      (await context.params).id,
      session.companyId
    );

    if (!conversation) {
      return NextResponse.json({ error: "Conversa nao encontrada." }, { status: 404 });
    }

    if (!canAccessConversation({ session, agentId: conversation.agentId })) {
      return NextResponse.json({ error: "Conversa atribuida a outro atendente." }, { status: 403 });
    }

    return NextResponse.json({ conversation: mapConversation(conversation) });
  } catch {
    return NextResponse.json(
      { error: "Nao foi possivel carregar conversa." },
      { status: 500 }
    );
  }
}

export async function PATCH(request: NextRequest, context: RouteContext) {
  try {
    const session = await getSessionFromRequest(request);

    if (!session) {
      return NextResponse.json({ error: "Nao autenticado." }, { status: 401 });
    }

    const existing = await findOwnedConversation((await context.params).id, session.companyId);

    if (!existing) {
      return NextResponse.json({ error: "Conversa nao encontrada." }, { status: 404 });
    }

    if (!canAccessConversation({ session, agentId: existing.agentId })) {
      return NextResponse.json({ error: "Conversa atribuida a outro atendente." }, { status: 403 });
    }

    const body = parseConversationStatusPatch(await request.json().catch(() => null));

    const conversation = await updateConversationStatus({
      db: prisma, provider: /^postgres(?:ql)?:/.test(process.env.DATABASE_URL ?? "") ? "postgresql" : "sqlite"
    }, { companyId: session.companyId, conversationId: existing.id, actorUserId: session.id,
      ...body });

    return NextResponse.json({ conversation: mapConversation(conversation) });
  } catch (error) {
    if (error instanceof InvalidConversationStatusInput) return NextResponse.json({ error: error.message }, { status: 400 });
    if (error instanceof ConversationStatusError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json(
      { error: "Nao foi possivel atualizar conversa." },
      { status: 500 }
    );
  }
}
