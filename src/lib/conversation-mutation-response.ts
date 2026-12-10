import { NextResponse } from "next/server";
import { contactMutationKeys, publicMutationMetadata, mutationContract, mutationHeader, mutationVersion } from "./attendance-mutation-contract";
import type { mapConversation } from "./conversations";

export function compactMutation(request: { headers: Headers }) {
  return request.headers.get(mutationHeader) === mutationVersion;
}
export function invalidMutationVersion(request: { headers: Headers }) {
  const value = request.headers.get(mutationHeader);
  return value !== null && value !== mutationVersion ? NextResponse.json({ code: "MUTATION_VERSION_UNSUPPORTED" },
    { status: 400, headers: { "Cache-Control": "no-store", Vary: mutationHeader } }) : null;
}
export function conversationMutationResponse<T extends { conversation: ReturnType<typeof mapConversation> }>(
  result: T, compact = false, init?: ResponseInit
) {
  const headers = new Headers(init?.headers);headers.set("Cache-Control", "no-store");headers.set("Vary", mutationHeader);
  if (!compact) return NextResponse.json(result, { ...init, headers });
  const { conversation, ...rest } = result;
  const metadata = publicMutationMetadata(conversation);
  const extras = Object.fromEntries(Object.entries(rest).filter(([key]) => ["ok", "delivery", "message", "meta"].includes(key)));
  return NextResponse.json({ ...extras, mutation: { version: mutationContract, kind: "metadata_snapshot", history: "not_included", conversation: metadata } }, { ...init, headers });
}

export function contactMutationResponse(contact: Record<string, unknown>) {
  const metadata = Object.fromEntries(contactMutationKeys.map(key => [key, contact[key]]));
  return NextResponse.json({ contactMutation: { version: "contact-mutation.v1", kind: "metadata_snapshot", history: "not_included", contact: metadata } },
    { headers: { "Cache-Control": "no-store", Vary: mutationHeader } });
}
