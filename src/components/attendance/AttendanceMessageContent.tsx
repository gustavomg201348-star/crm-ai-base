import { useEffect, useRef, useState, type MouseEvent } from "react";
import NextImage from "next/image";
import clsx from "clsx";
import { Download, FileText, Mic } from "lucide-react";
import type { ConversationMessageRow } from "./attendance-message";
import { probeHistoricalMedia } from "@/lib/historical-media-client";

export function AttendanceMessageContent({ item, side, conversationId }: { item: ConversationMessageRow; side: "left" | "right"; conversationId?: string }) {
  const historicalUrl = item.historicalConversation && item.mediaId && conversationId
    ? `/api/messages/${encodeURIComponent(item.id)}/media?conversationId=${encodeURIComponent(conversationId)}` : null;
  const mediaUrl = item.historicalConversation ? historicalUrl : item.mediaUrl;
  const hasMediaId = !item.historicalConversation && Boolean(item.mediaId);
  const historicalMedia = item.historicalConversation && (
    item.historicalMediaUnavailable || ["audio", "image", "video", "document"].includes(item.type ?? "") ||
    /^(audio|image|video)\//i.test(item.mimeType ?? "") || isDocumentMimeType(item.mimeType) ||
    item.type === "template" && Boolean(item.mediaUrl || item.historicalMediaUnavailable)
  );
  if (historicalMedia && !historicalUrl) {
    return <div className="space-y-1"><p>Mídia antiga indisponível.</p>
      {item.fileName && <p>{item.fileName}</p>}{item.body && <p>{item.body}</p>}</div>;
  }
  return (
    <>
      {item.type === "audio" || item.mimeType?.startsWith("audio/") ? (
        <AudioMessage
          messageId={item.id}
          body={item.body}
          mediaUrl={mediaUrl}
          hasMediaId={hasMediaId}
          historical={Boolean(item.historicalConversation)}
          side={side}
        />
      ) : item.type === "image" || item.mimeType?.startsWith("image/") ? (
        <ImageMessage
          messageId={item.id}
          body={item.body}
          mediaUrl={mediaUrl}
          hasMediaId={hasMediaId}
          historical={Boolean(item.historicalConversation)}
          side={side}
        />
      ) : item.type === "video" || item.mimeType?.startsWith("video/") ? (
        item.historicalConversation ? <VideoMessage body={item.body} source={historicalUrl ?? ""} />
          : <video controls preload="metadata" src={mediaUrl || (hasMediaId ? `/api/messages/${encodeURIComponent(item.id)}/media` : undefined)} />
      ) : item.type === "document" || isDocumentMimeType(item.mimeType) ? (
        item.historicalConversation && historicalUrl ? <HistoricalDocumentMessage body={item.body} fileName={item.fileName} mimeType={item.mimeType} source={historicalUrl} /> : <DocumentMessage
          messageId={item.id}
          body={item.body}
          fileName={item.fileName}
          mimeType={item.mimeType}
          mediaUrl={mediaUrl}
          hasMediaId={hasMediaId}
          side={side}
        />
      ) : item.type === "template" ? (
        <TemplateMessage
          body={item.body}
          mediaUrl={mediaUrl}
          templateName={item.templateName}
          templateLanguage={item.templateLanguage}
          templateVariables={item.templateVariables}
          side={side}
        />
      ) : (
        item.body
      )}
    </>
  );
}

function HistoricalDocumentMessage({ body, fileName, mimeType, source }: { body: string; fileName?: string | null; mimeType?: string | null; source: string }) {
  const [state, setState] = useState<"idle" | "loading" | "ready" | "unavailable">("idle");
  const controller = useRef<AbortController | null>(null);
  useEffect(() => { setState("idle"); return () => { controller.current?.abort(); }; }, [source]);
  const check = async () => {
    controller.current?.abort();
    const active = new AbortController(); controller.current = active; setState("loading");
    try { const available = await probeHistoricalMedia(source, active.signal);
      if (!active.signal.aborted) setState(available ? "ready" : "unavailable");
    } catch { if (!active.signal.aborted) setState("unavailable"); }
  };
  const beforeOpen = (event: MouseEvent<HTMLAnchorElement>) => {
    if (state !== "ready") { event.preventDefault(); if (state !== "loading") void check(); }
  };
  const name = resolveDocumentName({ fileName, body, mimeType });
  return <div className="w-full max-w-sm space-y-2 rounded-2xl border border-slate-200 bg-white p-3 text-sm text-slate-800">
    <p className="font-bold">{name}</p>{body && <p>{body}</p>}
    {state === "unavailable" && <p role="status">Mídia antiga indisponível.</p>}
    <div className="flex gap-3"><a href={source} onClick={beforeOpen} target="_blank" rel="noreferrer">Abrir</a>
      <a href={`${source}&download=1`} onClick={beforeOpen} download={name}>Baixar</a></div>
    {state === "loading" && <p role="status">Verificando…</p>}
    {state === "ready" && <p role="status">Documento disponível. Selecione Abrir ou Baixar.</p>}
  </div>;
}

