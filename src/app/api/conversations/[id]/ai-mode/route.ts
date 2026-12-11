import { compactMutation, invalidMutationVersion, conversationMutationResponse } from "@/lib/conversation-mutation-response";
import { NextResponse, type NextRequest } from "next/server";
import { getSessionFromRequest } from "@/lib/auth";
import { normalizeAiMode, updateConversationAiMode } from "@/lib/ai-attendant.service";
import { resolveConversationAccess } from "@/lib/conversation-access-control";
import { prisma } from "@/lib/db";
import { OpenCreditTransportBlockedError } from "@/lib/conversation-channel.service";

type RouteContext = {
  params: Promise<{ id: string }>;
};

export async function PATCH(request: NextRequest, context: RouteContext) {
  try {
    const invalidVersion = invalidMutationVersion(request);
    if (invalidVersion) return invalidVersion;
    const compactResponse = compactMutation(request);
    const session = await getSessionFromRequest(request);

    if (!session) {
      return NextResponse.json({ error: "Nao autenticado." }, { status: 401 });
    }

    const body = (await request.json().catch(() => null)) as
      | { mode?: string | null; paused?: boolean }
      | null;

    const access = await resolveConversationAccess({
      db: prisma,
      session,
      conversationId: (await context.params).id
    });

    if (access.status === "not_found") {
      return NextResponse.json({ error: "Conversa nao encontrada." }, { status: 404 });
    }

    if (access.status === "forbidden") {
      return NextResponse.json({ error: "Conversa atribuida a outro atendente." }, { status: 403 });
    }

    const conversation = await updateConversationAiMode({
      compactResponse,
      conversationId: (await context.params).id,
      companyId: session.companyId,
      mode:
        body?.mode === null || body?.mode === ""
          ? null
          : body?.mode
            ? normalizeAiMode(body.mode)
            : undefined,
      paused: body?.paused
    });

    return conversationMutationResponse({ conversation }, compactResponse);
  } catch (error) {
    if (error instanceof OpenCreditTransportBlockedError) {
      return NextResponse.json({ code: "FORBIDDEN" }, { status: 403 });
    }
    return NextResponse.json(
      { error: "Nao foi possivel atualizar modo da IA." },
      { status: 500 }
    );
  }
}
