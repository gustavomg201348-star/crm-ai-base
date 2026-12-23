import assert from "node:assert/strict";
import test from "node:test";
import { maxMediaSize } from "@/lib/whatsapp-media-policy";
import { getAttendanceImageError, getTransferredFiles } from "./attendance-image-input";

const file = (type: string, size = 1) => new File([new Uint8Array(size)], "synthetic", { type });

test("accepts PNG and JPEG within the shared media size limit", () => {
  assert.equal(getAttendanceImageError([file("image/png", maxMediaSize)]), null);
  assert.equal(getAttendanceImageError([file("image/jpeg")]), null);
  assert.match(getAttendanceImageError([file("image/png", maxMediaSize + 1)]) ?? "", /16 MB/);
});

test("rejects unsupported, empty and multiple attachments", () => {
  for (const type of ["image/gif", "image/svg+xml", "application/pdf", ""]) {
    assert.match(getAttendanceImageError([file(type)]) ?? "", /PNG ou JPEG/);
  }
  assert.match(getAttendanceImageError([file("image/png", 0)]) ?? "", /vazia/);
  assert.match(getAttendanceImageError([file("image/png"), file("image/jpeg")]) ?? "", /uma imagem/);
});

test("reads one representation of file data and never reads text or HTML", () => {
  const image = file("image/png");
  const items = [
    { kind: "string", getAsFile: () => assert.fail("text is not a file") },
    { kind: "file", getAsFile: () => image },
    { kind: "file", getAsFile: () => null }
  ] as unknown as DataTransferItemList;
  assert.deepEqual(getTransferredFiles({ files: [image] as unknown as FileList, items }), [image]);
  assert.deepEqual(getTransferredFiles({ files: [] as unknown as FileList, items }), [image]);
  assert.deepEqual(getTransferredFiles({ files: [] as unknown as FileList, items: [] as unknown as DataTransferItemList }), []);
});

test("clipboard image extraction keeps the existing attachment validation", () => {
  const image = new File(["synthetic"], "synthetic.png", { type: "image/png" });
  const clipboard = { files: [], items: [{ kind: "file", getAsFile: () => image }] } as unknown as DataTransfer;
  const files = getTransferredFiles(clipboard);
  assert.deepEqual(files, [image]);
  assert.equal(getAttendanceImageError(files), null);
  assert.notEqual(getAttendanceImageError([new File(["synthetic"], "file.txt", { type: "text/plain" })]), null);
});
