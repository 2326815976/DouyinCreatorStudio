const assert = require("node:assert/strict");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { createStorage } = require("../desktop/studio-storage.cjs");

const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (value) => Buffer.from(`encrypted:${value}`, "utf8"),
  decryptString: (buffer) => buffer.toString("utf8").replace(/^encrypted:/u, "")
};
const validateEndpoint = (value, kind) => {
  const url = new URL(value);
  if (url.protocol !== "https:" || !url.pathname.endsWith(kind === "text" ? "/chat/completions" : "/images/generations")) {
    throw new Error("invalid endpoint");
  }
};
const text = {
  endpoint: "https://api.example.com/v1/chat/completions",
  model: "text-model",
  key: "text-secret"
};
const image = {
  endpoint: "https://api.example.com/v1/images/generations",
  model: "image-model",
  key: "image-secret"
};

(async () => {
  const directory = await mkdtemp(join(tmpdir(), "douyin-storage-test-"));
  try {
    const storage = createStorage(directory, safeStorage, validateEndpoint);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z1ZkAAAAASUVORK5CYII=", "base64");
    let settings = await storage.saveSettings({ text });
    assert.equal(settings.text.hasKey, true);
    assert.equal(settings.image.hasKey, false);

    settings = await storage.saveSettings({ image });
    assert.equal(settings.text.endpoint, text.endpoint);
    assert.equal(settings.image.endpoint, image.endpoint);

    settings = await storage.saveSettings({ text: { ...text, key: "" } });
    assert.equal(settings.text.hasKey, true);
    assert.equal((await storage.config("text")).key, text.key);
    assert.equal((await storage.config("image")).key, image.key);

    await assert.rejects(
      storage.saveSettings({ text: { endpoint: "https://other.example.com/v1/chat/completions", model: text.model, key: "" } }),
      /重新填写/u
    );

    settings = await storage.saveSettings({ image: { endpoint: "", model: "", key: "", clearKey: true } });
    assert.equal(settings.text.endpoint, text.endpoint);
    assert.equal(settings.image.endpoint, "");

    const libraries = await storage.saveLibrary({ name: "品牌资料" });
    const libraryId = libraries[0].id;
    await storage.saveDocuments({
      libraryId,
      documents: [
        { name: "品牌规范", text: "品牌固定表述：不夸大收益，语气克制，重点交代真实体验。" },
        { name: "无关资料", text: "一段与该次查询没有直接关系的产品清单。" }
      ]
    });
    const references = await storage.references(libraryId, "真实体验 品牌固定表述");
    assert.equal(references[0].name, "品牌规范");
    assert.match(references[0].excerpt, /不夸大收益/u);

    const savedDraft = await storage.saveDraft({
      mode: "generate",
      idea: "周末城市散步".repeat(100),
      imageBrief: "清晨街道与树影，纪实摄影风格",
      title: "城市散步指南",
      description: "沿着街区慢慢走",
      hashtags: "#城市散步",
      imageCount: "3",
      imageSize: "1080x1920",
      visibility: "private",
      declaration: "ai",
      allowSave: "true",
      publishMode: "now",
      coverImageIndex: 1,
      coverExplicit: true,
      musicCandidates: [
        { title: "城市夜行", artist: "测试歌手", reason: "节奏和夜间散步场景匹配" }
      ],
      imagePrompts: ["城市清晨街道", "树影下的行人"],
      generationPending: true,
      generation: {
        textStatus: "ready",
        imageStatus: "partial",
        failures: [{ index: 1, message: "第二张失败" }]
      },
      preferencesVersion: 4,
      ignored: "not persisted"
    });
    assert.equal(savedDraft.mode, "generate");
    assert.equal(savedDraft.ignored, undefined);
    assert.equal(savedDraft.declaration, "ai");
    assert.equal(savedDraft.preferencesVersion, 4);
    assert.equal(savedDraft.coverImageIndex, 1);
    assert.equal(savedDraft.coverExplicit, true);
    assert.equal(savedDraft.musicCandidates[0].artist, "测试歌手");
    assert.equal(savedDraft.imageBrief, "清晨街道与树影，纪实摄影风格");
    assert.equal(savedDraft.imagePrompts.length, 2);
    assert.equal(savedDraft.generationPending, true);
    assert.equal(savedDraft.idea.length, 500);
    assert.equal(savedDraft.generation.textStatus, "ready");
    assert.equal(savedDraft.generation.imageStatus, "partial");
    assert.equal(savedDraft.generation.failures[0].index, 1);
    assert.ok(savedDraft.updatedAt > 0);
    assert.equal((await storage.draft()).title, "城市散步指南");

    await storage.saveDraftAssets({
      images: [{ name: "generated.png", type: "image/png", bytes: png, role: "generated", promptIndex: 3, lastModified: 123 }],
      coverImageIndex: 0,
      coverExplicit: true
    });
    const assets = await storage.draftAssets();
    assert.equal(assets.images.length, 1);
    assert.equal(assets.images[0].name, "generated.png");
    assert.equal(assets.images[0].role, "generated");
    assert.equal(assets.images[0].promptIndex, 3);
    assert.equal(assets.images[0].bytes.length, png.length);
    assert.equal(assets.coverExplicit, true);

    await storage.saveTrendSnapshot({
      source: "百度热搜 / 微博热搜 / 抖音热搜 / 游戏热门榜",
      aiEnhanced: false,
      queriedAt: 1760000000000,
      ideas: [{
        source: "百度热搜｜测试热点",
        sourceTitle: "测试热点原榜标题",
        title: "测试热点",
        summary: "测试热点简介，交代事件主体与讨论方向。",
        brief: "事实与讨论点：测试事件已经发生，关键数据为 10 比 8。",
        imagePrompt: "测试事件现场，写实纪实摄影",
        heat: "100万",
        heatScore: 98,
        favorite: true,
        favoritedAt: 1760000000500,
        verification: "verified",
        researchedAt: 1760000001000,
        sources: [{ source: "测试媒体", title: "测试报道", url: "https://example.com/report" }]
      }]
    });
    const trends = await storage.trendSnapshot();
    assert.equal(trends.ideas.length, 1);
    assert.equal(trends.queriedAt, 1760000000000);
    assert.equal(trends.ideas[0].imagePrompt, "测试事件现场，写实纪实摄影");
    assert.equal(trends.ideas[0].summary.includes("事件主体"), true);
    assert.equal(trends.ideas[0].sourceTitle, "测试热点原榜标题");
    assert.equal(trends.ideas[0].favorite, true);
    assert.equal(trends.ideas[0].favoritedAt, 1760000000500);
    assert.equal(trends.ideas[0].verification, "verified");
    assert.equal(trends.ideas[0].sources[0].source, "测试媒体");

    await storage.clearDraft();
    assert.equal(await storage.draft(), null);
    assert.equal((await storage.draftAssets()).images.length, 0);
    assert.equal((await storage.trendSnapshot()).ideas.length, 1);
    console.log(JSON.stringify({
      ok: true,
      textPreserved: true,
      partialSave: true,
      draftPersisted: true,
      assetsPersisted: true,
      trendSnapshotPersisted: true,
      trendSnapshotSurvivesDraftClear: true,
      draftCleared: true
    }));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
