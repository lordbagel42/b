// Run in the disposable checkout before any candidate module loads. Compare entire programs,
// not model-supplied fragments. Unrecognized changes can be tested but cannot advance main.
import { parse } from "@babel/parser";
import { readFileSync } from "node:fs";

export function shape(source) {
  const file = parse(source, { sourceType: "module", plugins: ["typescript"] });
  return JSON.stringify(file, function (key, value) {
    if (["start", "end", "loc", "extra"].includes(key)) return undefined;
    if (key === "operator" && this.type === "BinaryExpression" && ["<", "<=", ">", ">="].includes(value)) return "comparison";
    if (key === "value" && this.type === "NumericLiteral" && Number.isInteger(value) && value > 0 && value <= 99999) return "number";
    if (
      value?.type === "StringLiteral" &&
      ["ReturnStatement", "ObjectProperty", "ConditionalExpression", "VariableDeclarator", "ArrayExpression"].includes(this.type) &&
      key !== "key" &&
      /^[\p{L}\p{N} .,!?…:’'–-]{1,160}$/u.test(value.value)
    )
      return "label";
    return value;
  });
}
if (import.meta.main) {
  const edits = JSON.parse(readFileSync("/tmp/factory-edits.json", "utf8"));
  const safe = Object.entries(edits).every(
    ([path, source]) =>
      /^agent\/lib\/(card-spec|step-labels|report-update|satellite-card|steps-card|satellite-name|reply-text)\.ts$/.test(path) &&
      shape(readFileSync(path, "utf8")) === shape(source),
  );
  console.log(safe ? "automatic" : "manual");
}
