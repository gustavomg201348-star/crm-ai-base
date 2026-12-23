import type { Contact, MulticredClient, Prisma } from "@prisma/client";
import { getContactNormalizedPhone } from "@/lib/contacts";
import { isValidCpf, normalizeCpf, normalizePhone } from "@/lib/multicred-clients";
import { isPrismaKnownRequestError } from "@/lib/prisma-errors";

export class MulticredIntegrityError extends Error {
  constructor(public readonly status: 404 | 409, message: string) {
    super(message);
  }
}

// Decimal strings go directly to Prisma: never round or reinterpret a dot as thousands.
export function parseMulticredMoney(value: unknown): string | null | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value).trim();
  if (!text || text.length > 32) return null;
  let decimal: string;
  if (/^\d{1,3}(?:\.\d{3})+,\d{1,2}$/.test(text)) {
    decimal = text.replace(/\./g, "").replace(",", ".");
  } else if (/^\d+(?:[.,]\d{1,2})?$/.test(text)) {
    decimal = text.replace(",", ".");
  } else return null;
  const [integer, fraction = ""] = decimal.split(".");
  const cents = BigInt(integer) * BigInt(100) + BigInt(fraction.padEnd(2, "0"));
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return `${BigInt(integer)}.${fraction.padEnd(2, "0")}`;
}

export function parseMulticredTerm(value: unknown): number | null | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value).trim();
  if (!/^\d{1,10}$/.test(text)) return null;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) && parsed <= 2147483647 ? parsed : null;
}

export function isMulticredWriteConflict(error: unknown) {
  return isPrismaKnownRequestError(error, "P2002") ||
    isPrismaKnownRequestError(error, "P2034") ||
    isPrismaKnownRequestError(error, "P2003");
}

type Identity = { cpf: string; phone?: string | null; whatsapp?: string | null };

export async function assertMulticredContact(
  tx: Prisma.TransactionClient, companyId: string, identity: Identity, contact: Contact
) {
  if (contact.companyId !== companyId ||
      (contact.cpf && (!isValidCpf(contact.cpf) || normalizeCpf(contact.cpf) !== identity.cpf))) {
    throw new MulticredIntegrityError(409, "Identidade do contato divergente.");
  }
  const conflictingClient = await tx.multicredClient.findFirst({
    where: { companyId, contactId: contact.id, cpf: { not: identity.cpf } },
    select: { id: true }
  });
  if (conflictingClient) throw new MulticredIntegrityError(409, "Contato vinculado a outro cliente.");
  const conflictingProposal = await tx.proposal.findFirst({
    where: { companyId, contactId: contact.id, multicredClient: { cpf: { not: identity.cpf } } },
    select: { id: true }
  });
  if (conflictingProposal) throw new MulticredIntegrityError(409, "Contato possui propostas de outra identidade.");
}

export async function resolveMulticredContact(
  tx: Prisma.TransactionClient, companyId: string, identity: Identity, explicitId?: string | null
) {
  if (!isValidCpf(identity.cpf)) throw new MulticredIntegrityError(409, "CPF do cliente requer revisao.");
  if (explicitId) {
    const contact = await tx.contact.findFirst({ where: { id: explicitId, companyId } });
    if (!contact) throw new MulticredIntegrityError(404, "Contato nao encontrado.");
    await assertMulticredContact(tx, companyId, identity, contact);
    return contact;
  }
  const formatted = identity.cpf.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, "$1.$2.$3-$4");
  const matches = await tx.contact.findMany({
    where: { companyId, cpf: { in: [identity.cpf, formatted] } }, take: 2
  });
  if (matches.length > 1) throw new MulticredIntegrityError(409, "CPF ambiguo entre contatos; selecione um contato.");
  if (matches[0]) {
    await assertMulticredContact(tx, companyId, identity, matches[0]);
    return matches[0];
  }
  const phones = [identity.phone, identity.whatsapp].filter((v): v is string => Boolean(v));
  const normalized = phones.map(getContactNormalizedPhone).filter((v): v is string => Boolean(v));
  if (phones.length && await tx.contact.findFirst({
    where: { companyId, OR: [{ phone: { in: phones } }, { normalizedPhone: { in: normalized } }] },
    select: { id: true }
  })) throw new MulticredIntegrityError(409, "Telefone ja utilizado; confirme explicitamente a identidade do contato.");
  return null;
}

