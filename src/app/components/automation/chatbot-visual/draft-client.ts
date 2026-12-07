import type { EditorDocument } from "@/lib/chatbot-visual-editor";
import type { DraftViewport } from "@/lib/chatbot-visual-draft-viewport";

export type DraftRow = { id: string; name: string; revision: number; archivedAt: string | null; createdAt: string; updatedAt: string };
export type VisualDraft = DraftRow & { document: EditorDocument; viewport: DraftViewport | null };

export class DraftRequestError extends Error {
  constructor(readonly status: number, readonly code?: string) {
    super(code === "ALREADY_PUBLISHED" ? "Esta definição já é a versão publicada mais recente." :
      status === 422 ? "O rascunho persistido tem pendências de validação." :
      status === 409 ? "Outro administrador alterou este rascunho." :
      status === 400 ? "Revise o nome, o conteúdo e os limites do rascunho." :
      status === 404 ? "O rascunho ou a versão de origem não está disponível." : "Não foi possível concluir a operação.");
  }
}

export async function draftRequest<T>(params: URLSearchParams, options?: RequestInit): Promise<T> {
  const response = await fetch("/api/chatbot/drafts?" + params, { cache: "no-store", ...options });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw new DraftRequestError(response.status, payload?.error ?? payload?.status);
  }
  return response.json();
}

export function draftMutation(method: "POST" | "PATCH", body: object): RequestInit {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}
