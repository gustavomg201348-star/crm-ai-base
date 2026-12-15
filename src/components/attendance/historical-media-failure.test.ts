import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const source = readFileSync("src/components/attendance/AttendanceMessageContent.tsx", "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS,
  target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
const localRequire = createRequire(process.cwd() + "/src/components/attendance/AttendanceMessageContent.tsx");
const loaded = { exports: {} as { AttendanceMessageContent: React.ComponentType<{ item: object; side: "left"; conversationId: string }> } };
new Function("require", "module", "exports", compiled)((name: string) => name === "react"
  ? { ...localRequire(name), useState: (initial: unknown) => [initial === "idle" ? "unavailable" : true, () => {}] } : localRequire(name), loaded, loaded.exports);
for (const type of ["image", "audio", "video", "document"]) test(`expired historical ${type} shows a clear unavailable indicator`, () => {
  const html = renderToStaticMarkup(React.createElement(loaded.exports.AttendanceMessageContent, { side: "left", conversationId: "current",
    item: { id: "synthetic", direction: "inbound", body: "Synthetic caption", createdAt: "2020-01-01T00:00:00Z",
      type, historicalConversation: true, mediaId: "expired-synthetic" } }));
  assert.match(html, /Mídia antiga indisponível\./);
  assert.match(html, /Synthetic caption/);
});
