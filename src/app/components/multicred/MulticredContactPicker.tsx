"use client";

import React, { useEffect, useRef, useState } from "react";
import { Search, Unlink } from "lucide-react";
import { readMulticredContacts, type MulticredContactChoice } from "@/lib/multicred-form-identity";

export function MulticredContactPicker({
  value,
  onChange,
  initialContact
}: {
  value: string;
  onChange: (id: string) => void;
  initialContact?: MulticredContactChoice | null;
}) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<MulticredContactChoice[]>([]);
  const [candidate, setCandidate] = useState("");
  const [selected, setSelected] = useState(initialContact);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [searched, setSearched] = useState(false);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => {
    setSelected((current) =>
      value === initialContact?.id ? initialContact : current?.id === value ? current : null
    );
    setCandidate("");
  }, [value, initialContact]);

  async function search() {
    if (query.trim().length < 2) return;
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    setBusy(true);
    setError("");
    setResults([]);
    setCandidate("");
    setSearched(false);
    try {
      const response = await fetch(
        `/api/contacts?${new URLSearchParams({ search: query.trim() })}`,
        { signal: request.signal }
      );
      if (!response.ok) throw Error("CONTACT_SEARCH_FAILED");
      const rows = readMulticredContacts(await response.json());
      if (request.signal.aborted) return;
      setResults(rows);
      setSearched(true);
    } catch {
      if (!request.signal.aborted)
        setError("Não foi possível consultar os contatos. O vínculo anterior foi preservado.");
    } finally {
      if (!request.signal.aborted) setBusy(false);
    }
  }

  return (
    <fieldset className="mt-3 min-w-0 rounded border border-line bg-white p-3">
      <legend className="px-1 text-sm font-semibold">Contato do CRM (opcional)</legend>
      {value && (
        <div className="mb-3 flex items-start justify-between gap-2 text-sm">
          <div>
            <p className="font-medium">{selected?.name ?? "Contato vinculado ao cadastro"}</p>
            {selected && (
              <p className="text-xs text-slate-500">
                {selected.phone} · CPF {selected.cpf || "não cadastrado"}
              </p>
            )}
          </div>
          <button
            type="button"
            title="Remover vínculo do formulário"
            aria-label="Remover vínculo do formulário"
            className="grid h-8 w-8 shrink-0 place-items-center rounded border border-line"
            onClick={() => onChange("")}
          >
            <Unlink className="h-4 w-4" />
          </button>
        </div>
      )}
      <div className="flex min-w-0 gap-2">
        <input
          aria-label="Buscar contato do CRM"
          placeholder="Nome, CPF ou telefone do contato"
          maxLength={160}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="h-10 min-w-0 flex-1 rounded border border-line px-3 text-sm"
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void search();
            }
          }}
        />
        <button
          type="button"
          disabled={busy || query.trim().length < 2}
          className="flex h-10 shrink-0 items-center gap-2 rounded border border-line px-3 text-sm disabled:opacity-50"
          onClick={() => void search()}
        >
          <Search className="h-4 w-4" />
          Buscar
        </button>
      </div>
      {busy && (
        <p role="status" className="mt-2 text-xs text-slate-500">
          Consultando contatos...
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-rose-700">
          {error}
        </p>
      )}
      {searched && !results.length && (
        <p role="status" className="mt-2 text-xs text-slate-500">
          Nenhum contato encontrado.
        </p>
      )}
      {results.length > 0 && (
        <div className="mt-3 grid gap-2">
          <select
            aria-label="Contato encontrado"
            value={candidate}
            onChange={(event) => setCandidate(event.target.value)}
            className="h-10 min-w-0 rounded border border-line px-2 text-sm"
          >
            <option value="">Selecione o contato correto</option>
            {results.map((row) => (
              <option key={row.id} value={row.id}>
                {row.name} · {row.phone} · CPF {row.cpf || "não cadastrado"}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={!candidate}
            className="h-9 justify-self-start rounded bg-brand px-3 text-sm font-semibold text-white disabled:opacity-50"
            onClick={() => {
              const contact = results.find((row) => row.id === candidate);
              if (!contact) return;
              setSelected(contact);
              onChange(contact.id);
              setResults([]);
              setQuery("");
              setSearched(false);
            }}
          >
            Confirmar contato
          </button>
        </div>
      )}
    </fieldset>
  );
}
