import {
  readMetaMessageId,
  sendMetaTemplateMessage,
  uploadMetaMedia,
  type MetaTemplateHeaderMedia,
  type MetaTemplate
} from "@/lib/meta-whatsapp";
import {
  getConversationIntegration,
  saveOutboundMessage
} from "@/lib/conversation-message.service";
import { prisma } from "@/lib/db";
import { findMediaAssetById } from "@/lib/media-asset-repository";
import {
  extractMetaTemplateVariables,
  normalizeMetaTemplate,
  type MetaTemplateComponent
} from "@/lib/meta-template-normalizer";
import {
  findMetaTemplateByIdentity,
  listMetaTemplatesByWaba
} from "@/lib/meta-template-repository";
import {
  deserializeMetaTemplate,
  type MetaTemplateLibraryEntry
} from "@/lib/meta-template-service";
import { digitsOnlyPhone } from "@/lib/phone-normalization.service";
import { BootstrapBlocked, analyzeOpenCreditBootstrapTemplate, bootstrapPhone, bootstrapTemplateFingerprint, resolveBootstrapVariables,
  validBootstrapMediaAsset, type BootstrapMediaBinding, type BootstrapVariableMapping } from "./opencredit-whatsapp-policy";
import { withCltHumanSend } from "./chatbot-clt-outbound-policy";
import { authorityFingerprint } from "./conversation-authority-contract";
import { createHash } from "node:crypto";
import type { MediaAsset } from "@prisma/client";
import { validateTemplateHeaderMedia } from "./template-media-storage-validation";
import {
  readTemplateMedia,
  TEMPLATE_IMAGE_MIME_TYPES,
  TemplateMediaStorageError
} from "@/lib/template-media-storage";

export function extractBodyText(template: MetaTemplate) {
  return normalizeMetaTemplate(template).body.text;
}

export function extractTemplateButtons(template: MetaTemplate) {
  return (
    template.components
      ?.find((component) => component.type === "BUTTONS")
      ?.buttons?.map((button) => ({
        type: button.type ?? "BUTTON",
        text: button.text ?? "",
        url: button.url ?? null,
        phoneNumber: button.phone_number ?? null
      }))
      .filter((button) => button.text) ?? []
  );
}

export function templateHasHeaderImage(template: MetaTemplate) {
  return normalizeMetaTemplate(template).header.format === "IMAGE";
}