function AudioMessage({
  messageId,
  body,
  mediaUrl,
  hasMediaId,
  historical,
  side
}: {
  messageId: string;
  body: string;
  mediaUrl?: string | null;
  hasMediaId: boolean;
  historical: boolean;
  side: "left" | "right";
}) {
  const [failed, setFailed] = useState(false);
  const sourceUrl = mediaUrl || (hasMediaId ? `/api/messages/${messageId}/media` : "");
  const label = body && !body.startsWith("[Audio:") ? body : "Audio";

  return (
    <div className="w-full min-w-[220px] max-w-sm">
      <div className="mb-2 flex items-center gap-2 text-xs font-bold">
        <span
          className={clsx(
            "grid h-7 w-7 place-items-center rounded-full",
            side === "right" ? "bg-white/15 text-white" : "bg-blue-50 text-brand"
          )}
        >
          <Mic className="h-3.5 w-3.5" />
        </span>
        <span className={side === "right" ? "text-white" : "text-slate-700"}>
          {label}
        </span>
      </div>

      {sourceUrl && !failed ? (
        <audio
          className={clsx(
            "h-9 w-full min-w-0 rounded-full",
            side === "right" && "[&::-webkit-media-controls-panel]:bg-blue-50"
          )}
          controls
          preload="metadata"
          src={sourceUrl}
          onError={() => setFailed(true)}
        />
      ) : historical && failed ? <p role="status">Mídia antiga indisponível.</p> : (
        <a
          className={clsx(
            "inline-flex rounded-full px-3 py-1.5 text-xs font-bold",
            side === "right"
              ? "bg-white/15 text-white hover:bg-white/20"
              : "bg-slate-100 text-slate-700 hover:bg-slate-200"
          )}
          href={sourceUrl || undefined}
          download
        >
          Baixar audio
        </a>
      )}
    </div>
  );
}

function cleanImageCaption(body: string) {
  return body
    .replace(/^\[Imagem recebida\]\s*/i, "")
    .replace(/^Imagem recebida\.?\s*/i, "")
    .trim();
}

function ImageMessage({
  messageId,
  body,
  mediaUrl,
  hasMediaId,
  historical,
  side
}: {
  messageId: string;
  body: string;
  mediaUrl?: string | null;
  hasMediaId: boolean;
  historical: boolean;
  side: "left" | "right";
}) {
  const [failed, setFailed] = useState(false);
  const sourceUrl = mediaUrl || (hasMediaId ? `/api/messages/${messageId}/media` : "");
  const caption = cleanImageCaption(body);

  return (
    <div className="w-full max-w-[18rem] space-y-2 sm:max-w-sm">
      {sourceUrl && !failed ? (
        <a
          className="block overflow-hidden rounded-2xl border border-white/20 bg-slate-100"
          href={sourceUrl}
          target="_blank"
          rel="noreferrer"
        >
          <NextImage
            src={sourceUrl}
            alt={caption || "Imagem recebida"}
            width={640}
            height={640}
            loading="lazy"
            className="max-h-80 w-full object-contain"
            unoptimized
            onError={() => setFailed(true)}
          />
        </a>
      ) : (
        <div
          className={clsx(
            "rounded-2xl border px-3 py-2 text-sm",
            side === "right"
              ? "border-white/20 bg-white/10 text-white"
              : "border-slate-200 bg-white text-slate-700 shadow-sm"
          )}
        >
          {historical && failed ? "Mídia antiga indisponível." : "Imagem recebida"}
        </div>
      )}

      {caption && (
        <p className={clsx("text-sm", side === "right" ? "text-white" : "text-slate-700")}>
          {caption}
        </p>
      )}

      {sourceUrl && failed && !historical && (
        <a
          className={clsx(
            "inline-flex rounded-full px-3 py-1.5 text-xs font-bold",
            side === "right"
              ? "bg-white/15 text-white hover:bg-white/20"
              : "bg-slate-100 text-slate-700 hover:bg-slate-200"
          )}
          href={sourceUrl}
          target="_blank"
          rel="noreferrer"
        >
          Abrir imagem
        </a>
      )}
    </div>
  );
}
function VideoMessage({ body, source }: { body: string; source: string }) {
  const [failed, setFailed] = useState(false);
  return <div className="space-y-2">{failed ? <p role="status">Mídia antiga indisponível.</p>
    : <video controls preload="metadata" src={source || undefined} onError={() => setFailed(true)} />}
    {body && <p>{body}</p>}</div>;
}
function isDocumentMimeType(mimeType?: string | null) {
  if (!mimeType) return false;
  const normalized = mimeType.toLowerCase();
  return (
    normalized === "application/pdf" ||
    normalized.includes("word") ||
    normalized.includes("spreadsheet") ||
    normalized.includes("excel") ||
    normalized.includes("powerpoint") ||
    normalized === "application/msword" ||
    normalized === "text/plain"
  );
}

