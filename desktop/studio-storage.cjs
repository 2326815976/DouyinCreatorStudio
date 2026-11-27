const { mkdir, readFile, rename, rm, writeFile } = require("node:fs/promises");
const { join } = require("node:path");
const { createHash, randomUUID } = require("node:crypto");

const bounded = (value, limit) => typeof value === "string" ? value.trim().slice(0, limit) : "";
const required = (value, limit, message) => {
  const text = bounded(value, limit);
  if (!text) throw new Error(message);
  return text;
};

function createStorage(directory, safeStorage, validateEndpoint) {
  let pending = Promise.resolve();
  async function read(name, fallback) {
    try { return JSON.parse(await readFile(join(directory, `${name}.json`), "utf8")); }
    catch (error) {
      if (error.code === "ENOENT") return fallback;
      throw new Error("无法读取工作台本地数据。请检查用户数据目录中的文件。");
    }
  }
  function update(name, fallback, transform) {
    const operation = pending.then(async () => {
      const value = await transform(await read(name, fallback));
      await mkdir(directory, { recursive: true });
      const destination = join(directory, `${name}.json`);
      const temporary = join(directory, `${name}-${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, JSON.stringify(value), { encoding: "utf8", flag: "wx", mode: 0o600 });
        await rename(temporary, destination);
      } finally {
        await rm(temporary, { force: true });
      }
      return value;
    });
    pending = operation.catch(() => {});
    return operation;
  }
  function publicSettings(settings) {
    return Object.fromEntries(["text", "image"].map((kind) => {
      const { endpoint = "", model = "", encryptedKey } = settings[kind] || {};
      return [kind, { endpoint, model, hasKey: Boolean(encryptedKey) }];
    }));
  }
  async function saveSettings(input) {
    const settings = await update("ai-settings", {}, (current) => {
      const next = { ...current };
      for (const kind of ["text", "image"]) {
        if (!Object.hasOwn(input || {}, kind)) continue;
        const { endpoint, model, key, clearKey } = input?.[kind] || {};
        const url = bounded(endpoint, 1000);
        const modelName = bounded(model, 200);
        const secret = bounded(key, 3000);
        if (!url && !modelName && !secret && !clearKey) {
          delete next[kind];
          continue;
        }
        if (url) validateEndpoint(url, kind);
        if (Boolean(url) !== Boolean(modelName)) throw new Error("接口地址和模型 ID 需一并填写。");
        let encryptedKey = clearKey ? undefined : current[kind]?.encryptedKey;
        if (secret) {
          if (!url) throw new Error("请先填写该密钥对应的接口地址。");
          if (!safeStorage.isEncryptionAvailable()) throw new Error("当前系统无法加密保存 API 密钥。");
          encryptedKey = safeStorage.encryptString(secret).toString("base64");
        } else if (encryptedKey && url !== current[kind]?.endpoint && url) {
          throw new Error("更换接口地址时，请重新填写该服务的 API 密钥。");
        }
        if (url) next[kind] = { endpoint: url, model: modelName, encryptedKey };
        else delete next[kind];
      }
      return next;
    });
    return publicSettings(settings);
  }
  async function config(kind) {
    const value = (await read("ai-settings", {}))[kind];
    if (!value?.endpoint || !value.encryptedKey) {
      throw new Error(`请在「AI 设置」中填写并保存${kind === "text" ? "文本" : "生图"}接口、模型和密钥。`);
    }
    let key;
    try { key = safeStorage.decryptString(Buffer.from(value.encryptedKey, "base64")); }
    catch { throw new Error("无法解密 API 密钥，请在「AI 设置」中重新保存。"); }
    return { endpoint: value.endpoint, model: value.model, key };
  }
  async function saveDraft(input) {
    const textFields = {
      title: 20,
      description: 500,
      hashtags: 300,
      music: 100,
      idea: 500,
      imageBrief: 500,
      trendDirection: 1500,
      libraryId: 200,
      imageCount: 2,
      imageSize: 20,
      visibility: 12,
      declaration: 8,
      allowSave: 8,
      publishMode: 12,
      scheduleTime: 32
    };
    const draft = Object.fromEntries(Object.entries(textFields).map(([field, limit]) => [field, bounded(input?.[field], limit)]));
    const mode = input?.mode === "existing" ? "existing" : "generate";
    const musicCandidates = Array.isArray(input?.musicCandidates)
      ? input.musicCandidates.slice(0, 5).map((candidate) => ({
        title: bounded(candidate?.title, 100),
        artist: bounded(candidate?.artist, 100),
        reason: bounded(candidate?.reason, 240)
      })).filter(({ title }) => title)
      : [];
    const imagePrompts = Array.isArray(input?.imagePrompts)
      ? input.imagePrompts.slice(0, 9).map((prompt) => bounded(prompt, 1600)).filter(Boolean)
      : [];
    const failures = Array.isArray(input?.generation?.failures)
      ? input.generation.failures.slice(0, 9).map((failure) => ({
        index: Math.max(0, Math.min(8, Number.parseInt(failure?.index, 10) || 0)),
        message: bounded(failure?.message, 300)
      }))
      : [];
    const generation = {
      textStatus: ["idle", "ready", "failed"].includes(input?.generation?.textStatus)
        ? input.generation.textStatus
        : "idle",
      imageStatus: ["idle", "running", "partial", "failed", "complete"].includes(input?.generation?.imageStatus)
        ? input.generation.imageStatus
        : "idle",
      failures
    };
    const value = {
      ...draft,
      mode,
      musicCandidates,
      imagePrompts,
      generationPending: input?.generationPending === true && imagePrompts.length > 0,
      generation,
      coverImageIndex: Math.max(0, Math.min(8, Number.parseInt(input?.coverImageIndex, 10) || 0)),
      coverExplicit: input?.coverExplicit === true,
      preferencesVersion: input?.preferencesVersion === 4 ? 4 : 0,
      updatedAt: Date.now()
    };
    if (JSON.stringify(value).length > 30_000) throw new Error("草稿数据过大，无法保存。");
    return update("draft", null, () => value);
  }
  async function draft() {
    const value = await read("draft", null);
    return value && typeof value === "object" ? value : null;
  }
  async function saveTrendSnapshot(input) {
    const ideas = Array.isArray(input?.ideas) ? input.ideas.map((idea) => ({
      source: bounded(idea?.source, 120),
      sourceTitle: bounded(idea?.sourceTitle, 140),
      title: bounded(idea?.title, 140),
      summary: bounded(idea?.summary, 180),
      brief: bounded(idea?.brief, 500),
      imagePrompt: bounded(idea?.imagePrompt, 500),
      heat: bounded(idea?.heat, 40),
      heatScore: Number(idea?.heatScore) || 0,
      favorite: idea?.favorite === true,
      favoritedAt: Number(idea?.favoritedAt) || 0,
      verification: ["summary", "failed"].includes(idea?.verification) ? idea.verification : idea?.brief ? "verified" : "",
      verificationError: bounded(idea?.verificationError, 300),
      researchedAt: Number(idea?.researchedAt) || 0,
      sources: Array.isArray(idea?.sources) ? idea.sources.slice(0, 6).map((source) => ({
        source: bounded(source?.source, 120),
        title: bounded(source?.title, 300),
        url: /^https:\/\//u.test(String(source?.url || "")) ? bounded(source.url, 1200) : ""
      })).filter(({ title, url }) => title && url) : []
    })).filter(({ title }) => title) : [];
    const value = {
      ideas,
      source: bounded(input?.source, 240),
      aiEnhanced: input?.aiEnhanced === true,
      queriedAt: Number(input?.queriedAt) || Date.now()
    };
    if (JSON.stringify(value).length > 8_000_000) throw new Error("热点快照数据过大。");
    return update("trends", null, () => value);
  }
  async function trendSnapshot() {
    const value = await read("trends", null);
    return value && Array.isArray(value.ideas) && value.ideas.length ? value : null;
  }
  async function draftAssets() {
    const manifest = await read("draft-assets/manifest", null);
    if (!manifest || !Array.isArray(manifest.images)) {
      return { images: [], coverImageIndex: 0, coverExplicit: false, updatedAt: 0 };
    }
    const images = [];
    for (const item of manifest.images.slice(0, 9)) {
      if (typeof item?.file !== "string" || !/^[a-f0-9]{64}\.(?:png|jpg|webp)$/u.test(item.file)) continue;
      try {
        const bytes = await readFile(join(directory, "draft-assets", item.file));
        images.push({
          name: bounded(item.name, 180) || item.file,
          type: ["image/png", "image/jpeg", "image/webp"].includes(item.type) ? item.type : "image/png",
          bytes: new Uint8Array(bytes),
          size: bytes.length,
          role: item.role === "generated" ? "generated" : "reference",
          promptIndex: Math.max(0, Math.min(8, Number.parseInt(item.promptIndex, 10) || 0)),
          lastModified: Number(item.lastModified) || Date.now()
        });
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    return {
      images,
      coverImageIndex: Math.max(0, Math.min(8, Number.parseInt(manifest.coverImageIndex, 10) || 0)),
      coverExplicit: manifest.coverExplicit === true,
      updatedAt: Number(manifest.updatedAt) || 0
    };
  }
  async function saveDraftAssets(input) {
    const images = Array.isArray(input?.images) ? input.images : [];
    if (images.length > 9) throw new Error("草稿图片最多保存 9 张。");
    const extensions = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
    const assetDirectory = join(directory, "draft-assets");
    await mkdir(assetDirectory, { recursive: true });
    const previous = await read("draft-assets/manifest", { images: [] });
    const storedImages = [];
    const keptFiles = new Set();
    for (const [index, image] of images.entries()) {
      const extension = extensions[image?.type];
      if (!extension || !image?.bytes) throw new Error(`第 ${index + 1} 张图片格式无效。`);
      const bytes = Buffer.from(image.bytes);
      if (!bytes.length || bytes.length > 20 * 1024 * 1024) throw new Error(`第 ${index + 1} 张图片为空或超过 20 MB。`);
      const hash = createHash("sha256").update(bytes).digest("hex");
      const file = `${hash}.${extension}`;
      const filePath = join(assetDirectory, file);
      try {
        await writeFile(filePath, bytes, { encoding: "binary", flag: "wx", mode: 0o600 });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      keptFiles.add(file);
      storedImages.push({
        file,
        name: bounded(image.name, 180) || `image-${index + 1}.${extension}`,
        type: image.type,
        size: bytes.length,
        role: image.role === "generated" ? "generated" : "reference",
        promptIndex: Math.max(0, Math.min(8, Number.parseInt(image.promptIndex, 10) || 0)),
        lastModified: Number(image.lastModified) || Date.now()
      });
    }
    const manifest = {
      version: 1,
      images: storedImages,
      coverImageIndex: Math.max(0, Math.min(8, Number.parseInt(input?.coverImageIndex, 10) || 0)),
      coverExplicit: input?.coverExplicit === true,
      updatedAt: Date.now()
    };
    const destination = join(assetDirectory, "manifest.json");
    const temporary = join(assetDirectory, `manifest-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify(manifest), { encoding: "utf8", flag: "wx", mode: 0o600 });
      await rename(temporary, destination);
    } finally {
      await rm(temporary, { force: true });
    }
    for (const item of Array.isArray(previous?.images) ? previous.images : []) {
      if (item?.file && !keptFiles.has(item.file) && /^[a-f0-9]{64}\.(?:png|jpg|webp)$/u.test(item.file)) {
        await rm(join(assetDirectory, item.file), { force: true });
      }
    }
    return {
      images: storedImages.map(({ file: _file, ...item }) => item),
      coverImageIndex: manifest.coverImageIndex,
      coverExplicit: manifest.coverExplicit,
      updatedAt: manifest.updatedAt
    };
  }
  function clearDraft() {
    const operation = pending.then(async () => {
      await rm(join(directory, "draft.json"), { force: true });
      await rm(join(directory, "draft-assets"), { recursive: true, force: true });
    });
    pending = operation.catch(() => {});
    return operation;
  }
  async function saveLibrary(input) {
    const name = required(input?.name, 80, "请输入知识库名称。");
    return update("knowledge", [], (libraries) => {
      const existing = libraries.find((library) => library.id === input.id);
      if (input.id && !existing) throw new Error("该知识库已不存在。");
      if (libraries.some((library) => library.name === name && library !== existing)) throw new Error("已有同名知识库。");
      if (existing) return libraries.map((library) => library === existing ? { ...library, name } : library);
      if (libraries.length >= 30) throw new Error("最多创建 30 个知识库。");
      return [...libraries, { id: randomUUID(), name, documents: [] }];
    });
  }
  async function saveDocuments({ libraryId, documents }) {
    if (!Array.isArray(documents) || !documents.length || documents.length > 20) throw new Error("每次添加 1 到 20 份文档。");
    return update("knowledge", [], (libraries) => {
      const library = libraries.find((item) => item.id === libraryId);
      if (!library) throw new Error("请先选择知识库。");
      for (const document of documents) {
        const name = required(document?.name, 140, "请输入文档名称。");
        const text = required(document?.text, 150_001, "文档内容不能为空。");
        if (text.length > 150_000) throw new Error(`「${name}」超过 15 万字，请拆分后导入。`);
        const existing = library.documents.find((item) => item.id === document.id);
        if (document.id && !existing) throw new Error("该文档已不存在。");
        if (existing) Object.assign(existing, { name, text });
        else library.documents.push({ id: randomUUID(), name, text });
      }
      if (library.documents.length > 60) throw new Error("每个知识库最多 60 份文档。");
      return libraries;
    });
  }
  async function deleteKnowledge({ libraryId, documentId }) {
    return update("knowledge", [], (libraries) => {
      if (!documentId) return libraries.filter((library) => library.id !== libraryId);
      return libraries.map((library) => library.id === libraryId ? {
        ...library, documents: library.documents.filter((document) => document.id !== documentId)
      } : library);
    });
  }
  async function knowledge(libraries = read("knowledge", [])) {
    return (await libraries).map(({ id, name, documents }) => ({
      id, name, documents: documents.map(({ id, name, text }) => ({ id, name, length: text.length }))
    }));
  }
  async function document({ libraryId, documentId }) {
    const libraries = await read("knowledge", []);
    const value = libraries.find(({ id }) => id === libraryId)?.documents.find(({ id }) => id === documentId);
    if (!value) throw new Error("无法找到该文档。");
    return value;
  }
  async function references(libraryId, query) {
    if (!libraryId) return [];
    const library = (await read("knowledge", [])).find(({ id }) => id === libraryId);
    if (!library) throw new Error("所选知识库已不存在，请重新选择。");
    const normalized = query.toLowerCase();
    const terms = new Set(normalized.match(/[a-z\d]{2,}/g) || []);
    for (const run of normalized.match(/\p{Script=Han}{2,}/gu) || []) {
      for (let index = 0; index < run.length - 1; index++) terms.add(run.slice(index, index + 2));
    }
    const candidates = [];
    for (const { name, text } of library.documents) {
      let best = null;
      for (let start = 0; start < text.length; start += 760) {
        const excerpt = text.slice(start, start + 900);
        const searchable = `${name}\n${excerpt}`.toLowerCase();
        const score = [...terms].reduce((total, term) => total + Number(searchable.includes(term)), 0);
        if (!best || score > best.score) best = { name, excerpt, score };
      }
      if (best) candidates.push(best);
    }
    const ranked = candidates.sort((left, right) => right.score - left.score || left.name.localeCompare(right.name, "zh-CN"));
    const relevant = ranked.filter(({ score }) => score > 0);
    const fallback = ranked.filter(({ score }) => score === 0);
    return [...relevant, ...fallback].slice(0, 6).map(({ name, excerpt }) => ({ name, excerpt }));
  }
  return { settings: async () => publicSettings(await read("ai-settings", {})), saveSettings, config,
    draft, saveDraft, draftAssets, saveDraftAssets, clearDraft, trendSnapshot, saveTrendSnapshot,
    knowledge, saveLibrary, saveDocuments, deleteKnowledge, document, references };
}

module.exports = { createStorage, bounded, required };
