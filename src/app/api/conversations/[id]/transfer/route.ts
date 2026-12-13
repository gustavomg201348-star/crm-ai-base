import { compactMutation, invalidMutationVersion, conversationMutationResponse } from "@/lib/conversation-mutation-response";
import { NextResponse, type NextRequest } from "next/server";
import { assignConversationToUser } from "@/lib/lead-assignment";
import { prisma } from "@/lib/db";
import { publicErrorResponse } from "@/lib/http-error-response";
import { getSessionOrUnauthorized, requireAdmin } from "@/lib/permissions";
import { safeLogError } from "@/lib/safe-logger";

type RouteContext = {
  params: Promise<{ id: string }>;
};

export async function PATCH(request: NextRequest, context: RouteContext) {
  try {
    const invalidVersion = invalidMutationVersion(request);
    if (invalidVersion) return invalidVersion;
    const compactResponse = compactMutation(request);
    const { session, response } = await getSessionOrUnauthorized(request);
    if (!session) return response;

    const blocked = requireAdmin(session);
    if (blocked) return blocked;

    const body = (await request.json().catch(() => null)) as
      | { userId?: string }
      | null;

    if (!body?.userId) {
      return NextResponse.json({ error: "Informe o atendente." }, { status: 400 });
    }

    const target = await prisma.user.findFirst({
      where: {
        id: body.userId,
        companyId: session.companyId,
        role: { in: ["AGENT", "SUPERVISOR", "ADMIN"] }
      },
      select: { id: true }
    });

    if (!target) {
      return NextResponse.json({ error: "Atendente nao encontrado." }, { status: 404 });
    }

    const conversation = await assignConversationToUser({
      compactResponse,
      companyId: session.companyId,
      conversationId: (await context.params).id,
      assignedToUserId: target.id,
      assignedByUserId: session.id,
      mode: "ADMIN_MANUAL",
      force: true
    });

    return conversationMutationResponse({ conversation }, compactResponse);
  } catch (error) {
    safeLogError("http-api", error, {
      operation: "conversation-transfer",
      route: "/api/conversations/[id]/transfer",
      publicErrorCode: "INTERNAL_ERROR",
      status: 500,
      conversationId: (await context.params).id
    });

    return publicErrorResponse({
      code: "INTERNAL_ERROR",
      status: 500,
      message: "Nao foi possivel transferir atendimento."
    });
  }
}
