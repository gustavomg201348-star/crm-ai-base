import { createHmac, timingSafeEqual } from "node:crypto";
import { requireWriterMode } from "../../scripts/maintenance-mode.mjs";
import { readMetaReplyMetadata, type MetaReplyMetadata } from "./meta-reply-metadata";
import {
  extractMetaTemplateVariables,
  type MetaTemplate
} from "@/lib/meta-template-normalizer";
import { safeLogError, safeLogInfo } from "@/lib/safe-logger";

export type { MetaTemplate } from "@/lib/meta-template-normalizer";

type MetaTextMessage = {
  from?: string;
  id?: string;
  type?: string;
  text?: { body?: string };
  button?: { text?: string };
  image?: { id?: string; caption?: string; mime_type?: string; sha256?: string };
  audio?: { id?: string; mime_type?: string; sha256?: string; voice?: boolean };
  document?: { id?: string; caption?: string; filename?: string; mime_type?: string; sha256?: string };
  video?: { id?: string; caption?: string; mime_type?: string; sha256?: string };
  sticker?: { id?: string; mime_type?: string; sha256?: string; animated?: boolean };
  location?: { latitude?: number; longitude?: number; name?: string; address?: string };
  contacts?: Array<{ name?: { formatted_name?: string }; phones?: Array<{ phone?: string; wa_id?: string }> }>;
  reaction?: { message_id?: string; emoji?: string };
  context?: { id?: string };
  interactive?: {
    button_reply?: { title?: string };
    list_reply?: { title?: string };
  };
};

export type MetaWebhookMessage = {
  phoneNumberId: string;
  from: string;
  name?: string | null;
  body: string;
  type?: string | null;
  mediaId?: string | null;
  fileName?: string | null;
  mimeType?: string | null;
  messageId?: string | null;
  contextMessageId?: string | null;
  replyMetadata: MetaReplyMetadata;
};

export type MetaWebhookStatus = {
  opaqueCallbackData?: string;
  phoneNumberId: string;
  messageId: string;
  status: string;
  recipientId?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
};

export function verifyMetaSignature({
  appSecret,
  rawBody,
  signature
}: {
  appSecret?: string | null;
  rawBody: string;
  signature?: string | null;
}) {
  if (!appSecret) return true;
  if (!signature?.startsWith("sha256=")) return false;

  const expected = `sha256=${createHmac("sha256", appSecret)
    .update(rawBody)
    .digest("hex")}`;
  const expectedBuffer = Buffer.from(expected);
  const signatureBuffer = Buffer.from(signature);

  return (
    expectedBuffer.length === signatureBuffer.length &&
    timingSafeEqual(expectedBuffer, signatureBuffer)
  );
}