function resolveDocumentName({
  fileName,
  body,
  mimeType
}: {
  fileName?: string | null;
  body: string;
  mimeType?: string | null;
}) {
  if (fileName?.trim()) return fileName.trim();

  const fromBody = body.match(/Documento recebido:\s*(.+)$/i)?.[1]?.trim();
  if (fromBody) return fromBody;

  if (mimeType === "application/pdf") return "documento.pdf";
  return "documento";
}

function getDocumentLabel(mimeType?: string | null) {
  const normalized = mimeType?.toLowerCase() ?? "";
  if (normalized === "application/pdf") return "PDF";
  if (normalized.includes("word") || normalized === "application/msword") return "DOC";
  if (normalized.includes("spreadsheet") || normalized.includes("excel")) return "XLS";
  if (normalized.includes("powerpoint") || normalized.includes("presentation")) return "PPT";
  return "ARQ";
}

function DocumentMessage({
  messageId,
  body,
  fileName,
  mimeType,
  mediaUrl,
  hasMediaId,
  side
}: {
  messageId: string;
  body: string;
  fileName?: string | null;
  mimeType?: string | null;
  mediaUrl?: string | null;
  hasMediaId: boolean;
  side: "left" | "right";
}) {
  const sourceUrl = mediaUrl || (hasMediaId ? `/api/messages/${messageId}/media` : "");
  const downloadUrl = mediaUrl?.startsWith("/api/messages/") && mediaUrl.includes("?conversationId=")
    ? `${mediaUrl}&download=1` : mediaUrl || (hasMediaId ? `/api/messages/${messageId}/media?download=1` : "");
  const displayName = resolveDocumentName({ fileName, body, mimeType });
  const documentLabel = getDocumentLabel(mimeType);
  const isPdf = mimeType?.toLowerCase() === "application/pdf" || displayName.toLowerCase().endsWith(".pdf");

  return (
    <div
      className={clsx(
        "w-full min-w-[240px] max-w-sm rounded-2xl border p-3",
        side === "right"
          ? "border-white/20 bg-white/10 text-white"
          : "border-slate-200 bg-white text-slate-800 shadow-sm"
      )}
    >
      <div className="flex items-start gap-3">
        <span
          className={clsx(
            "grid h-10 w-10 shrink-0 place-items-center rounded-2xl",
            side === "right" ? "bg-white/15 text-white" : "bg-rose-50 text-rose-600"
          )}
        >
          <FileText className="h-5 w-5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span
              className={clsx(
                "rounded-md px-1.5 py-0.5 text-[10px] font-black",
                side === "right" ? "bg-white/15 text-white" : "bg-slate-100 text-slate-600"
              )}
            >
              {documentLabel}
            </span>
            <span className={clsx("text-xs font-semibold", side === "right" ? "text-white/75" : "text-slate-500")}>
              Documento
            </span>
          </div>
          {sourceUrl ? (
            <a
              className={clsx(
                "mt-1 block truncate text-sm font-bold underline-offset-2 hover:underline",
                side === "right" ? "text-white" : "text-slate-900"
              )}
              href={sourceUrl}
              target="_blank"
              rel="noreferrer"
              title={displayName}
            >
              {displayName}
            </a>
          ) : (
            <p className="mt-1 truncate text-sm font-bold" title={displayName}>
              {displayName}
            </p>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            <a
              className={clsx(
                "inline-flex items-center gap-1 rounded-full px-3 py-1.5 text-xs font-bold transition",
                !sourceUrl && "pointer-events-none opacity-50",
                side === "right"
                  ? "bg-white text-brand hover:bg-blue-50"
                  : "bg-brand text-white hover:bg-blue-700"
              )}
              href={sourceUrl || undefined}
              target="_blank"
              rel="noreferrer"
            >
              <FileText className="h-3.5 w-3.5" />
              {isPdf ? "Visualizar" : "Abrir"}
            </a>
            <a
              className={clsx(
                "inline-flex items-center gap-1 rounded-full px-3 py-1.5 text-xs font-bold transition",
                !downloadUrl && "pointer-events-none opacity-50",
                side === "right"
                  ? "bg-white/15 text-white hover:bg-white/20"
                  : "bg-slate-100 text-slate-700 hover:bg-slate-200"
              )}
              href={downloadUrl || undefined}
              download={displayName}
            >
              <Download className="h-3.5 w-3.5" />
              Baixar
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}

function resolveTemplateImageForDisplay({
  mediaUrl,
  templateName
}: {
  mediaUrl?: string | null;
  templateName?: string | null;
}) {
  if (mediaUrl) return mediaUrl;
  if (templateName === "inss_utilidade_01") return "/templates/inss_utilidade_01.jpg";
  return null;
}

function TemplateMessage({
  body,
  mediaUrl,
  templateName,
  templateLanguage,
  templateVariables,
  side
}: {
  body: string;
  mediaUrl?: string | null;
  templateName?: string | null;
  templateLanguage?: string | null;
  templateVariables?: string | null;
  side: "left" | "right";
}) {
  const [imageFailed, setImageFailed] = useState(false);
  const imageUrl = resolveTemplateImageForDisplay({ mediaUrl, templateName });
  const parsedVariables = parseTemplateVariablesForDisplay(templateVariables);
  const cleanBody = imageUrl
    ? body
        .replace(/\[Imagem no cabecalho\]\s*/gi, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim()
    : body;

  return (
    <div className="space-y-3">
      <div
        className={clsx(
          "rounded-2xl px-3 py-2 text-xs",
          side === "right"
            ? "bg-white/15 text-white/90 ring-1 ring-white/20"
            : "bg-blue-50 text-slate-600 ring-1 ring-blue-100"
        )}
      >
        <p className={clsx("text-[13px] font-black", side === "right" ? "text-white" : "text-brand")}>
          {templateName ? `Template: ${templateName}` : "Template WhatsApp"}
        </p>
        {(templateLanguage || parsedVariables.length > 0) && (
          <div className="mt-1 space-y-0.5">
            {templateLanguage && <p>Idioma: {templateLanguage}</p>}
            {parsedVariables.length > 0 && (
              <p className="break-words">
                Variaveis: {parsedVariables.join(", ")}
              </p>
            )}
          </div>
        )}
      </div>
      {imageUrl && !imageFailed && (
        <div className="overflow-hidden rounded-2xl border border-white/20 bg-slate-100">
          <NextImage
            src={imageUrl}
            alt={`Imagem do template ${templateName ?? "WhatsApp"}`}
            width={1024}
            height={1024}
            className="h-auto w-full object-cover"
            unoptimized
            onError={() => setImageFailed(true)}
          />
        </div>
      )}
      {imageUrl && imageFailed && (
        <a
          className={clsx(
            "inline-flex rounded-full px-3 py-1.5 text-xs font-bold",
            side === "right"
              ? "bg-white/15 text-white hover:bg-white/20"
              : "bg-slate-100 text-slate-700 hover:bg-slate-200"
          )}
          href={imageUrl}
          target="_blank"
          rel="noreferrer"
        >
          Abrir imagem do template
        </a>
      )}
      <div>{cleanBody}</div>
    </div>
  );
}

function parseTemplateVariablesForDisplay(value?: string | null) {
  if (!value?.trim()) return [];

  try {
    const parsed = JSON.parse(value) as unknown;
    const variables = Array.isArray(parsed)
      ? parsed
      : parsed &&
          typeof parsed === "object" &&
          "variables" in parsed &&
          Array.isArray((parsed as { variables?: unknown }).variables)
        ? (parsed as { variables: unknown[] }).variables
        : [];

    return variables
      .map((item) => String(item ?? "").trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}
