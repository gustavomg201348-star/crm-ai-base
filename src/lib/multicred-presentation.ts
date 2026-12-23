// Existing persisted Decimal values are canonical; comma notation works with both API generations.
export function multicredMoneyInput(value?: string | null) {
  return value?.replace(".", ",") ?? "";
}

// Format the new dedicated Decimal without a floating-point round trip.
export function formatMulticredGrossAmount(value?: string | null) {
  if (typeof value !== "string" || value.length > 32 || !/^\d+(?:\.\d{1,2})?$/.test(value)) return "—";
  const [integer, fraction = ""] = value.split(".");
  const grouped = integer.replace(/^0+(?=\d)/, "").replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `R$\u00a0${grouped},${fraction.padEnd(2, "0")}`;
}

type ClientChoice = { id: string; name: string; cpf: string };
export function multicredClientChoices(
  clients: readonly ClientChoice[],
  original?: ClientChoice | null
) {
  return original && !clients.some((client) => client.id === original.id)
    ? [original, ...clients]
    : clients;
}
