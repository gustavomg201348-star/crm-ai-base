import { allowedMediaTypes, maxMediaSize, normalizeMimeType } from "@/lib/whatsapp-media-policy";

export function getTransferredFiles(data: Pick<DataTransfer, "files" | "items">): File[] {
  if (data.files.length) return Array.from(data.files);
  return Array.from(data.items)
    .filter(item => item.kind === "file")
    .flatMap(item => {
      const file = item.getAsFile();
      return file ? [file] : [];
    });
}

export function getAttendanceImageError(files: readonly File[]): string | null {
  if (files.length !== 1) return "Anexe uma imagem por vez.";
  const file = files[0];
  const type = normalizeMimeType(file.type);
  if (!type.startsWith("image/") || !allowedMediaTypes.has(type)) return "Formato de imagem incompatível. Use PNG ou JPEG.";
  if (!file.size) return "A imagem está vazia. Selecione outra imagem.";
  if (file.size > maxMediaSize) return "Imagem acima do limite de 16 MB.";
  return null;
}