function normalizeTemplateEnvName(templateName: string) {
  return templateName
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function getPublicBaseUrl() {
  const configured =
    process.env.NEXT_PUBLIC_APP_URL?.trim() ||
    process.env.APP_URL?.trim() ||
    process.env.PUBLIC_APP_URL?.trim();

  if (configured) return configured.replace(/\/+$/g, "");

  const railwayDomain = process.env.RAILWAY_PUBLIC_DOMAIN?.trim();
  if (railwayDomain) return `https://${railwayDomain.replace(/^https?:\/\//i, "").replace(/\/+$/g, "")}`;

  if (process.env.NODE_ENV === "production") {
    return "https://crm-ai-base-production.up.railway.app";
  }

  return null;
}

function getBundledTemplateHeaderImageUrl(templateName: string) {
  const bundledImages: Record<string, string> = {
    INSS_UTILIDADE_01: "inss_utilidade_01.jpg",
    FGTS_UTILIDADE: "fgts_utilidade.jpg",
    CLTCOMIMAGEM: "cltcomimagem.jpg"
  };
  const fileName = bundledImages[normalizeTemplateEnvName(templateName)];
  if (!fileName) return null;

  const baseUrl = getPublicBaseUrl();
  if (!baseUrl?.startsWith("https://")) return null;

  return `${baseUrl}/templates/${fileName}`;
}

export function resolveTemplateHeaderImageUrl(template: MetaTemplate) {
  if (!templateHasHeaderImage(template)) return null;

  const specificKey = `WHATSAPP_TEMPLATE_HEADER_IMAGE_URL_${normalizeTemplateEnvName(
    template.name
  )}`;
  const url =
    process.env[specificKey]?.trim() ??
    process.env.WHATSAPP_TEMPLATE_HEADER_IMAGE_URL?.trim() ??
    getBundledTemplateHeaderImageUrl(template.name) ??
    "";

  if (!url) {
    throw new Error(
      `O template ${template.name} possui imagem no cabecalho. Configure ${specificKey} com uma URL publica HTTPS da imagem.`
    );
  }

  if (!/^https:\/\//i.test(url)) {
    throw new Error(`A variavel ${specificKey} precisa conter uma URL publica HTTPS.`);
  }

  return url;
}

export function extractVariableCount(text: string) {
  return extractMetaTemplateVariables(text).length;
}

export function renderTemplateBody(template: MetaTemplate, variables: string[]) {
  return extractBodyText(template).replace(/\{\{(\d+)\}\}/g, (_, index) => {
    return variables[Number(index) - 1] ?? "";
  });
}

export function renderTemplateHistoryBody({
  template,
  variables
}: {
  template: MetaTemplate;
  variables: string[];
}) {
  const body = renderTemplateBody(template, variables).trim();
  const buttons = extractTemplateButtons(template);
  const buttonLines = buttons.map((button) => `Botao: ${button.text}`);
  const headerLine = templateHasHeaderImage(template) ? "[Imagem no cabecalho]" : "";

  return [
    "[Template enviado]",
    headerLine,
    body || `[Template: ${template.name}]`,
    buttonLines.length ? buttonLines.join("\n") : ""
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function mapApprovedTemplate(template: MetaTemplate) {
  const normalized = normalizeMetaTemplate(template);

  return {
    id: normalized.metaId ?? normalized.name,
    name: normalized.name,
    category: normalized.category,
    language: normalized.language,
    status: normalized.status,
    preview: normalized.body.text,
    variableCount: normalized.bodyVariableCount,
    headerFormat: normalized.header.format,
    hasHeaderImage: normalized.header.format === "IMAGE",
    buttons: extractTemplateButtons(template)
  };
}

async function mapApprovedTemplateForUi({
  companyId,
  localTemplate
}: {
  companyId: string;
  localTemplate: MetaTemplateLibraryEntry;
}) {
  const template = mapLocalTemplateToMetaTemplate(localTemplate);
  if (!template) return null;

  let headerImageUrl: string | null = null;
  if (templateHasHeaderImage(template)) {
    try {
      headerImageUrl = await resolveLocalTemplateHeaderImageUrl({
        companyId,
        localTemplate,
        template
      });
    } catch {
      headerImageUrl = null;
    }
  }

  return {
    ...mapApprovedTemplate(template),
    headerImageUrl
  };
}

function isMetaTemplateComponent(value: unknown): value is MetaTemplateComponent {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mapLocalTemplateToMetaTemplate(template: MetaTemplateLibraryEntry): MetaTemplate | null {
  if (!Array.isArray(template.components)) return null;

  const components = template.components.filter(isMetaTemplateComponent);
  if (!components.length) return null;

  return {
    id: template.metaTemplateId ?? template.id,
    name: template.name,
    status: template.metaStatus ?? "",
    category: template.category ?? "",
    language: template.language,
    components
  } satisfies MetaTemplate;
}

function isUsableLocalTemplate(template: MetaTemplateLibraryEntry) {
  return (
    template.isActive &&
    template.metaStatus === "APPROVED" &&
    template.operationalStatus === "READY"
  );
}

export async function resolveLocalTemplateHeaderImageUrl({
  companyId,
  localTemplate,
  template
}: {
  companyId: string;
  localTemplate: MetaTemplateLibraryEntry;
  template: MetaTemplate;
}) {
  if (!templateHasHeaderImage(template)) return null;

  if (!localTemplate.defaultHeaderMediaAssetId) {
    return resolveTemplateHeaderImageUrl(template);
  }

  const mediaAsset = await findMediaAssetById(
    companyId,
    localTemplate.defaultHeaderMediaAssetId
  );

  if (!mediaAsset) {
    throw new Error("Midia padrao do template nao encontrada.");
  }

  if (mediaAsset.companyId !== companyId) {
    throw new Error("Midia padrao do template nao pertence a empresa.");
  }

  const publicUrl = mediaAsset.publicUrl?.trim();
  if (!publicUrl) {
    throw new Error("Midia padrao do template sem URL publica.");
  }

  if (!/^https:\/\//i.test(publicUrl)) {
    throw new Error("Midia padrao do template precisa conter uma URL publica HTTPS.");
  }

  return publicUrl;
}

type ResolvedTemplateHeaderImageMedia = {
  headerMedia: MetaTemplateHeaderMedia | null;
  historyMediaUrl: string | null;
  mimeType: string | null;
};
type PreparedBootstrapMedia = { asset: MediaAsset; stored: import("./template-media-storage").ReadTemplateMediaResult; binding: BootstrapMediaBinding };
/** Read-only storage validation. No Meta upload and no MediaAsset status mutation. */
export async function prepareOpenCreditTemplateMedia(companyId: string, localTemplate: MetaTemplateLibraryEntry, template: MetaTemplate): Promise<PreparedBootstrapMedia | null> {
  try {
    if (!templateHasHeaderImage(template)) return null;
    if (localTemplate.companyId !== companyId) throw Error("MEDIA_NOT_READY");
    if (!localTemplate.defaultHeaderMediaAssetId) throw Error("MEDIA_REQUIRED");
    const asset = await findMediaAssetById(companyId, localTemplate.defaultHeaderMediaAssetId);
    if (!validBootstrapMediaAsset(asset, companyId)) throw Error("MEDIA_NOT_READY");
    const stored = await readTemplateMedia({ storageProvider: asset!.storageProvider, storageKey: asset!.storageKey, mimeType: asset!.mimeType, fileName: asset!.fileName });
    const checked = validateTemplateHeaderMedia({ bytes: stored.bytes, mimeType: stored.mimeType, fileName: stored.fileName });
    const checksum = createHash("sha256").update(stored.bytes).digest("hex");
    if (stored.sizeBytes !== asset!.sizeBytes || stored.bytes.length !== asset!.sizeBytes || checked.storedMedia.mimeType !== asset!.mimeType
      || asset!.checksum && asset!.checksum !== checksum) throw Error("MEDIA_NOT_READY");
    const binding = { assetId: asset!.id, fingerprint: authorityFingerprint({ assetId: asset!.id, companyId, status: asset!.status,
      type: asset!.type, mimeType: asset!.mimeType, sizeBytes: asset!.sizeBytes, storageProvider: asset!.storageProvider,
      storageKey: asset!.storageKey, publicUrl: asset!.publicUrl, updatedAt: asset!.updatedAt.toISOString(), checksum }) };
    return { asset: asset!, stored, binding };
  } catch { throw new BootstrapBlocked("TEMPLATE_UNAVAILABLE"); }
}

function isSupportedTemplateImageMimeType(mimeType: string) {
  return (TEMPLATE_IMAGE_MIME_TYPES as readonly string[]).includes(mimeType);
}

function assertUsableHeaderImageMediaAsset(
  mediaAsset: Awaited<ReturnType<typeof findMediaAssetById>>
): asserts mediaAsset is NonNullable<Awaited<ReturnType<typeof findMediaAssetById>>> {
  if (!mediaAsset) {
    throw new Error("Midia padrao do template nao encontrada.");
  }

  if (mediaAsset.status !== "READY") {
    throw new Error("Midia padrao do template nao esta pronta para envio.");
  }

  if (mediaAsset.type !== "TEMPLATE_HEADER_IMAGE") {
    throw new Error("Midia padrao do template nao e uma imagem de cabecalho.");
  }

  if (!isSupportedTemplateImageMimeType(mediaAsset.mimeType)) {
    throw new Error("Formato da midia padrao do template nao suportado para envio.");
  }

  if (!mediaAsset.storageProvider?.trim() || !mediaAsset.storageKey?.trim()) {
    throw new Error("Midia padrao do template sem armazenamento recuperavel.");
  }
}

function assertReadableHeaderImageMedia({
  bytes,
  mimeType,
  sizeBytes
}: {
  bytes: Buffer;
  mimeType: string;
  sizeBytes: number;
}) {
  if (bytes.byteLength === 0 || sizeBytes === 0) {
    throw new TemplateMediaStorageError(
      "STORAGE_EMPTY_FILE",
      "Midia padrao do template esta vazia."
    );
  }

  if (bytes.byteLength !== sizeBytes) {
    throw new TemplateMediaStorageError(
      "STORAGE_READ_FAILED",
      "Tamanho da midia padrao do template incoerente."
    );
  }

  if (!isSupportedTemplateImageMimeType(mimeType)) {
    throw new TemplateMediaStorageError(
      "UNSUPPORTED_MIME_TYPE",
      "Formato da midia padrao do template nao suportado para envio."
    );
  }
}

export async function resolveAndUploadLocalTemplateHeaderImageMedia({
  companyId,
  phoneNumberId,
  accessToken,
  localTemplate,
  template,
  preparedMedia,
  signal
}: {
  companyId: string;
  phoneNumberId: string;
  accessToken: string;
  localTemplate: MetaTemplateLibraryEntry;
  template: MetaTemplate;
  preparedMedia?: PreparedBootstrapMedia | null;
  signal?: AbortSignal;
}): Promise<ResolvedTemplateHeaderImageMedia> {
  if (!templateHasHeaderImage(template)) {
    return {
      headerMedia: null,
      historyMediaUrl: null,
      mimeType: null
    };
  }

  if (!localTemplate.defaultHeaderMediaAssetId) {
    throw new Error("Template com imagem no cabecalho sem midia padrao configurada.");
  }

  const mediaAsset = preparedMedia?.asset ?? await findMediaAssetById(
    companyId,
    localTemplate.defaultHeaderMediaAssetId
  );
  if (preparedMedia && preparedMedia.asset.id !== localTemplate.defaultHeaderMediaAssetId) throw new BootstrapBlocked("TEMPLATE_UNAVAILABLE");

  assertUsableHeaderImageMediaAsset(mediaAsset);

  if (mediaAsset.companyId !== companyId) {
    throw new Error("Midia padrao do template nao pertence a empresa.");
  }

  const storedMedia = preparedMedia?.stored ?? await readTemplateMedia({
    storageProvider: mediaAsset.storageProvider,
    storageKey: mediaAsset.storageKey,
    mimeType: mediaAsset.mimeType,
    fileName: mediaAsset.fileName
  });

  assertReadableHeaderImageMedia(storedMedia);

  const uploaded = await uploadMetaMedia({
    phoneNumberId,
    accessToken,
    fileName: storedMedia.fileName,
    mimeType: storedMedia.mimeType,
    bytes: storedMedia.bytes,
    ...(signal ? { signal } : {})
  });

  return {
    headerMedia: {
      type: "image",
      mediaId: uploaded.mediaId
    },
    historyMediaUrl: mediaAsset.publicUrl?.trim() || null,
    mimeType: storedMedia.mimeType
  };
}

export async function findReadyLocalMetaTemplate({
  companyId,
  wabaId,
  templateName,
  language
}: {
  companyId: string;
  wabaId: string;
  templateName: string;
  language: string;
}) {
  const localTemplateRecord = await findMetaTemplateByIdentity(
    companyId,
    wabaId,
    templateName,
    language
  );
  const localTemplate = localTemplateRecord
    ? deserializeMetaTemplate(localTemplateRecord)
    : null;
  const template = localTemplate ? mapLocalTemplateToMetaTemplate(localTemplate) : null;

  if (!localTemplate || !isUsableLocalTemplate(localTemplate) || !template) {
    return null;
  }

  return { localTemplate, template };
}
export async function findReadyOpenCreditBootstrapTemplate(input: Parameters<typeof findReadyLocalMetaTemplate>[0]) {
  const context = await findReadyLocalMetaTemplate(input);
  if (!context) return null;
  const preparedMedia = await prepareOpenCreditTemplateMedia(input.companyId, context.localTemplate, context.template);
  return { ...context, media: preparedMedia?.binding ?? null };
}

export async function getApprovedTemplatesForConversation({
  conversationId,
  companyId
}: {
  conversationId: string;
  companyId: string;
}) {
  const { channel } = await getConversationIntegration({ conversationId, companyId });
  if (!channel.wabaId) throw new Error("Canal Meta sem WABA ID.");

  const templates = await listMetaTemplatesByWaba(companyId, channel.wabaId, {
    isActive: true,
    metaStatus: "APPROVED",
    operationalStatus: "READY"
  });

  const localTemplates = templates
    .map(deserializeMetaTemplate)
    .filter(isUsableLocalTemplate);

  const mapped = await Promise.all(
    localTemplates.map((localTemplate) =>
      mapApprovedTemplateForUi({ companyId, localTemplate })
    )
  );

  return mapped.filter((template): template is NonNullable<typeof template> => template !== null);
}

export async function getApprovedTemplatesForChannel({
  channelId,
  companyId
}: {
  channelId: string;
  companyId: string;
}) {
  const channel = await prisma.channel.findFirst({
    where: {
      id: channelId,
      companyId,
      type: "whatsapp",
      provider: "meta",
      status: { in: ["ACTIVE", "CONNECTED"] }
    }
  });

  if (!channel) throw new Error("Canal Meta nao encontrado.");
  if (!channel.wabaId) throw new Error("Canal Meta sem WABA ID.");

  const templates = await listMetaTemplatesByWaba(companyId, channel.wabaId, {
    isActive: true,
    metaStatus: "APPROVED",
    operationalStatus: "READY"
  });

  const localTemplates = templates
    .map(deserializeMetaTemplate)
    .filter(isUsableLocalTemplate);

  const mapped = await Promise.all(
    localTemplates.map((localTemplate) =>
      mapApprovedTemplateForUi({ companyId, localTemplate })
    )
  );

  return mapped.filter((template): template is NonNullable<typeof template> => template !== null);
}

export async function sendConversationTemplate({
  compactResponse = false,
  conversationId,
  companyId,
  userId,
  templateName,
  language,
  variables,
  automation = false,
  variableMapping = null,
  signal,
  dispatchGuard,
  onProviderAccepted,
  beforeMessageGuard
}: {
  compactResponse?: boolean;
  conversationId: string;
  companyId: string;
  userId: string;
  templateName: string;
  language: string;
  variables: string[];
  automation?: boolean;
  variableMapping?: BootstrapVariableMapping;
  signal?: AbortSignal;
  dispatchGuard?: (context: { channelId: string; phoneNumberId: string; wabaId: string; destination: string; templateFingerprint: string }) => Promise<void>;
  onProviderAccepted?: (id: string) => void;
  beforeMessageGuard?: () => Promise<void>;
}) {
  const { conversation, channel } = await getConversationIntegration({
    conversationId,
    companyId
  });
  if (!channel.wabaId) throw new Error("Canal Meta sem WABA ID.");
  if (!channel.phoneNumberId || !channel.accessToken) {
    throw new Error("Canal Meta sem Phone Number ID ou token.");
  }

  const localTemplateContext = await findReadyLocalMetaTemplate({
    companyId,
    templateName,
    wabaId: channel.wabaId,
    language
  });

  if (!localTemplateContext) {
    throw new Error("Template aprovado nao encontrado.");
  }
  const { localTemplate, template } = localTemplateContext;

  const preparedMedia = automation ? await prepareOpenCreditTemplateMedia(companyId, localTemplate, template) : null;
  const binding = { mapping: variableMapping, variables, media: preparedMedia?.binding ?? null };
  if (automation && (!dispatchGuard || !beforeMessageGuard || !analyzeOpenCreditBootstrapTemplate(template, localTemplate, variableMapping, binding.media).eligible)) throw new BootstrapBlocked("TEMPLATE_UNAVAILABLE");
  if (automation && JSON.stringify(resolveBootstrapVariables(conversation.contact.name, variableMapping)) !== JSON.stringify(variables)) throw new BootstrapBlocked("IDENTITY_UNAVAILABLE");
  const destination = automation ? bootstrapPhone({ ...conversation.contact, archivedAt: conversation.contact.archivedAt })
    : digitsOnlyPhone(conversation.contact.phone);
  if (!destination) throw new Error("BOOTSTRAP_IDENTITY_UNAVAILABLE");

  const requiredVariables = extractVariableCount(extractBodyText(template));
  const cleanVariables = variables.map((value) => value.trim());

  if (cleanVariables.length < requiredVariables || cleanVariables.some((value) => !value)) {
    throw new Error("Preencha todas as variaveis obrigatorias do template.");
  }

  await dispatchGuard?.({ channelId: channel.id, phoneNumberId: channel.phoneNumberId, wabaId: channel.wabaId,
    destination, templateFingerprint: bootstrapTemplateFingerprint(template, channel.wabaId, automation ? binding : undefined) });

  const headerImage = await resolveAndUploadLocalTemplateHeaderImageMedia({
    companyId,
    phoneNumberId: channel.phoneNumberId,
    accessToken: channel.accessToken,
    localTemplate,
    template,
    ...(automation ? { preparedMedia, signal } : {})
  });
  await beforeMessageGuard?.();
  const send = () => sendMetaTemplateMessage({
    phoneNumberId: channel.phoneNumberId!,
    accessToken: channel.accessToken!,
    to: destination,
    name: templateName,
    language,
    variables: cleanVariables,
    template,
    headerMedia: headerImage.headerMedia,
    ...(automation ? { quiet: true } : {}),
    ...(signal ? { signal } : {})
  });
  const metaResponse = automation ? await send() : await withCltHumanSend(prisma, { companyId, channelId: channel.id,
    conversationId }, userId, send);
  const providerMessageId = readMetaMessageId(metaResponse);
  if (automation && !providerMessageId) throw new Error("BOOTSTRAP_OUTCOME_UNKNOWN");
  if (providerMessageId) onProviderAccepted?.(providerMessageId);
  const historyBody = renderTemplateHistoryBody({
    template,
    variables: cleanVariables
  });
  const buttons = extractTemplateButtons(template);

  return saveOutboundMessage({
    compactResponse,
    conversationId,
    userId,
    body: historyBody,
    type: "template",
    mediaUrl: headerImage.historyMediaUrl,
    mimeType: headerImage.mimeType,
    templateName,
    templateLanguage: language,
    templateVariables: JSON.stringify({
      variables: cleanVariables,
      buttons
    }),
    providerMessageId,
    ...(automation ? { senderType: "automation", assignAgent: false } : {})
  });
}

/** V2 capability list; mapping is still an explicit administrator choice at save/send. */
export async function getApprovedBootstrapTemplatesForChannel(input: { channelId: string; companyId: string }) {
  const channel = await prisma.channel.findFirst({ where: { id: input.channelId, companyId: input.companyId,
    type: "whatsapp", provider: "meta", status: { in: ["ACTIVE", "CONNECTED"] } }, select: { wabaId: true } });
  if (!channel?.wabaId) return [];
  const records = await listMetaTemplatesByWaba(input.companyId, channel.wabaId, {
    isActive: true, metaStatus: "APPROVED",
  });
  const result: import("./opencredit-whatsapp-config.service").BootstrapTemplateChoice[] = [];
  const rows = records.slice(0, 200).map(deserializeMetaTemplate);
  // Bound storage reads and memory: at most four image buffers concurrently.
  for (let start = 0; start < rows.length; start += 4) result.push(...await Promise.all(rows.slice(start, start + 4).map(async local => {
    const template = mapLocalTemplateToMetaTemplate(local);
    const invalid = { name: local.name, language: local.language, eligible: false, reason: "UNSUPPORTED_COMPONENT" as const,
      requiresImage: false, mediaReady: false, bodyVariables: [], supportedVariableMappings: [] };
    if (!template) return invalid;
    let n: ReturnType<typeof normalizeMetaTemplate>; try { n = normalizeMetaTemplate(template); } catch { return invalid; }
    const mapping = n.body.variables.length === 1 && n.body.variables[0] === 1 ? "CONTACT_NAME" : templateHasHeaderImage(template) ? "NONE" : null;
    let media: BootstrapMediaBinding | null = null;
    if (local.operationalStatus === "READY" && templateHasHeaderImage(template)) {
      try { media = (await prepareOpenCreditTemplateMedia(input.companyId, local, template))?.binding ?? null; } catch {}
    }
    return { name: local.name, language: local.language, mediaReady: !templateHasHeaderImage(template) || !!media, ...analyzeOpenCreditBootstrapTemplate(template, local, mapping, media) };
  })));
  return result;
}
