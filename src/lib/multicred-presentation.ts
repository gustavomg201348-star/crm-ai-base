// Existing persisted Decimal values are canonical; comma notation works with both API generations.
export function multicredMoneyInput(value?: string | null) {
  return value?.replace(".", ",") ?? "";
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