function readMessageContent(message: MetaTextMessage) {
  if (message.type === "text") {
    return { body: message.text?.body, type: "text" };
  }

  if (message.type === "button") {
    return { body: message.button?.text, type: "button" };
  }

  if (message.type === "interactive") {
    const body =
      message.interactive?.button_reply?.title ??
      message.interactive?.list_reply?.title;

    return { body: body ? `Resposta interativa: ${body}` : "Resposta interativa recebida", type: "interactive" };
  }

  if (message.type === "image") {
    return {
      body: message.image?.caption ? `[Imagem recebida] ${message.image.caption}` : "Imagem recebida",
      type: "image",
      mediaId: message.image?.id ?? null,
      mimeType: message.image?.mime_type ?? null
    };
  }

  if (message.type === "audio") {
    return {
      body: message.audio?.voice ? "Mensagem de voz recebida" : "Audio recebido",
      type: "audio",
      mediaId: message.audio?.id ?? null,
      mimeType: message.audio?.mime_type ?? null
    };
  }

  if (message.type === "document") {
    return {
      body: message.document?.caption
        ? `[Documento recebido] ${message.document.caption}`
        : `Documento recebido${message.document?.filename ? `: ${message.document.filename}` : ""}`,
      type: "document",
      mediaId: message.document?.id ?? null,
      fileName: message.document?.filename ?? null,
      mimeType: message.document?.mime_type ?? null
    };
  }

  if (message.type === "video") {
    return {
      body: message.video?.caption ? `[Video recebido] ${message.video.caption}` : "Video recebido",
      type: "video",
      mediaId: message.video?.id ?? null,
      mimeType: message.video?.mime_type ?? null
    };
  }

  if (message.type === "sticker") {
    return {
      body: message.sticker?.animated ? "Figurinha animada recebida" : "Figurinha recebida",
      type: "sticker",
      mediaId: message.sticker?.id ?? null,
      mimeType: message.sticker?.mime_type ?? null
    };
  }

  if (message.type === "location") {
    const details = [message.location?.name, message.location?.address].filter(Boolean).join(" - ");
    return {
      body: details ? `Localizacao recebida: ${details}` : "Localizacao recebida",
      type: "location"
    };
  }

  if (message.type === "contacts") {
    const contactName = message.contacts?.[0]?.name?.formatted_name;
    return {
      body: contactName ? `Contato recebido: ${contactName}` : "Contato recebido",
      type: "contacts"
    };
  }

  if (message.type === "reaction") {
    return {
      body: message.reaction?.emoji ? `Reacao recebida: ${message.reaction.emoji}` : "Reacao recebida",
      type: "reaction"
    };
  }

  return {
    body: message.text?.body ?? `Mensagem ${message.type ?? "desconhecida"} recebida`,
    type: message.type ?? "unsupported"
  };
}

export function parseMetaWebhookMessages(payload: unknown): MetaWebhookMessage[] {
  const body = payload as
    | {
        entry?: Array<{
          changes?: Array<{
            value?: {
              metadata?: { phone_number_id?: string };
              contacts?: Array<{ wa_id?: string; profile?: { name?: string } }>;
              messages?: MetaTextMessage[];
            };
          }>;
        }>;
      }
    | null;
  const messages: MetaWebhookMessage[] = [];

  for (const entry of body?.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      const phoneNumberId = value?.metadata?.phone_number_id;

      if (!phoneNumberId) continue;

      for (const message of value?.messages ?? []) {
        const from = message.from;
        const content = readMessageContent(message);
        const text = content.body;
        const contact = value.contacts?.find((item) => item.wa_id === from);

        if (!from || !text) continue;

        messages.push({
          phoneNumberId,
          from,
          name: contact?.profile?.name ?? null,
          body: text,
          type: content.type ?? null,
          mediaId: content.mediaId ?? null,
          fileName: content.fileName ?? null,
          mimeType: content.mimeType ?? null,
          messageId: message.id ?? null,
          contextMessageId: message.context?.id ?? null,
          replyMetadata: readMetaReplyMetadata(message)
        });
      }
    }
  }

  return messages;
}

export function parseMetaWebhookStatuses(payload: unknown): MetaWebhookStatus[] {
  const body = payload as
    | {
        entry?: Array<{
          changes?: Array<{
            value?: {
              metadata?: { phone_number_id?: string };
              statuses?: Array<{
                id?: string;
                status?: string;
                recipient_id?: string;
                biz_opaque_callback_data?: string;
                errors?: Array<{ code?: number | string; title?: string; message?: string }>;
              }>;
            };
          }>;
        }>;
      }
    | null;
  const statuses: MetaWebhookStatus[] = [];

  for (const entry of body?.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      const phoneNumberId = value?.metadata?.phone_number_id;

      if (!phoneNumberId) continue;

      for (const status of value?.statuses ?? []) {
        if (!status.id || !status.status) continue;

        const error = status.errors?.[0];
        statuses.push({
          phoneNumberId,
          messageId: status.id,
          status: status.status,
          recipientId: status.recipient_id ?? null,
          ...(typeof status.biz_opaque_callback_data === "string" && status.biz_opaque_callback_data.length <= 512 ? { opaqueCallbackData: status.biz_opaque_callback_data } : {}),
          errorCode: error?.code ? String(error.code) : null,
          errorMessage: error?.message ?? error?.title ?? null
        });
      }
    }
  }

  return statuses;
}

