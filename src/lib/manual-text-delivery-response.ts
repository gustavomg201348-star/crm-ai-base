import { NextResponse } from "next/server";
import { ManualTextDeliveryError } from "./manual-text-delivery";

const messages: Record<string, string> = {
  CONFLICT: "Assuma o atendimento ou resolva o conflito de autoridade antes de enviar.",
  SEND_INTENT_REQUIRED: "Atualize a página antes de enviar a mensagem.",
  SEND_INTENT_CONFLICT: "Esta intenção já está vinculada a outro envio. Verifique o envio anterior.",
  SEND_INTENT_NOT_FOUND: "Intenção de envio não encontrada.",
  MESSAGE_NOT_DISPATCHED: "Mensagem não despachada. É seguro tentar novamente a mesma intenção.",
  MESSAGE_SEND_UNCERTAIN: "Resultado do envio incerto. A Meta pode ter aceitado a mensagem. Verifique o resultado; não reenvie automaticamente.",
  MESSAGE_ACCEPTED_PENDING: "A Meta confirmou o aceite. O histórico está pendente de reconciliação; não envie novamente.",
  FORBIDDEN: "Você não tem acesso a este atendimento.",
  NOT_FOUND: "Conversa não encontrada.",
  CHANNEL_NOT_FOUND: "Canal não encontrado.",
  INVALID_REQUEST: "Dados inválidos para o envio."
};
export function manualTextDeliveryErrorResponse(error: unknown) {
  if (!(error instanceof ManualTextDeliveryError)) return null;
  return NextResponse.json({ error: messages[error.code] ?? "Não foi possível concluir o envio.", code: error.code,
    ...(error.delivery ? { delivery: error.delivery } : {}) }, { status: error.status, headers: { "Cache-Control": "no-store" } });
}
