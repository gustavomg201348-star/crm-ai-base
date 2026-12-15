import { memo, type Ref, type UIEventHandler } from "react";
import clsx from "clsx";
import { AlertTriangle, Check, CheckCheck, Clock3, FileText, Loader2, MessageCircle, Reply, X } from "lucide-react";
import { MessageSquareText, Sparkles } from "@/lib/mock-data";
import { formatRelativeDate } from "@/lib/format-relative-date";
import { getRetryableFailedTextBody, type ConversationMessageRow } from "./attendance-message";

import { AttendanceMessageContent } from "./AttendanceMessageContent";

export type AttendanceTimelineStatus = { ready: boolean; hasOlder: boolean; rebuilding: boolean; denied: boolean; busy: string | null; error: string | null };

type AttendanceTimelineProps = {
  viewport: Ref<HTMLDivElement>;
  onTimelineScroll: UIEventHandler<HTMLDivElement>;
  messages: readonly ConversationMessageRow[] | undefined;
  conversationId?: string;
  contactName: string;
  messageHistory: AttendanceTimelineStatus | null;
  onRetryMessages: () => void;
  onLoadOlderMessages: () => void;
  retryingMessageId: string | null;
  selectReplyMessage: (message: ConversationMessageRow) => void;
  retryFailedTextMessage: (message: ConversationMessageRow) => Promise<void>;
};

