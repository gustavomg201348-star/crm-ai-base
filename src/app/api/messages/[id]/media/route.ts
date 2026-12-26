import { NextResponse, type NextRequest } from "next/server";
import { getSessionFromRequest, sessionCookie, validateSessionToken } from "@/lib/auth";
import { resolveChannelAccessToken } from "@/lib/channel-secrets";
import { isOpenCreditConversation, openCreditChannelRef, resolveConversationChannelId } from "@/lib/conversation-channel.service";
import { prisma } from "@/lib/db";
import { publicErrorResponse } from "@/lib/http-error-response";
import { canAccessConversation } from "@/lib/permissions";
import { safeLogError } from "@/lib/safe-logger";
import { canAccessHistoricalConversation } from "@/lib/historical-conversation-access";

type RouteContext = {
  params: Promise<{ id: string }>;
};

async function getMetaMediaUrl({
  mediaId,
  accessToken
}: {
  mediaId: string;
  accessToken: string;
}) {
  const apiVersion = process.env.META_GRAPH_VERSION || "v20.0";
  const response = await fetch(
    `https://graph.facebook.com/${apiVersion}/${mediaId}`,
    {
      headers: {
        Authorization: `Bearer ${accessToken}`
      },
      cache: "no-store"
    }
  );
  const data = await response.json().catch(() => null);

  if (!response.ok || !data?.url) {
    throw new Error("META_MEDIA_URL_FAILED");
  }

  return {
    url: String(data.url),
    mimeType: typeof data.mime_type === "string" ? data.mime_type : null
  };
}

export async function GET(request: NextRequest, context: RouteContext) {
  try {
    const session = await getSessionFromRequest(request);
    if (!session) {
      return NextResponse.json({ error: "Nao autenticado." }, { status: 401 });
    }

    const message = await prisma.message.findFirst({
      where: {
        id: (await context.params).id,
        conversation: { contact: { companyId: session.companyId } }
      },
      include: {
        conversation: {
          include: {
            contact: true,
            channelRef: openCreditChannelRef
          }
        }
      }
    });

    if (!message) {
      return NextResponse.json({ error: "Mensagem nao encontrada." }, { status: 404 });
    }

    const currentId = request.nextUrl.searchParams.get("conversationId");
    if (request.nextUrl.searchParams.getAll("conversationId").length > 1 || currentId === "")
      return publicErrorResponse({ code: "FORBIDDEN", status: 403 });
    const historicalAllowed = async () => {
      if (!currentId || !message.conversation.channelId) return false;
      const actor = (await validateSessionToken(request.cookies.get(sessionCookie.name)?.value))?.user;
      if (!actor || actor.id !== session.id || actor.companyId !== session.companyId || actor.role !== session.role) return false;
      const current = await prisma.conversation.findFirst({ where: { id: currentId, contact: { companyId: session.companyId } },
        include: { contact: { select: { companyId: true } } } });
      const previous = await prisma.conversation.findFirst({ where: { id: message.conversationId, contact: { companyId: session.companyId } },
        include: { contact: { select: { companyId: true } } } });
      if (!current || !previous) return false;
      return canAccessHistoricalConversation(session, { ...current, companyId: current.contact.companyId },
        { ...previous, companyId: previous.contact.companyId });
    };
    const directAllowed = canAccessConversation({ session, agentId: message.conversation.agentId });
    if (currentId ? !await historicalAllowed() : !directAllowed) {
      return NextResponse.json(
        { error: "Conversa atribuida a outro atendente." },
        { status: 403 }
      );
    }

    if (isOpenCreditConversation(message.conversation)) {
      return publicErrorResponse({ code: "FORBIDDEN", status: 403 });
    }

    if (!message.mediaId) {
      return NextResponse.json({ error: "Mensagem sem midia vinculada." }, { status: 404 });
    }

    const channelId = resolveConversationChannelId(message.conversation);

    const channel = channelId
      ? await prisma.channel.findFirst({
          where: {
            id: channelId,
            companyId: session.companyId,
            type: "whatsapp",
            provider: "meta"
          }
        })
      : await prisma.channel.findMany({
          where: {
            companyId: session.companyId,
            type: "whatsapp",
            provider: "meta",
            status: { in: ["ACTIVE", "CONNECTED"] }
          },
          take: 2
        });

    if (!channelId && Array.isArray(channel) && channel.length > 1) {
      return NextResponse.json(
        { error: "A conversa nao possui canal WhatsApp definido." },
        { status: 409 }
      );
    }

    const resolvedChannel = Array.isArray(channel) ? channel[0] : channel;

    const accessToken = resolveChannelAccessToken(resolvedChannel?.accessToken, {
      channelId: resolvedChannel?.id
    });

    if (!accessToken) {
      return NextResponse.json(
        { error: "Canal WhatsApp sem token para recuperar midia." },
        { status: 400 }
      );
    }

    const media = await getMetaMediaUrl({
      mediaId: message.mediaId,
      accessToken
    });

    const mediaResponse = await fetch(media.url, {
      headers: {
        Authorization: `Bearer ${accessToken}`
      },
      cache: "no-store"
    });

    if (!mediaResponse.ok || !mediaResponse.body) {
      return NextResponse.json(
        { error: "Nao foi possivel baixar a midia da Meta." },
        { status: 502 }
      );
    }

    if (currentId && !await historicalAllowed()) {
      await mediaResponse.body.cancel().catch(() => {});
      return publicErrorResponse({ code: "FORBIDDEN", status: 403 });
    }

    const fileName = (message.fileName ?? `${message.id}.bin`).replace(/["\r\n]/g, "");
    const disposition = request.nextUrl.searchParams.get("download") === "1"
      ? "attachment"
      : "inline";

    return new Response(mediaResponse.body, {
      headers: {
        "Content-Type": message.mimeType ?? media.mimeType ?? "application/octet-stream",
        "Cache-Control": currentId ? "private, no-store" : "private, max-age=300",
        "Content-Disposition": `${disposition}; filename="${fileName}"`
      }
    });
  } catch (error) {
    safeLogError("http-api", error, {
      operation: "message-media-fetch",
      route: "/api/messages/[id]/media",
      publicErrorCode: "MEDIA_FETCH_FAILED",
      status: 500,
      messageId: (await context.params).id
    });

    return publicErrorResponse({
      code: "MEDIA_FETCH_FAILED",
      status: 500
    });
  }
}
