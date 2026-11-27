const { basename } = require("node:path");
const { readFile, stat } = require("node:fs/promises");
const { readImage } = require("./studio-ai.cjs");

const maxBytes = 20 * 1024 * 1024;

async function chooseImageFiles({ dialog, parent, readImageFile = readImage, statFile = stat, readFileData = readFile }) {
  const result = await dialog.showOpenDialog(parent, {
    title: "选择作品图片",
    buttonLabel: "添加到作品",
    properties: ["openFile", "multiSelections"],
    filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "webp"] }]
  });
  if (result.canceled || !result.filePaths.length) return [];
  if (result.filePaths.length > 9) throw new Error("一次最多选择 9 张图片。");
  const images = [];
  for (const filePath of result.filePaths) {
    const fileStat = await statFile(filePath);
    if (!fileStat.isFile()) continue;
    const name = basename(filePath);
    if (fileStat.size > maxBytes) throw new Error(`「${name}」超过 20 MB。`);
    const bytes = await readFileData(filePath);
    let type;
    try {
      ({ type } = readImageFile(bytes));
    } catch {
      throw new Error(`「${name}」不是支持的 PNG、JPEG、WebP 或 GIF 图片。`);
    }
    images.push({ name, type, bytes: new Uint8Array(bytes) });
  }
  return images;
}

module.exports = { chooseImageFiles };