export async function resolveProposalContact(
  tx: Prisma.TransactionClient, companyId: string, clientId: string | undefined, contactId?: string
) {
  const client = clientId ? await tx.multicredClient.findFirst({ where: { id: clientId, companyId } }) : null;
  if (clientId && !client) throw new MulticredIntegrityError(404, "Cliente nao encontrado.");
  if (!client) {
    const contact = await tx.contact.findFirst({ where: { id: contactId ?? "", companyId } });
    if (!contact) throw new MulticredIntegrityError(404, "Contato nao encontrado.");
    return { client: null, contact };
  }
  if (contactId && client.contactId && contactId !== client.contactId) {
    throw new MulticredIntegrityError(409, "Contato difere do vinculo do cliente.");
  }
  let contact = await resolveMulticredContact(tx, companyId, client, contactId || client.contactId);
  if (!contact) {
    const phone = normalizePhone(client.whatsapp || client.phone);
    if (!phone) throw new MulticredIntegrityError(409, "Cliente sem telefone para criar contato.");
    contact = await tx.contact.create({ data: {
      companyId, name: client.name, phone, normalizedPhone: getContactNormalizedPhone(phone),
      cpf: client.cpf, email: client.email
    } });
  }
  return { client, contact };
}

export async function assertClientIdentityChange(
  tx: Prisma.TransactionClient, current: MulticredClient, cpf: string, contactId: string | null
) {
  // Existing financial history cannot be reassigned to a different person through profile edits.
  if (cpf !== current.cpf) {
    const currentCount = await tx.proposal.count({ where: { companyId: current.companyId, multicredClientId: current.id } });
    const changes = await tx.proposalHistory.findMany({
      where: { companyId: current.companyId, action: "CLIENT_CHANGED", detail: { contains: JSON.stringify(current.id) } },
      select: { detail: true }
    });
    if (currentCount || changes.some(event => clientChangeIds(event.detail).includes(current.id))) {
      throw new MulticredIntegrityError(409, "CPF com historico de propostas requer revisao manual.");
    }
  }
  if (contactId) {
    await resolveMulticredContact(tx, current.companyId, { cpf }, contactId);
    const mismatched = await tx.proposal.findFirst({
      where: { companyId: current.companyId, multicredClientId: current.id, contactId: { not: contactId } },
      select: { id: true }
    });
    if (mismatched) throw new MulticredIntegrityError(409, "Contato difere do historico de propostas.");
  }
}

function clientChangeIds(detail: string | null): Array<string | null> {
  try {
    const data: unknown = JSON.parse(detail ?? "");
    if (!data || typeof data !== "object" || Array.isArray(data)) throw Error();
    const { before, after } = data as Record<string, unknown>;
    if ([before, after].some(id => id !== null && (typeof id !== "string" || !id))) throw Error();
    return [before, after] as Array<string | null>;
  } catch {
    throw new MulticredIntegrityError(409, "Historico de identidade requer revisao manual.");
  }
}

export async function assertProposalIdentityHistory(
  tx: Prisma.TransactionClient, companyId: string, proposalId: string, clientId: string
) {
  const changes = await tx.proposalHistory.findMany({
    where: { companyId, proposalId, action: "CLIENT_CHANGED" }, select: { detail: true }
  });
  if (changes.some(event => clientChangeIds(event.detail).some(id => id !== null && id !== clientId))) {
    throw new MulticredIntegrityError(409, "Proposta possui historico de outra identidade.");
  }
}
