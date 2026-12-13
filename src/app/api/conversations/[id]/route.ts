import { conversationResponseInclude, mapConversationResponse } from "@/lib/conversations";
import { compactMutation, invalidMutationVersion, conversationMutationResponse } from "@/lib/conversation-mutation-response";
import { NextResponse, type NextRequest } from "next/server";
import { getSessionFromRequest } from "@/lib/auth";
import {
  conversationInclude,
  conversationMetadataInclude,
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

    if (request.nextUrl.searchParams.has("history")) {
      if (request.nextUrl.searchParams.getAll("history").length !== 1 || request.nextUrl.searchParams.get("history") !== "none") {
        return NextResponse.json({ error: "Contrato de historico invalido." }, { status: 400 });
      }
      const metadata = await prisma.conversation.findFirst({ where: { id: (await context.params).id, contact: { companyId: session.companyId } }, include: conversationMetadataInclude });
      if (!metadata) return NextResponse.json({ error: "Conversa nao encontrada." }, { status: 404 });
      if (!canAccessConversation({ session, agentId: metadata.agentId })) return NextResponse.json({ error: "Conversa atribuida a outro atendente." }, { status: 403 });
      return NextResponse.json({ conversation: mapConversation({ ...metadata, messages: [] }), messageHistory: { version: "message-history.v1",
        href: `/api/conversations/${encodeURIComponent(metadata.id)}/messages/history` } }, { headers: { "Cache-Control": "no-store" } });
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
    const invalidVersion = invalidMutationVersion(request);
    if (invalidVersion) return invalidVersion;
    const compactResponse = compactMutation(request);
    const session = await getSessionFromRequest(request);

    if (!session) {
      return NextResponse.json({ error: "Nao autenticado." }, { status: 401 });
    }

    const existing = await prisma.conversation.findFirst({ where: { id: (await context.params).id, contact: { companyId: session.companyId } }, select: { id: true, agentId: true } });

    if (!existing) {
      return NextResponse.json({ error: "Conversa nao encontrada." }, { status: 404 });
    }

    if (!canAccessConversation({ session, agentId: existing.agentId })) {
      return NextResponse.json({ error: "Conversa atribuida a outro atendente." }, { status: 403 });
    }

    const body = parseConversationStatusPatch(await request.json().catch(() => null));

    const conversation = await updateConversationStatus({
      db: prisma, provider: /^postgres(?:ql)?:/.test(process.env.DATABASE_URL ?? "") ? "postgresql" : "sqlite"
    }, { compactResponse, companyId: session.companyId, conversationId: existing.id, actorUserId: session.id,
      ...body });

    return conversationMutationResponse({ conversation: mapConversationResponse(conversation) }, compactResponse);
  } catch (error) {
    if (error instanceof InvalidConversationStatusInput) return NextResponse.json({ error: error.message }, { status: 400 });
    if (error instanceof ConversationStatusError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json(
      { error: "Nao foi possivel atualizar conversa." },
      { status: 500 }
    );
  }
}
