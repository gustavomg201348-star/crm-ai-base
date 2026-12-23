export function proposalClientIdentity(client: { id: string; contactId?: string | null }) {
  return { multicredClientId: client.id, contactId: client.contactId ?? "" };
}

export type MulticredContactChoice = {
  id: string;
  name: string;
  phone: string;
  cpf?: string | null;
};

export function readMulticredContacts(value: unknown): MulticredContactChoice[] {
  if (
    !value ||
    typeof value !== "object" ||
    !Array.isArray((value as { contacts?: unknown }).contacts)
  )
    throw Error("INVALID_CONTACTS");
  const rows = (value as { contacts: unknown[] }).contacts;
  if (rows.length > 100) throw Error("INVALID_CONTACTS");
  return rows.map((row) => {
    if (!row || typeof row !== "object") throw Error("INVALID_CONTACTS");
    const { id, name, phone, cpf } = row as Record<string, unknown>;
    if (
      typeof id !== "string" ||
      !id ||
      typeof name !== "string" ||
      typeof phone !== "string" ||
      (cpf != null && typeof cpf !== "string")
    )
      throw Error("INVALID_CONTACTS");
    return { id, name, phone, cpf: cpf as string | null | undefined };
  });
}