export const AttendanceTimeline = memo(function AttendanceTimeline({
  viewport,
  onTimelineScroll,
  messages,
  conversationId,
  contactName,
  messageHistory,
  onRetryMessages,
  onLoadOlderMessages,
  retryingMessageId,
  selectReplyMessage,
  retryFailedTextMessage
}: AttendanceTimelineProps) {
  return (
    <div ref={viewport} onScroll={onTimelineScroll}
      className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain [overflow-anchor:none] bg-[linear-gradient(180deg,#FFFFFF_0%,#F8FAFC_100%)] p-3 sm:p-5">
      {messages && messageHistory && (
        <div className="text-center text-sm text-slate-600">
          {messageHistory.denied ? <p role="status">Histórico indisponível para esta conversa.</p> : messageHistory.error ? (
            <button type="button" onClick={onRetryMessages} disabled={Boolean(messageHistory.busy)}
              className="rounded-full border border-line bg-white px-4 py-1.5 font-semibold hover:bg-slate-50">
              Tentar carregar mensagens novamente
            </button>
          ) : messageHistory.hasOlder ? (
            <button type="button" onClick={onLoadOlderMessages} disabled={Boolean(messageHistory.busy)}
              className="rounded-full border border-line bg-white px-4 py-1.5 font-semibold hover:bg-slate-50 disabled:opacity-60">
              {messageHistory.busy === "older" ? "Carregando mensagens anteriores…" : "Carregar mensagens anteriores"}
            </button>
          ) : !messageHistory.ready || messageHistory.rebuilding ? <p role="status">Carregando mensagens…</p> :
            messages?.length ? <p>Início do histórico</p> : <p>Nenhuma mensagem nesta conversa.</p>}
        </div>
      )}
      {!messages && (
        <div className="grid h-80 place-items-center text-center text-sm text-slate-500">
          <div>
            <div className="mx-auto grid h-12 w-12 place-items-center rounded-2xl bg-blue-50 text-brand">
              <MessageCircle className="h-5 w-5" />
            </div>
            <p className="mt-3 font-medium text-slate-700">
              Escolha uma conversa na lista para iniciar o atendimento.
            </p>
          </div>
        </div>
      )}
      {messages?.map((item, index, messages) => {
        const side = item.direction === "outbound" ? "right" : "left";
        const timelineEvent = getMessageTimelineEvent(item);
        const previousMessage = messages[index - 1] ?? null;
        const segment = item.historicalConversation ? item.historicalSegmentId : conversationId;
        const previousSegment = previousMessage?.historicalConversation ? previousMessage.historicalSegmentId : conversationId;
        const showSegment = item.historicalConversation ? Boolean(segment && (!previousMessage || previousSegment !== segment))
          : Boolean(previousMessage?.historicalConversation);
        const retryableTextBody = item.historicalConversation ? null : getRetryableFailedTextBody(item);
        const isRetryingMessage = retryingMessageId === item.id;

        return (
          <div key={item.id} data-message-id={item.id} className="space-y-3">
            {showSegment && <div className="flex items-center gap-3 text-xs font-semibold text-slate-500" role="separator" aria-label={item.historicalConversation ? "Atendimento anterior" : "Atendimento atual"}>
              <span className="h-px flex-1 bg-slate-200" /><span>{item.historicalConversation ? "Atendimento anterior" : "Atendimento atual"}</span><span className="h-px flex-1 bg-slate-200" />
            </div>}
            {shouldShowTimelineDateSeparator(item, previousMessage) && (
              <TimelineDateDivider date={item.createdAt} />
            )}
            {timelineEvent && (
              <TimelineEventMarker
                label={timelineEvent.label}
                detail={timelineEvent.detail}
                tone={timelineEvent.tone}
              />
            )}
            <ChatBubble
              side={side}
              status={item.status}
              readAt={item.readAt}
              timestamp={formatRelativeDate(item.createdAt)}
              isAiMessage={item.direction === "outbound" && item.senderType === "ai"}
              replyTo={item.replyTo}
              replyAuthor={
                item.replyTo?.direction === "outbound"
                  ? "Você"
                  : item.replyTo?.direction === "inbound"
                    ? contactName
                    : "Mensagem respondida"
              }
              onReply={
                item.providerMessageId && !item.id.startsWith("optimistic-")
                  ? () => selectReplyMessage(item)
                  : undefined
              }
            >
              <AttendanceMessageContent item={item} side={side} conversationId={conversationId} />
          </ChatBubble>
            {retryableTextBody && (
              <div className="flex justify-end">
                <button
                  type="button"
                  aria-label="Tentar enviar novamente esta mensagem"
                  className="inline-flex items-center gap-1.5 rounded-full border border-rose-100 bg-white px-3 py-1 text-[11px] font-bold text-rose-600 shadow-sm transition hover:border-rose-200 hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-60"
                  disabled={isRetryingMessage}
                  onClick={() => void retryFailedTextMessage(item)}
                >
                  {isRetryingMessage && (
                    <Loader2 aria-hidden="true" className="h-3 w-3 animate-spin" />
                  )}
                  {isRetryingMessage ? "Tentando..." : "Tentar novamente"}
                </button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
});

type TimelineEventTone = "template" | "interaction" | "media" | "error";

function isSameLocalDay(first: string, second: string) {
  const firstDate = new Date(first);
  const secondDate = new Date(second);

  return (
    firstDate.getFullYear() === secondDate.getFullYear() &&
    firstDate.getMonth() === secondDate.getMonth() &&
    firstDate.getDate() === secondDate.getDate()
  );
}

function shouldShowTimelineDateSeparator(
  message: ConversationMessageRow,
  previousMessage: ConversationMessageRow | null
) {
  if (!previousMessage) return true;
  return !isSameLocalDay(message.createdAt, previousMessage.createdAt);
}

function formatTimelineDate(value: string) {
  const date = new Date(value);
  const now = new Date();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);

  if (isSameLocalDay(value, now.toISOString())) return "Hoje";
  if (isSameLocalDay(value, yesterday.toISOString())) return "Ontem";

  return date.toLocaleDateString("pt-BR", {
    day: "2-digit",
    month: "short",
    year: "numeric"
  });
}

function cleanTimelineDetail(value?: string | null) {
  if (!value) return null;
  return value
    .replace(/^Resposta interativa:\s*/i, "")
    .replace(/\[Imagem no cabecalho\]/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 90);
}

function getMessageTimelineEvent(message: ConversationMessageRow) {
  const type = message.type?.toLowerCase() ?? "text";
  const status = message.status?.toLowerCase() ?? "";

  if (message.direction === "outbound" && status === "failed") {
    return {
      label: "Falha no envio",
      detail: cleanTimelineDetail(message.body),
      tone: "error" as TimelineEventTone
    };
  }

  if (type === "button" || type === "interactive") {
    return {
      label: "Cliente respondeu botao",
      detail: cleanTimelineDetail(message.body),
      tone: "interaction" as TimelineEventTone
    };
  }

  return null;
}

function TimelineDateDivider({ date }: { date: string }) {
  return (
    <div className="flex items-center justify-center">
      <span className="rounded-full border border-slate-200 bg-white px-3 py-1 text-[11px] font-bold uppercase tracking-wide text-slate-500 shadow-sm">
        {formatTimelineDate(date)}
      </span>
    </div>
  );
}

function TimelineEventMarker({
  label,
  detail,
  tone
}: {
  label: string;
  detail?: string | null;
  tone: TimelineEventTone;
}) {
  const Icon =
    tone === "template"
      ? Sparkles
      : tone === "interaction"
        ? MessageSquareText
        : tone === "error"
          ? AlertTriangle
          : FileText;

  return (
    <div className="flex justify-center">
      <div
        className={clsx(
          "inline-flex max-w-[86%] items-center gap-2 rounded-full border px-3 py-1 text-[11px] font-bold shadow-sm",
          tone === "template" && "border-blue-100 bg-blue-50 text-blue-700",
          tone === "interaction" && "border-amber-100 bg-amber-50 text-amber-700",
          tone === "media" && "border-slate-200 bg-white text-slate-600",
          tone === "error" && "border-rose-100 bg-rose-50 text-rose-700"
        )}
      >
        <Icon className="h-3.5 w-3.5 shrink-0" />
        <span className="shrink-0">{label}</span>
        {detail && (
          <span className="min-w-0 truncate border-l border-current/20 pl-2 font-semibold opacity-80">
            {detail}
          </span>
        )}
      </div>
    </div>
  );
}

type ReplyPreviewSource = {
  direction?: string | null;
  type?: string | null;
  body?: string | null;
  fileName?: string | null;
};

function getReplyPreviewText(reply: ReplyPreviewSource) {
  const type = reply.type?.trim().toLowerCase() || "text";
  const body = reply.body?.trim();
  const safeBody =
    body && !/^https?:\/\/\S+$/i.test(body) ? body : null;
  const fileName = reply.fileName?.trim();

  if (type === "image") return safeBody ? `Imagem · ${safeBody}` : "Imagem";
  if (type === "document") {
    return fileName ? `Documento · ${fileName}` : "Documento";
  }
  if (type === "audio") return "Áudio";
  if (type === "video") return safeBody ? `Vídeo · ${safeBody}` : "Vídeo";
  if (type === "template") return safeBody || "Template";
  return safeBody || "Mensagem respondida";
}

function ReplyQuote({
  reply,
  author,
  side
}: {
  reply: ReplyPreviewSource;
  author: string;
  side: "left" | "right";
}) {
  return (
    <div
      className={clsx(
        "mb-2 min-w-0 rounded-xl border-l-2 px-3 py-2 text-xs",
        side === "right"
          ? "border-white/70 bg-white/15 text-blue-50"
          : "border-brand/70 bg-slate-50 text-slate-600"
      )}
    >
      <p className={clsx("font-bold", side === "right" ? "text-white" : "text-slate-800")}>
        {author}
      </p>
      <p className="mt-0.5 line-clamp-2 break-words opacity-90">
        {getReplyPreviewText(reply)}
      </p>
    </div>
  );
}

export function ComposerReplyPreview({
  message,
  author,
  onCancel
}: {
  message: ConversationMessageRow;
  author: string;
  onCancel: () => void;
}) {
  return (
    <div className="mb-3 flex min-w-0 items-start gap-3 rounded-2xl border border-blue-100 bg-blue-50/70 px-3 py-2.5">
      <Reply aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-brand" />
      <div className="min-w-0 flex-1">
        <p className="text-xs font-bold text-slate-800">Respondendo a {author}</p>
        <p className="mt-0.5 line-clamp-2 text-xs leading-5 text-slate-600">
          {getReplyPreviewText(message)}
        </p>
      </div>
      <button
        type="button"
        aria-label="Cancelar resposta à mensagem"
        className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-slate-500 transition hover:bg-white hover:text-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
        onClick={onCancel}
      >
        <X aria-hidden="true" className="h-4 w-4" />
      </button>
    </div>
  );
}

function ChatBubble({
  side,
  status,
  readAt,
  timestamp,
  isAiMessage,
  replyTo,
  replyAuthor,
  onReply,
  children
}: {
  side: "left" | "right";
  status?: string;
  readAt?: string | null;
  timestamp?: string;
  isAiMessage?: boolean;
  replyTo?: ReplyPreviewSource | null;
  replyAuthor?: string;
  onReply?: () => void;
  children: React.ReactNode;
}) {
  const rawStatus = status?.trim().toLowerCase();
  const normalizedStatus =
    rawStatus === undefined || rawStatus === ""
      ? "sent"
      : ["sending", "sent", "delivered", "read", "failed", "pending-confirmation"].includes(rawStatus)
        ? rawStatus
        : "unavailable";
  const failed = normalizedStatus === "failed";
  const showDeliveryStatus = side === "right";
  const deliveryLabel =
    normalizedStatus === "sending"
      ? "Enviando..."
      : normalizedStatus === "pending-confirmation"
        ? "Aguardando confirmação"
        : failed
        ? "Falhou"
        : normalizedStatus === "read"
          ? "Visualizada"
          : normalizedStatus === "delivered"
            ? "Entregue"
            : normalizedStatus === "unavailable"
              ? "Status indisponível"
              : "Enviada";
  const DeliveryIcon =
    normalizedStatus === "sending"
      ? Loader2
      : failed
        ? AlertTriangle
        : normalizedStatus === "sent"
          ? Check
          : normalizedStatus === "unavailable" || normalizedStatus === "pending-confirmation"
            ? Clock3
            : CheckCheck;

  return (
    <div className={clsx("flex", side === "right" && "justify-end")}>
      <div className="max-w-[82%] sm:max-w-[74%]">
        <div
          className={clsx(
            "whitespace-pre-wrap break-words rounded-2xl px-4 py-3 text-left text-sm leading-6 shadow-sm [overflow-wrap:anywhere]",
            failed
              ? "rounded-br-md border border-rose-100 bg-rose-50 text-rose-700"
              : side === "right"
              ? "rounded-br-md bg-brand text-white"
              : "rounded-bl-md border border-line/70 bg-white text-slate-800"
          )}
        >
          {replyTo && (
            <ReplyQuote
              reply={replyTo}
              author={replyAuthor || "Mensagem respondida"}
              side={side}
            />
          )}
          {children}
        </div>
        {(timestamp || showDeliveryStatus) && (
          <div
            className={clsx(
              "mt-1 flex items-center gap-1 px-1 text-[11px] text-slate-400",
              side === "right" && "justify-end text-right"
            )}
          >
            {timestamp && <span>{timestamp}</span>}
            {isAiMessage && (
              <span
                aria-label="Mensagem enviada por IA"
                className="inline-flex items-center gap-1 font-semibold text-saffron"
                title="Mensagem enviada por IA"
              >
                <Sparkles className="h-3 w-3" />
                IA
              </span>
            )}
            {onReply && (
              <button
                type="button"
                aria-label="Responder a esta mensagem"
                className="ml-1 grid h-8 w-8 place-items-center rounded-full text-slate-400 transition hover:bg-slate-100 hover:text-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                title="Responder"
                onClick={onReply}
              >
                <Reply aria-hidden="true" className="h-3.5 w-3.5" />
              </button>
            )}
            {showDeliveryStatus && (
              <span
                className={clsx(
                  "inline-flex items-center gap-1 font-medium",
                  normalizedStatus === "read" && "text-sky-500",
                  normalizedStatus === "delivered" && "text-slate-500",
                  normalizedStatus === "unavailable" && "text-slate-400",
                  failed && "text-rose-600"
                )}
                title={
                  normalizedStatus === "read" && readAt
                    ? `Visualizada ${formatRelativeDate(readAt)}`
                    : deliveryLabel
                }
              >
                <DeliveryIcon
                  className={clsx(
                    "h-3 w-3",
                    normalizedStatus === "sending" && "animate-spin"
                  )}
                />
                {deliveryLabel}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
