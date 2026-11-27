const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "..", "desktop", "main.cjs"), "utf8");
const match = source.match(/const filled = await executeCreatorScript\(`(\(async \(\) => \{[\s\S]*?\}\)\(\))`\);/u);
assert.ok(match, "创作者中心填表脚本未找到或没有立即执行");
const script = match[1].replace("${JSON.stringify(values)}", "({})");
new vm.Script(script, { filename: "creator-fill-script.js" });
assert.match(script, /declarationDone/u);
assert.match(script, /选择声明类型/u);
assert.match(script, /内容由AI生成/u);
assert.match(source, /Input\.dispatchDragEvent/u);
assert.match(source, /dragOperationsMask:\s*1/u);
assert.match(source, /Input\.insertText/u);
assert.match(source, /\[data-mention\]/u);
assert.match(source, /tag-dVUDkJ/u);
assert.match(source, /fallbackCard/u);
assert.match(source, /attempt >= 10/u);
assert.match(source, /musicCandidates/u);
assert.match(source, /publishCreatorPost/u);
assert.match(source, /确认发布/u);
assert.match(source, /creator-publish/u);
assert.match(source, /ai-review/u);
assert.match(source, /studio-save-image/u);
assert.match(source, /showSaveDialog/u);
assert.match(source, /studio-save-trends/u);
assert.match(source, /testConnectionWithConfig/u);
assert.doesNotMatch(source, /Page\.setInterceptFileChooserDialog/u);
console.log(JSON.stringify({
  ok: true,
  creatorScriptParsed: true,
  declarationModalIncluded: true,
  dragUploadIncluded: true,
  hashtagSelectionIncluded: true,
  musicFallbackIncluded: true,
  autoPublishIncluded: true,
  aiReviewIncluded: true,
  imageSaveIncluded: true,
  trendSnapshotIncluded: true,
  directModelTestIncluded: true
}));
