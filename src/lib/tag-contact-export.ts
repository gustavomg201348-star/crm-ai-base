import type { Prisma } from "@prisma/client";
import * as XLSX from "xlsx";
import { classifyPhoneNormalization } from "./phone-normalization.service";

const brazilianDdd = /^(?:1[1-9]|2[12478]|3[1-578]|4[1-9]|5[1345]|6[1-9]|7[134579]|8[1-9]|9[1-9])$/;

export function exportContactPhone(phone: string): string {
  const raw = phone.trim();
  if (!/^\+?[\d(). -]+$/.test(raw)) return phone;
  const { normalizedPhone } = classifyPhoneNormalization(raw);
  if (!normalizedPhone || (raw.startsWith("+") && !raw.replace(/\D/g, "").startsWith("55"))) return phone;
  const local = normalizedPhone.slice(4);
  if (!brazilianDdd.test(normalizedPhone.slice(2, 4)) || !/^(?:[2-5]\d{7}|9\d{8})$/.test(local)) return phone;
  return normalizedPhone;
}

export function taggedContactsWhere(companyId: string, tagIds: string[]): Prisma.ContactWhereInput {
  const tag = { companyId, id: { in: tagIds } };
  return {
    companyId,
    OR: [
      { tags: { some: { tag } } },
      { conversations: { some: { tags: { some: { companyId, tag } } } } }
    ]
  };
}

export function taggedContactSelect(companyId: string) {
  const tag = { select: { id: true, name: true } } as const;
  return {
    name: true,
    cpf: true,
    phone: true,
    tags: { where: { tag: { companyId } }, select: { tag } },
    conversations: {
      where: { tags: { some: { companyId, tag: { companyId } } } },
      select: { tags: { where: { companyId, tag: { companyId } }, select: { tag } } }
    }
  } satisfies Prisma.ContactSelect;
}

type TaggedContact = Prisma.ContactGetPayload<{ select: ReturnType<typeof taggedContactSelect> }>;

export function createTagContactWorkbook(contacts: TaggedContact[]): Uint8Array {
  const workbook = XLSX.utils.book_new();
  const rows = contacts.map((contact) => {
    const tags = [...contact.tags, ...contact.conversations.flatMap((conversation) => conversation.tags)];
    const names = Array.from(new Map(tags.map(({ tag }) => [tag.id, tag.name])).values()).sort((a, b) => a.localeCompare(b, "pt-BR"));
    return [contact.name, contact.cpf ?? "", exportContactPhone(contact.phone), names.join(" | ")];
  });
  const maxRows = 1_048_575;
  for (let offset = 0; offset < Math.max(rows.length, 1); offset += maxRows) {
    const sheet = XLSX.utils.aoa_to_sheet([["Nome", "CPF", "Telefone", "Tags"], ...rows.slice(offset, offset + maxRows)]);
    sheet["!cols"] = [{ wch: 38 }, { wch: 18 }, { wch: 20 }, { wch: 50 }];
    XLSX.utils.book_append_sheet(workbook, sheet, offset ? `Clientes ${offset / maxRows + 1}` : "Clientes");
  }
  return new Uint8Array(XLSX.write(workbook, { bookType: "xlsx", type: "array" }));
}
