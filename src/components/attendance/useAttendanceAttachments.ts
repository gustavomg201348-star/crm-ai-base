import { useEffect, useReducer, useRef } from "react";

type Attachment = { file: File; url?: string };
type Draft = { file: Attachment | null; audio: (Attachment & { url: string }) | null };
const empty: Draft = { file: null, audio: null };

export function useAttendanceAttachments(conversationId: string | null) {
  const drafts = useRef(new Map<string, Draft>());
  const [, changed] = useReducer((revision: number) => revision + 1, 0);
  useEffect(() => {
    const entries = drafts.current;
    return () => {
      for (const draft of Array.from(entries.values())) {
        if (draft.file?.url) URL.revokeObjectURL(draft.file.url);
        if (draft.audio?.url) URL.revokeObjectURL(draft.audio.url);
      }
      entries.clear();
    };
  }, []);

  function update<K extends keyof Draft>(kind: K, value: Draft[K]) {
    if (!conversationId) return;
    const previous = drafts.current.get(conversationId) ?? empty;
    if (previous[kind] === value) return;
    const previousUrl = previous[kind]?.url;
    if (previousUrl) URL.revokeObjectURL(previousUrl);
    const next = { ...previous, [kind]: value };
    if (next.file || next.audio) drafts.current.set(conversationId, next);
    else drafts.current.delete(conversationId);
    changed();
  }

  const draft = conversationId ? drafts.current.get(conversationId) ?? empty : empty;
  return {
    filePreview: draft.file,
    audioPreview: draft.audio,
    setFilePreview: (value: Draft["file"]) => update("file", value),
    setAudioPreview: (value: Draft["audio"]) => update("audio", value)
  };
}