export async function sendMetaTextMessage({
  phoneNumberId,
  accessToken,
  to,
  body,
  contextMessageId,
  signal
}: {
  phoneNumberId: string;
  accessToken: string;
  to: string;
  body: string;
  contextMessageId?: string | null;
  signal?: AbortSignal;
}) {
  requireWriterMode();
  const apiVersion = process.env.META_GRAPH_VERSION || "v20.0";
  const response = await fetch(
    `https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`,
    {
      method: "POST",
      ...(signal ? { signal } : {}),
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(
        buildMetaTextMessagePayload({ to, body, contextMessageId })
      )
    }
  );

  const data = await response.json().catch(() => null);

  if (!response.ok) {
    throw new Error(
      typeof data?.error?.message === "string"
        ? data.error.message
        : "Falha ao enviar mensagem pela Meta."
    );
  }

  return data;
}

export async function sendMetaChatbotMessage({ phoneNumberId, accessToken, payload }: {
  phoneNumberId: string; accessToken: string; payload: object;
}): Promise<{ status: "SENT"; providerMessageId: string } | { status: "FAILED" | "UNKNOWN" }> {
  requireWriterMode();
  const apiVersion = process.env.META_GRAPH_VERSION || "v20.0";
  try {
    const response = await fetch(`https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      return { status: response.status >= 400 && response.status < 500 && response.status !== 408 ? "FAILED" : "UNKNOWN" };
    }
    const providerMessageId = readMetaMessageId(await response.json());
    return providerMessageId ? { status: "SENT", providerMessageId } : { status: "UNKNOWN" };
  } catch {
    return { status: "UNKNOWN" };
  }
}

export function buildMetaTextMessagePayload({
  to,
  body,
  contextMessageId
}: {
  to: string;
  body: string;
  contextMessageId?: string | null;
}) {
  const normalizedContextMessageId = contextMessageId?.trim();

  return {
    messaging_product: "whatsapp",
    to,
    type: "text",
    text: { body },
    ...(normalizedContextMessageId
      ? { context: { message_id: normalizedContextMessageId } }
      : {})
  };
}

export async function uploadMetaMedia({
  phoneNumberId,
  accessToken,
  fileName,
  mimeType,
  bytes,
  signal
}: {
  phoneNumberId: string;
  accessToken: string;
  fileName: string;
  mimeType: string;
  bytes: Buffer;
  signal?: AbortSignal;
}) {
  requireWriterMode();
  const apiVersion = process.env.META_GRAPH_VERSION || "v20.0";
  const formData = new FormData();
  const fileBytes = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength
  ) as ArrayBuffer;
  formData.set("messaging_product", "whatsapp");
  formData.set("type", mimeType);
  formData.set("file", new Blob([fileBytes], { type: mimeType }), fileName);

  const response = await fetch(
    `https://graph.facebook.com/${apiVersion}/${phoneNumberId}/media`,
    {
      method: "POST",
      ...(signal ? { signal } : {}),
      headers: {
        Authorization: `Bearer ${accessToken}`
      },
      body: formData
    }
  );
  const data = await response.json().catch(() => null);
  const mediaId = readMetaMediaUploadId(data);

  if (!response.ok || !mediaId) {
    throw new MetaMediaUploadError(
      readMetaMediaUploadErrorMessage(data, "Falha ao enviar midia para a Meta."),
      {
        status: response.status,
        ...summarizeMetaMediaUploadError(data)
      }
    );
  }

  return { id: mediaId, mediaId };
}

export async function sendMetaImageMessage({
  phoneNumberId,
  accessToken,
  to,
  mediaId,
  caption
}: {
  phoneNumberId: string;
  accessToken: string;
  to: string;
  mediaId: string;
  caption?: string;
}) {
  requireWriterMode();
  const apiVersion = process.env.META_GRAPH_VERSION || "v20.0";
  const response = await fetch(
    `https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to,
        type: "image",
        image: {
          id: mediaId,
          ...(caption ? { caption } : {})
        }
      })
    }
  );
  const data = await response.json().catch(() => null);

  if (!response.ok) {
    throw new Error(
      typeof data?.error?.message === "string"
        ? data.error.message
        : "Falha ao enviar imagem pela Meta."
    );
  }

  return data;
}

export type MetaMediaType = "image" | "audio" | "document" | "video";

export async function sendMetaMediaMessage({
  phoneNumberId,
  accessToken,
  to,
  mediaId,
  mediaType,
  caption,
  fileName,
  contextMessageId,
  signal,
  opaqueCallbackData
}: {
  phoneNumberId: string;
  accessToken: string;
  to: string;
  mediaId: string;
  mediaType: MetaMediaType;
  caption?: string;
  fileName?: string;
  contextMessageId?: string | null;
  signal?: AbortSignal;
  opaqueCallbackData?: string;
}) {
  requireWriterMode();
  const apiVersion = process.env.META_GRAPH_VERSION || "v20.0";
  const mediaPayload =
    mediaType === "document"
      ? { id: mediaId, ...(caption ? { caption } : {}), ...(fileName ? { filename: fileName } : {}) }
      : mediaType === "image" || mediaType === "video"
        ? { id: mediaId, ...(caption ? { caption } : {}) }
        : { id: mediaId };

  const response = await fetch(
    `https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`,
    {
      method: "POST",
      ...(signal ? { signal } : {}),
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to,
        type: mediaType,
        [mediaType]: mediaPayload,
        ...(opaqueCallbackData ? { biz_opaque_callback_data: opaqueCallbackData } : {}),
        ...(contextMessageId ? { context: { message_id: contextMessageId } } : {})
      })
    }
  );
  const data = await response.json().catch(() => null);

  if (!response.ok) {
    throw new Error(
      typeof data?.error?.message === "string"
        ? data.error.message
        : "Falha ao enviar midia pela Meta."
    );
  }

  return data;
}

export type MetaTemplateHeaderMedia = {
  type: "image";
  mediaId: string;
};

type MetaTemplateSendComponent =
  | {
      type: "header";
      parameters: Array<{
        type: "image";
        image: { id: string } | { link: string };
      }>;
    }
  | {
      type: "body";
      parameters: Array<{
        type: "text";
        text: string;
      }>;
    }
  | {
      type: "button";
      sub_type: "quick_reply" | "url";
      index: string;
      parameters: Array<
        | {
            type: "payload";
            payload: string;
          }
        | {
            type: "text";
            text: string;
          }
      >;
    };

function countTemplateVariables(text?: string | null) {
  return extractMetaTemplateVariables(text).length;
}

export function normalizeButtonPayload(value: string | null | undefined, index: number) {
  const normalized = (value || `BOTAO_${index + 1}`)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");

  return normalized || `BOTAO_${index + 1}`;
}

function readMetaErrorMessage(data: unknown, fallback: string) {
  const error = data as
    | {
        error?: {
          message?: string;
          code?: string | number;
          error_subcode?: string | number;
          error_data?: { details?: string };
        };
      }
    | null;

  const message = error?.error?.message ?? error?.error?.error_data?.details;
  if (!message) return fallback;

  const code = error?.error?.code ? ` (#${error.error.code})` : "";
  const subcode = error?.error?.error_subcode
    ? ` subcode ${error.error.error_subcode}`
    : "";

  return `Falha ao enviar template pela Meta${code}${subcode}: ${message}`;
}

function maskMetaDestination(value: string) {
  const digits = value.replace(/\D/g, "");
  if (digits.length <= 4) {
    return "****";
  }

  return `***${digits.slice(-4)}`;
}

function summarizeMetaError(data: unknown) {
  const metaError = (data as
    | {
        error?: {
          code?: string | number;
          error_subcode?: string | number;
          type?: string;
        };
      }
    | null)?.error;

  return {
    metaErrorCode: metaError?.code ? String(metaError.code) : null,
    metaErrorSubcode: metaError?.error_subcode ? String(metaError.error_subcode) : null,
    metaErrorType: metaError?.type ?? null
  };
}

function readMetaMediaUploadId(data: unknown) {
  const id = (data as { id?: unknown } | null)?.id;
  return typeof id === "string" && id.trim() ? id.trim() : null;
}

function readMetaMediaUploadErrorMessage(data: unknown, fallback: string) {
  const error = data as
    | {
        error?: {
          message?: string;
          error_data?: { details?: string };
        };
      }
    | null;

  return error?.error?.message ?? error?.error?.error_data?.details ?? fallback;
}

function summarizeMetaMediaUploadError(data: unknown) {
  const metaError = (data as
    | {
        error?: {
          code?: string | number;
          error_subcode?: string | number;
          type?: string;
          fbtrace_id?: string;
        };
      }
    | null)?.error;

  return {
    metaErrorCode: metaError?.code ? String(metaError.code) : null,
    metaErrorSubcode: metaError?.error_subcode ? String(metaError.error_subcode) : null,
    metaErrorType: metaError?.type ?? null,
    fbtraceId: metaError?.fbtrace_id ?? null
  };
}

export class MetaMediaUploadError extends Error {
  readonly stage = "meta_media_upload";
  readonly status: number | null;
  readonly metaErrorCode: string | null;
  readonly metaErrorSubcode: string | null;
  readonly metaErrorType: string | null;
  readonly fbtraceId: string | null;

  constructor(
    message: string,
    context: {
      status?: number;
      metaErrorCode?: string | null;
      metaErrorSubcode?: string | null;
      metaErrorType?: string | null;
      fbtraceId?: string | null;
    } = {}
  ) {
    super(message);
    this.name = "MetaMediaUploadError";
    this.status = context.status ?? null;
    this.metaErrorCode = context.metaErrorCode ?? null;
    this.metaErrorSubcode = context.metaErrorSubcode ?? null;
    this.metaErrorType = context.metaErrorType ?? null;
    this.fbtraceId = context.fbtraceId ?? null;
  }
}

function summarizeMetaTemplateSendResponse(data: unknown) {
  const response = data as { messages?: Array<{ id?: string }> } | null;

  return {
    messageCount: response?.messages?.length ?? 0,
    hasMessageId: Boolean(response?.messages?.[0]?.id)
  };
}

export async function getMetaApprovedTemplates({
  wabaId,
  accessToken
}: {
  wabaId: string;
  accessToken: string;
}) {
  const apiVersion = process.env.META_GRAPH_VERSION || "v20.0";
  const response = await fetch(
    `https://graph.facebook.com/${apiVersion}/${wabaId}/message_templates?fields=id,name,status,category,language,components&limit=100`,
    {
      headers: { Authorization: `Bearer ${accessToken}` }
    }
  );
  const data = await response.json().catch(() => null);

  if (!response.ok) {
    throw new Error(
      typeof data?.error?.message === "string"
        ? data.error.message
        : "Falha ao buscar templates da Meta."
    );
  }

  const templates = (data?.data ?? []) as MetaTemplate[];
  return templates.filter((template) => template.status === "APPROVED");
}

export async function sendMetaTemplateMessage({
  phoneNumberId,
  accessToken,
  to,
  name,
  language,
  variables,
  template,
  headerMedia,
  headerImageUrl,
  buttonPayloads,
  urlButtonVariables,
  signal,
  quiet = false
}: {
  phoneNumberId: string;
  accessToken: string;
  to: string;
  name: string;
  language: string;
  variables: string[];
  template?: MetaTemplate | null;
  headerMedia?: MetaTemplateHeaderMedia | null;
  headerImageUrl?: string | null;
  buttonPayloads?: string[];
  urlButtonVariables?: string[];
  signal?: AbortSignal;
  quiet?: boolean;
}) {
  requireWriterMode();
  const apiVersion = process.env.META_GRAPH_VERSION || "v20.0";
  const templateComponents = template?.components ?? [];
  const header = templateComponents.find((component) => component.type === "HEADER");
  const body = templateComponents.find((component) => component.type === "BODY");
  const buttons = templateComponents.find((component) => component.type === "BUTTONS")?.buttons ?? [];
  const hasHeaderImage = header?.format === "IMAGE";
  const bodyVariableCount = countTemplateVariables(body?.text);
  const components: MetaTemplateSendComponent[] = [];

  if (hasHeaderImage) {
    if (headerMedia) {
      components.push({
        type: "header",
        parameters: [
          {
            type: "image",
            image: { id: headerMedia.mediaId }
          }
        ]
      });
    } else if (!headerImageUrl) {
      throw new Error(
        `O template ${name} possui imagem no cabecalho. Configure uma URL HTTPS publica em WHATSAPP_TEMPLATE_HEADER_IMAGE_URL_${name
          .toUpperCase()
          .replace(/[^A-Z0-9]+/g, "_")} ou WHATSAPP_TEMPLATE_HEADER_IMAGE_URL.`
      );
    } else if (!/^https:\/\//i.test(headerImageUrl)) {
      throw new Error("A imagem do cabecalho do template precisa ser uma URL publica HTTPS.");
    } else {
      components.push({
        type: "header",
        parameters: [
          {
            type: "image",
            image: { link: headerImageUrl }
          }
        ]
      });
    }
  }

  if (bodyVariableCount > 0) {
    components.push({
      type: "body",
      parameters: variables.slice(0, bodyVariableCount).map((value) => ({
        type: "text",
        text: value
      }))
    });
  }

  buttons.forEach((button, index) => {
    const buttonType = button.type?.toUpperCase();
    if (buttonType === "QUICK_REPLY") {
      components.push({
        type: "button",
        sub_type: "quick_reply",
        index: String(index),
        parameters: [
          {
            type: "payload",
            payload: buttonPayloads?.[index] ?? normalizeButtonPayload(button.text, index)
          }
        ]
      });
      return;
    }

    if (buttonType === "URL" && countTemplateVariables(button.url) > 0) {
      const urlVariable = urlButtonVariables?.[index]?.trim();
      if (!urlVariable) {
        throw new Error(`Preencha a variavel do botao URL do template ${name}.`);
      }

      components.push({
        type: "button",
        sub_type: "url",
        index: String(index),
        parameters: [
          {
            type: "text",
            text: urlVariable
          }
        ]
      });
    }
  });

  const payload = {
    messaging_product: "whatsapp",
    to,
    type: "template",
    template: {
      name,
      language: { code: language },
      ...(components.length ? { components } : {})
    }
  };

  const requestStartedAt = Date.now();

  if (!quiet) safeLogInfo("template-send", "sending Meta template message", {
    operation: "send-template-message",
    templateName: name,
    language,
    componentTypes: components.map((component) => component.type),
    hasHeader: hasHeaderImage,
    headerMediaMode: headerMedia ? "id" : headerImageUrl ? "link" : "none",
    hasBodyParameters: bodyVariableCount > 0,
    hasButtons: buttons.length > 0,
    destinationMasked: maskMetaDestination(to)
  });

  const response = await fetch(
    `https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`,
    {
      method: "POST",
      ...(signal ? { signal } : {}),
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    }
  );
  const data = await response.json().catch(() => null);

  if (!quiet) safeLogInfo("template-send", "Meta template response received", {
    operation: "send-template-message",
    templateName: name,
    language,
    responseStatus: response.status,
    responseOk: response.ok,
    durationMs: Date.now() - requestStartedAt,
    ...summarizeMetaTemplateSendResponse(data),
    ...summarizeMetaError(data)
  });

  if (!response.ok) {
    if (!quiet) safeLogError("template-send", new Error("meta-template-send-failed"), {
      operation: "send-template-message",
      templateName: name,
      language,
      responseStatus: response.status,
      responseOk: response.ok,
      durationMs: Date.now() - requestStartedAt,
      ...summarizeMetaError(data)
    });
    throw new Error(readMetaErrorMessage(data, "Falha ao enviar template pela Meta."));
  }

  return data;
}

export function readMetaMessageId(response: unknown) {
  const data = response as { messages?: Array<{ id?: string }> } | null;
  return data?.messages?.[0]?.id ?? null;
}
