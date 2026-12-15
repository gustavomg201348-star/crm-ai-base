import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AttendanceMobileHeader } from "./AttendanceMobileHeader";
import { AttendanceTimeline, type AttendanceTimelineStatus } from "./AttendanceTimeline";
import type { ConversationMessageRow } from "./attendance-message";

Object.assign(globalThis, { React });

const loaded: AttendanceTimelineStatus = {
  ready: true,
  hasOlder: false,
  rebuilding: false,
  denied: false,
  busy: null,
  error: null
};

const base: ConversationMessageRow = {
  id: "ordinary",
  direction: "inbound",
  body: "Mensagem de teste",
  createdAt: "2026-12-03T12:00:00.000Z"
};

const skip = () => {};

function render(messages?: ConversationMessageRow[], status: AttendanceTimelineStatus = loaded) {
  return renderToStaticMarkup(React.createElement(AttendanceTimeline, {
    viewport: null,
    onTimelineScroll: skip,
    messages,
    contactName: "Contato sintético",
    messageHistory: status,
    onRetryMessages: skip,
    onLoadOlderMessages: skip,
    retryingMessageId: null,
    selectReplyMessage: skip,
    retryFailedTextMessage: async () => {}
  }));
}

test("keeps the timeline scroll anchors as direct children and ordered by the provided history", () => {
  const html = render([
    base,
    { ...base, id: "new", createdAt: "2026-12-04T12:00:00.000Z" }
  ], { ...loaded, hasOlder: true, busy: "older" });

  assert.match(html, /disabled=""[^>]*>Carregando mensagens anteriores/);
  assert.match(html, /<\/div><div data-message-id="ordinary"[^]*<\/div><div data-message-id="new"/);
  assert.doesNotMatch(html, /Escolha uma conversa/);
});

test("distinguishes an empty selection, a loading history and a retry without dropping its rows", () => {
  assert.match(render(), /Escolha uma conversa/);
  assert.match(render([], { ...loaded, ready: false }), /Carregando mensagens/);
  assert.match(render([]), /Nenhuma mensagem/);
  assert.match(render([], { ...loaded, denied: true }), /Histórico indisponível/);
  const retry = render([base], { ...loaded, error: "older" });
  assert.match(retry, /Tentar carregar mensagens novamente/);
  assert.match(retry, /data-message-id="ordinary"/);
});

test("preserves the reply identity, media player and manually retryable failures", () => {
  const html = render([
    { ...base, providerMessageId: "provider-original" },
    { ...base, id: "audio", type: "audio", mediaId: "fake-media", direction: "outbound",
      replyTo: { id: base.id, providerMessageId: "provider-original", direction: "inbound", type: "text", body: base.body, fileName: null } },
    { ...base, id: "failed", direction: "outbound", status: "failed", body: "Texto preservado\n\nFalha: exemplo" },
    { ...base, id: "optimistic-exemplo", providerMessageId: "provider-optimistic" }
  ]);
  assert.match(html, /data-message-id="audio"/);
  assert.match(html, /<audio[^]*\/api\/messages\/audio\/media/);
  assert.match(html, /Contato sintético/);
  assert.equal((html.match(/aria-label="Responder a esta mensagem"/g) ?? []).length, 1);
  assert.match(html, /Tentar enviar novamente esta mensagem/);
});

test("historical messages offer reply without retrying the old send", () => {
  const html = render([{ ...base, historicalConversation: true, providerMessageId: "synthetic-previous", direction: "outbound", status: "failed" }]);
  assert.match(html, /aria-label="Responder a esta mensagem"/);
  assert.doesNotMatch(html, /Tentar enviar novamente esta mensagem/);
});

test("attendance separators follow segment boundaries when an older page is prepended", () => {
  const older = { ...base, id: "old-1", historicalConversation: true, historicalSegmentId: "segment-1" };
  const same = { ...older, id: "old-2" };
  const other = { ...older, id: "old-3", historicalSegmentId: "segment-2" };
  const current = { ...base, id: "current" };
  const partial = render([same, other, current]);
  const expanded = render([older, same, other, current]);
  for (const html of [partial, expanded]) {
    assert.equal((html.match(/aria-label="Atendimento anterior"/g) ?? []).length, 2);
    assert.equal((html.match(/aria-label="Atendimento atual"/g) ?? []).length, 1);
    assert.doesNotMatch(html, /Atendimento encerrado/);
  }
  assert.match(expanded, /data-message-id="old-1"[^]*data-message-id="old-2"[^]*data-message-id="old-3"[^]*data-message-id="current"/);
});

test("historical media uses an active conversation context instead of a direct URL", () => {
  const html = renderToStaticMarkup(React.createElement(AttendanceTimeline, {
    viewport: null, onTimelineScroll: skip, conversationId: "active", contactName: "Synthetic", messageHistory: loaded,
    onRetryMessages: skip, onLoadOlderMessages: skip, retryingMessageId: null, selectReplyMessage: skip, retryFailedTextMessage: async () => {},
    messages: ["image", "audio", "video", "document"].map(type => ({ ...base, id: type, type, historicalConversation: true,
      mediaId: "synthetic-media", mediaUrl: "https://private.invalid/direct" }))
  }));
  assert.doesNotMatch(html, /private\.invalid/);
  for (const type of ["image", "audio", "video", "document"]) assert(html.includes(`/api/messages/${type}/media?conversationId=active`));
  assert.match(html, /<video/);
  assert.match(html, /download=1/);
});

test("unavailable historical media preserves its message and never exposes the URL", () => {
  const html = renderToStaticMarkup(React.createElement(AttendanceTimeline, {
    viewport: null, onTimelineScroll: skip, conversationId: "active", contactName: "Synthetic", messageHistory: loaded,
    onRetryMessages: skip, onLoadOlderMessages: skip, retryingMessageId: null, selectReplyMessage: skip, retryFailedTextMessage: async () => {},
    messages: [...["image", "audio", "video", "document", "template"].map(type => ({ ...base, id: type, type,
      body: `Legenda sintética ${type}`, fileName: type === "document" ? "documento.pdf" : null,
      historicalConversation: true, historicalMediaUnavailable: true, mediaId: null, mediaUrl: null })), { ...base, id: "next", type: "text" }]
  }));
  assert.equal((html.match(/Mídia antiga indisponível\./g) ?? []).length, 5);
  for (const type of ["image", "audio", "video", "document", "template"]) {
    assert.match(html, new RegExp(`data-message-id="${type}"`));
    assert(html.includes(`Legenda sintética ${type}`));
  }
  assert.match(html, /documento\.pdf/);
  assert.match(html, /data-message-id="next"/);
  assert.doesNotMatch(html, /private\.invalid/);
});

test("provides named navigation and the full contact name on the compact header", () => {
  const fullName = "Contato sintético com sobrenome extenso";
  const html = renderToStaticMarkup(React.createElement(AttendanceMobileHeader, {
    name: fullName, phone: "5500000000000", phoneLabel: "(00) 0000-0000", statusLabel: "Aberto",
    channelLabel: "Canal sintético", onBack: skip, onCopyPhone: skip, onOpenActions: skip, onOpenDetails: skip
  }));
  assert.match(html, /aria-label="Voltar"/);
  assert.match(html, /Copiar telefone/);
  assert.match(html, /Ações/);
  assert.match(html, /Detalhes/);
  assert(html.includes(fullName));
});
