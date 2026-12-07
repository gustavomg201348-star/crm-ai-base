"use client";

import { useCallback, useEffect, useState } from "react";
import type { ChatbotDefinition } from "@/lib/chatbot-definition";
import type { VisualVersionSummary } from "@/lib/chatbot-visual-publication";

export type PublicationScope = { draftId: string } | { flowId: string };
export type PublicationHistory = { flowName: string | null; latestVersionId: string | null; versions: VisualVersionSummary[]; next: number | null };

export async function readVersionData<T>(scope: PublicationScope, extra?: Record<string, string>, signal?: AbortSignal): Promise<T> {
  const response = await fetch("/api/chatbot/versions?" + new URLSearchParams({ ...scope, ...extra }), { cache: "no-store", signal });
  if (!response.ok) throw new Error("Não foi possível consultar as versões publicadas.");
  return response.json();
}

export function usePublicationHistory(draftId?: string) {
  const [history, setHistory] = useState<PublicationHistory | null>(null);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const reload = useCallback(() => { setHistory(null); setRefresh(value => value + 1); }, []);
  useEffect(() => {
    if (!draftId) return;
    const abort = new AbortController();
    setError("");
    void readVersionData<PublicationHistory>({ draftId }, undefined, abort.signal)
      .then(value => { if (!abort.signal.aborted) setHistory(value); })
      .catch((cause: Error) => { if (!abort.signal.aborted) setError(cause.message); });
    return () => abort.abort();
  }, [draftId, refresh]);
  return { history, error, reload };
}

export function publishedDefinition(scope: PublicationScope, versionId: string) {
  return readVersionData<{ definition: ChatbotDefinition }>(scope, { versionId });
}
