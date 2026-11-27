const desktop = window.desktop || null;
if (desktop) document.documentElement.classList.add("desktop-workbench");
if ("scrollRestoration" in history) history.scrollRestoration = "manual";

const state = {
  mode: "generate",
  images: [],
  urls: [],
  libraries: [],
  selectedLibrary: "",
  selectedKnowledge: "",
  researchSources: [],
  prompts: [],
  lastImagePrompts: [],
  sources: [],
  trendSnapshot: null,
  selectedTrendKey: "",
  dragIndex: null,
  coverExplicit: false,
  generation: null,
  testImageUrl: "",
  musicCandidates: [],
  musicReason: "",
  officialFilled: false,
  autoPublished: false,
  musicApplied: "",
  browserExpanded: false,
  verificationPending: false,
  busy: false,
  planReady: false,
  draftHydrated: false,
  clearingDraft: false,
  previewIndex: -1,
  restoreCoverIndex: null
};
const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const imageTypes = new Set(["image/png", "image/jpeg", "image/webp"]);
const maxImageBytes = 20 * 1024 * 1024;
const aiImageLimit = 2 * 1024 * 1024;
const maxImageCount = 9;
const briefLimit = 500;
const descriptionLimit = 500;
const fieldIds = { title: "title-input", description: "description-input", hashtags: "hashtags-input", music: "music-input" };
const rewriteFieldIds = { ...fieldIds, idea: "idea-input", imageBrief: "image-brief-input" };
const fieldLabels = { title: "作品标题", description: "作品描述", hashtags: "话题", music: "配乐建议", idea: "热点事实与讨论点", imageBrief: "生图提示词" };
let pendingRewriteField = "";
let pendingConfirmation = null;
let noticeTimer;
let draftSaveTimer;
let assetSaveTimer;
let draftSaveErrorShown = false;
let assetSaveErrorShown = false;
let trendPointer = null;
let suppressTrendClick = false;
const trendVerifyingKeys = new Set();
const trendResearchPromises = new Map();
let trendSnapshotSave = Promise.resolve();
let trendSnapshotSaveErrorShown = false;

function showNotice(title, text, tone = "warning") {
  clearTimeout(noticeTimer);
  $("#notice-title").textContent = title;
  $("#notice-text").textContent = text;
  $("#notice").dataset.tone = tone;
  $("#notice").hidden = false;
  noticeTimer = setTimeout(clearNotice, tone === "success" ? 5000 : 8000);
}

function clearNotice() {
  clearTimeout(noticeTimer);
  $("#notice").hidden = true;
}

function selectedValue(name) {
  return $(`input[name="${name}"]:checked`)?.value || "";
}

function errorMessage(error) {
  return (error?.message || String(error))
    .replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/iu, "")
    .replace(/^Error:\s*/iu, "")
    .trim();
}

function normalizedPrompts(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 9).map((item) => String(item || "").trim().slice(0, 1600)).filter(Boolean);
}

function normalizedResearchSources(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 6).map((item) => ({
    source: String(item?.source || "").trim().slice(0, 120),
    title: String(item?.title || "").trim().slice(0, 300),
    url: /^https:\/\//u.test(String(item?.url || "")) ? String(item.url).trim().slice(0, 1200) : ""
  })).filter(({ title, url }) => title && url);
}

function formatTrendQueryTime(value) {
  const time = Number(value);
  if (!Number.isFinite(time) || time <= 0) return "查询时间未知";
  return `查询时间：${new Date(time).toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  })}`;
}

function requireDesktop() {
  if (!desktop) throw new Error("请运行 npm run desktop，浏览器预览无法调用 AI 或自动填表。");
  return desktop;
}

function currentDraft() {
  return Object.fromEntries(Object.entries(fieldIds).map(([field, id]) => [field, $(`#${id}`).value]));
}

function normalizedMusicCandidates(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 5).map((candidate) => ({
    title: String(candidate?.title || "").trim().slice(0, 100),
    artist: String(candidate?.artist || "").trim().slice(0, 100),
    reason: String(candidate?.reason || "").trim().slice(0, 240)
  })).filter(({ title }) => title);
}

function descriptionLength(values = currentDraft()) {
  return values.description.trim().length;
}

function combinedDescriptionLength(values = currentDraft()) {
  return [values.description.trim(), values.hashtags.trim()].filter(Boolean).join("\n").length;
}

function hashtagCount(value) {
  const text = String(value || "").trim();
  if (!text) return 0;
  const tags = text.match(/#[^\s#]+/gu);
  const values = tags || text.split(/[\s,，、#]+/u).filter(Boolean);
  return new Set(values.map((tag) => tag.toLowerCase())).size;
}

function draftIsReady() {
  const values = currentDraft();
  return Boolean(values.title.trim() && values.description.trim() &&
    descriptionLength(values) <= descriptionLimit &&
    combinedDescriptionLength(values) <= 1000 &&
    hashtagCount(values.hashtags) <= 5);
}

function canFillCreator() {
  const generationIncomplete = state.mode === "generate" && state.generation &&
    state.generation.imageStatus !== "complete" &&
    state.generation.completed < state.generation.total;
  const generationFailed = state.generation?.textStatus === "failed";
  const planReady = state.mode !== "generate" || state.planReady;
  const scheduleReady = selectedValue("publish-mode") !== "scheduled" || Boolean($("#schedule-time").value);
  return Boolean(desktop && state.images.length && draftIsReady() && scheduleReady &&
    planReady && !generationIncomplete && !generationFailed && !state.busy);
}

function createGeneration(total = 0, overrides = {}) {
  return {
    textStatus: "idle",
    imageStatus: "idle",
    completed: 0,
    total: Math.max(0, Number(total) || 0),
    files: [],
    failures: [],
    textError: "",
    ...overrides
  };
}

function briefHasContent() {
  return Boolean($("#idea-input").value.trim() &&
    (state.mode === "existing" || $("#image-brief-input").value.trim()));
}

function draftValue() {
  const values = currentDraft();
  return {
    ...values,
    idea: $("#idea-input").value,
    imageBrief: $("#image-brief-input").value,
    trendDirection: $("#trend-direction").value,
    mode: state.mode,
    libraryId: state.selectedLibrary,
    imageCount: $("#image-count").value,
    imageSize: $("#image-size").value,
    visibility: selectedValue("visibility"),
    declaration: $("#declaration-select").value,
    allowSave: selectedValue("allow-save"),
    publishMode: selectedValue("publish-mode"),
    scheduleTime: $("#schedule-time").value,
    coverImageIndex: Number($("#cover-index").value || 0),
    coverExplicit: state.coverExplicit,
    musicCandidates: state.musicCandidates,
    imagePrompts: state.prompts.length ? state.prompts : state.lastImagePrompts,
    generationPending: Boolean(state.generation && state.generation.imageStatus !== "complete" &&
      (state.prompts.length || state.generation.failures.length || state.generation.completed < state.generation.total)),
    generation: state.generation ? {
      textStatus: state.generation.textStatus,
      imageStatus: state.generation.imageStatus,
      failures: state.generation.failures
    } : null,
    preferencesVersion: 4,
    updatedAt: Date.now()
  };
}

function saveDraft() {
  const draft = draftValue();
  localStorage.setItem("douyin-draft", JSON.stringify(draft));
  if (!desktop || !state.draftHydrated) return;
  clearTimeout(draftSaveTimer);
  draftSaveTimer = setTimeout(() => {
    desktop.saveDraft(draft).then(() => { draftSaveErrorShown = false; }).catch((error) => {
      if (draftSaveErrorShown) return;
      draftSaveErrorShown = true;
      showNotice("草稿保存失败", errorMessage(error));
    });
  }, 400);
}

function restoreRadio(name, value) {
  if (!value) return;
  const input = $(`input[name="${name}"][value="${CSS.escape(value)}"]`);
  if (input) input.checked = true;
}

function applyDraft(draft) {
  if (!draft || typeof draft !== "object") return;
  for (const [field, id] of Object.entries(fieldIds)) {
    if (typeof draft[field] === "string") $(`#${id}`).value = draft[field];
  }
  if (typeof draft.idea === "string") $("#idea-input").value = draft.idea;
  if (typeof draft.imageBrief === "string") $("#image-brief-input").value = draft.imageBrief;
  if (typeof draft.trendDirection === "string") $("#trend-direction").value = draft.trendDirection;
  if (draft.mode === "existing" || draft.mode === "generate") state.mode = draft.mode;
  if (typeof draft.libraryId === "string") state.selectedLibrary = draft.libraryId;
  if (typeof draft.imageCount === "string" && $(`#image-count option[value="${CSS.escape(draft.imageCount)}"]`)) $("#image-count").value = draft.imageCount;
  if (typeof draft.imageSize === "string" && $(`#image-size option[value="${CSS.escape(draft.imageSize)}"]`)) $("#image-size").value = draft.imageSize;
  const legacyPreferences = draft.preferencesVersion !== 4;
  restoreRadio("visibility", legacyPreferences && draft.visibility === "private" ? "public" : draft.visibility);
  $("#declaration-select").value = draft.declaration === "none" ? "none" : "ai";
  restoreRadio("allow-save", legacyPreferences ? "false" : draft.allowSave);
  restoreRadio("publish-mode", draft.publishMode);
  if (typeof draft.scheduleTime === "string") $("#schedule-time").value = draft.scheduleTime;
  state.musicCandidates = normalizedMusicCandidates(draft.musicCandidates);
  state.musicReason = state.musicCandidates[0]?.reason || "";
  state.lastImagePrompts = normalizedPrompts(draft.imagePrompts);
  const resumePending = draft.generationPending === true && state.lastImagePrompts.length > 0;
  state.prompts = resumePending ? [...state.lastImagePrompts] : [];
  state.generation = resumePending ? createGeneration(state.lastImagePrompts.length, {
    textStatus: draft.generation?.textStatus === "failed" ? "failed" : "ready",
    imageStatus: ["partial", "failed"].includes(draft.generation?.imageStatus)
      ? draft.generation.imageStatus
      : "partial",
    failures: Array.isArray(draft.generation?.failures)
      ? draft.generation.failures.map((failure) => ({
        index: Math.max(0, Math.min(8, Number.parseInt(failure?.index, 10) || 0)),
        message: String(failure?.message || "").trim().slice(0, 300)
      }))
      : []
  }) : null;
  if (Number.isInteger(draft.coverImageIndex)) state.restoreCoverIndex = draft.coverImageIndex;
  state.coverExplicit = draft.coverExplicit === true;
  state.planReady = draftIsReady();
}

async function restoreDraft() {
  let local = null;
  try {
    local = JSON.parse(localStorage.getItem("douyin-draft") || "null");
  } catch {}
  let remote = null;
  if (desktop) {
    try { remote = await desktop.getDraft(); } catch {}
  }
  const useRemote = remote && (!local?.updatedAt || Number(remote.updatedAt || 0) >= Number(local.updatedAt || 0));
  applyDraft(useRemote ? remote : local);
}

async function restoreDraftAssets() {
  if (!desktop) return;
  const stored = await desktop.getDraftAssets();
  if (!stored?.images?.length) return;
  let generatedFallbackIndex = 0;
  state.images = stored.images.map((asset) => {
    const bytes = asset.bytes instanceof Uint8Array ? asset.bytes : new Uint8Array(asset.bytes || []);
    const file = new File([bytes], asset.name, {
      type: asset.type,
      lastModified: Number(asset.lastModified) || Date.now()
    });
    file.imageRole = asset.role === "generated" ? "generated" : "reference";
    file.imagePromptIndex = asset.role === "generated"
      ? Number.isInteger(Number(asset.promptIndex))
        ? Math.max(0, Math.min(8, Number(asset.promptIndex)))
        : generatedFallbackIndex++
      : null;
    return file;
  });
  state.coverExplicit = stored.coverExplicit === true;
  state.restoreCoverIndex = Number.isInteger(stored.coverImageIndex) ? stored.coverImageIndex : state.restoreCoverIndex;
  if (state.generation) {
    const generated = state.images
      .filter((file) => file.imageRole === "generated")
      .sort((left, right) => Number(left.imagePromptIndex) - Number(right.imagePromptIndex));
    state.generation.files = generated;
    state.generation.completed = Math.min(generated.length, state.generation.total);
    const foundIndexes = new Set(generated.map((file) => Number(file.imagePromptIndex)));
    const previousFailures = new Map(state.generation.failures.map((failure) => [failure.index, failure.message]));
    state.generation.failures = Array.from({ length: state.generation.total }, (_value, index) => index)
      .filter((index) => !foundIndexes.has(index))
      .map((index) => ({ index, message: previousFailures.get(index) || "上次生成中断，可手动重试。" }));
    if (state.generation.completed >= state.generation.total) {
      state.prompts = [];
      state.generation.imageStatus = "complete";
      state.generation.failures = [];
    } else {
      state.generation.imageStatus = "partial";
    }
  }
}

function scheduleAssetSave() {
  if (!desktop || !state.draftHydrated || state.clearingDraft) return;
  clearTimeout(assetSaveTimer);
  assetSaveTimer = setTimeout(async () => {
    try {
      const images = await Promise.all(state.images.map(filePayload));
      await desktop.saveDraftAssets({
        images,
        coverImageIndex: Number($("#cover-index").value || 0),
        coverExplicit: state.coverExplicit
      });
      assetSaveErrorShown = false;
    } catch (error) {
      if (assetSaveErrorShown) return;
      assetSaveErrorShown = true;
      showNotice("作品图片保存失败", errorMessage(error));
    }
  }, 700);
}

function setButtonBusy(button, busy) {
  if (!button) return;
  const label = [...button.children].find((node) => node.tagName === "SPAN");
  if (busy) {
    button.dataset.previousLabel = label?.textContent || "";
    button.disabled = true;
    button.classList.add("is-busy");
    if (label) label.textContent = "处理中...";
  } else {
    button.classList.remove("is-busy");
    if (label && button.dataset.previousLabel) label.textContent = button.dataset.previousLabel;
    button.disabled = false;
    delete button.dataset.previousLabel;
  }
}

function selectSection(section) {
  const title = { compose: "AI 创作", knowledge: "知识库", settings: "AI 设置", about: "使用说明" }[section];
  $("#page-title").textContent = title;
  $(".header-status").hidden = section !== "compose";
  $("#clear-form").hidden = section !== "compose";
  $$("[data-nav]").forEach((item) => item.classList.toggle("active", item.dataset.nav === section));
  $$("[data-section]").forEach((node) => { node.hidden = node.dataset.section !== section; });
  if (state.browserExpanded) void setBrowserExpanded(false);
  if (section === "knowledge") renderKnowledge();
}

function renderGenerationStatus() {
  const node = $("#generation-status");
  const generation = state.generation;
  const textRetry = $("#retry-text-generation");
  if (!generation) {
    node.hidden = true;
    textRetry.hidden = true;
    return;
  }
  node.hidden = false;
  textRetry.hidden = true;
  textRetry.disabled = state.busy;
  if (generation.textStatus === "failed") {
    node.dataset.tone = "error";
    $("#generation-status-title").textContent = "文案生成失败";
    $("#generation-status-detail").textContent = generation.textError || "重试不会清除当前简报。";
    textRetry.hidden = false;
    return;
  }
  if (generation.imageStatus === "running") {
    node.dataset.tone = "warning";
    $("#generation-status-title").textContent = "正在生成作品图片";
    $("#generation-status-detail").textContent = `已完成 ${generation.completed} / ${generation.total} 张，失败项会在本轮结束后保留。`;
    return;
  }
  if (generation.imageStatus === "partial" || generation.imageStatus === "failed") {
    node.dataset.tone = "warning";
    $("#generation-status-title").textContent = "部分图片生成失败";
    const failureText = generation.failures.length
      ? generation.failures.slice(0, 2).map(({ index, message }) => `第 ${index + 1} 张：${message || "生成失败"}`).join("；")
      : "点击下方黑色按钮可继续生成失败图片";
    $("#generation-status-detail").textContent = `已完成 ${generation.completed} / ${generation.total} 张。${failureText}`;
    return;
  }
  if (generation.imageStatus === "complete") {
    node.dataset.tone = "success";
    $("#generation-status-title").textContent = "作品图文已生成";
    $("#generation-status-detail").textContent = `${generation.completed} 张图片已就绪，可检查后填入官方发布页。`;
    return;
  }
  node.dataset.tone = "default";
  $("#generation-status-title").textContent = "文案已生成";
  $("#generation-status-detail").textContent = "正在准备图片任务。";
}

function renderStatus() {
  const values = currentDraft();
  const descriptionChars = descriptionLength(values);
  const combinedLength = combinedDescriptionLength(values);
  const topics = hashtagCount(values.hashtags);
  const infoReady = draftIsReady();
  const hasImages = state.images.length > 0;
  const canFill = canFillCreator();

  $("#title-count").textContent = `${values.title.length} / 20`;
  $("#description-count").textContent = `${descriptionChars} / ${descriptionLimit}`;
  $("#idea-count").textContent = `${$("#idea-input").value.length} / ${briefLimit} 字`;
  $("#image-brief-count").textContent = `${$("#image-brief-input").value.length} / ${briefLimit} 字`;
  $("#description-count").classList.toggle("limit-warning", descriptionChars > descriptionLimit || combinedLength > 1000);
  $("#hashtags-count").textContent = `${topics} / 5`;
  $("#hashtags-count").classList.toggle("limit-warning", topics > 5);
  $("#music-help").textContent = state.musicApplied
    ? `已应用：${state.musicApplied}`
    : values.music.trim() || (state.planReady ? "模型未给出配乐建议" : "等待 AI 生成");
  $("#music-reason").hidden = !state.musicReason;
  $("#music-reason").textContent = state.musicReason ? `内容匹配理由：${state.musicReason}` : "";
  $("#asset-count").textContent = hasImages ? `已添加 ${state.images.length} 张图片` : "尚未添加图片";
  $("#assets-state").textContent = hasImages ? `${state.images.length} 张图片 · 已就绪` : "0 张图片";
  $("#info-state").textContent = infoReady ? "标题与正文已准备" : state.planReady ? "还有字段需要补充" : "等待生成";
  $("#official-state").textContent = state.verificationPending
    ? "需要完成安全验证"
    : state.autoPublished
      ? "自动发布成功"
      : state.officialFilled
      ? "已填入，待确认发布"
      : state.browserExpanded
        ? "已打开"
        : "未打开";
  $("#sidebar-browser-state").textContent = state.browserExpanded ? "本地服务 · 已连接" : "本地服务 · 未连接";
  $(".sidebar-foot .status-light").classList.toggle("connected", state.browserExpanded);
  $("#verification-notice").hidden = !desktop || !state.verificationPending;
  $("#browser-toggle").setAttribute("aria-expanded", String(state.browserExpanded));
  $("#browser-toggle-label").textContent = state.browserExpanded ? "收起官方发布页" : "打开官方发布页";
  $('[data-step="info"]').classList.toggle("done", infoReady);
  $('[data-step="assets"]').classList.toggle("done", hasImages);
  $('[data-step="official"]').classList.toggle("done", state.browserExpanded || state.officialFilled);
  $(".status-message").classList.toggle("ready", canFill);
  $("#auto-publish").disabled = !desktop || state.busy;
  $("#fill-creator").disabled = !canFill;
  $("#generate-basics").disabled = !desktop || state.busy || !briefHasContent();
  const fillLabel = $("#fill-creator span");
  if (fillLabel) fillLabel.textContent = state.officialFilled ? "重新填入官方页" : "填入官方发布页";

  if (!state.busy) {
    if (descriptionChars > descriptionLimit) $("#publish-hint").textContent = "作品描述不能超过 500 字。";
    else if (combinedLength > 1000) $("#publish-hint").textContent = "描述与话题合计不能超过 1000 字。";
    else if (topics > 5) $("#publish-hint").textContent = "话题最多添加 5 个。";
    else if (state.autoPublished) $("#publish-hint").textContent = "作品已通过一键自动发布流程提交。";
    else if (state.officialFilled) $("#publish-hint").textContent = "内容已填入官方发布页，请核对后手动发布。";
    else if (canFill) $("#publish-hint").textContent = "文案与素材已准备，可以填入官方发布页。";
    else if (infoReady && $(".header-status") && selectedValue("publish-mode") === "scheduled" && !$("#schedule-time").value) $("#publish-hint").textContent = "请设置有效的定时发布时间。";
    else if (infoReady) $("#publish-hint").textContent = "添加作品图片后即可填入官方发布页。";
    else if (state.planReady) $("#publish-hint").textContent = "补全标题和描述后继续。";
    else if (state.generation?.textStatus === "failed") $("#publish-hint").textContent = "文案生成失败，简报仍已保留，可直接重试。";
    else if (briefHasContent()) $("#publish-hint").textContent = "简报已填写，可以生成作品图文。";
    else if ($("#idea-input").value.trim()) $("#publish-hint").textContent = "补充生图提示词后直接生成。";
    else $("#publish-hint").textContent = "填写创作简报后生成作品图文。";
  }

  $("#draft-state").textContent = state.busy ? "处理中" : state.autoPublished ? "已发布" : state.officialFilled ? "已填表" : state.generation?.textStatus === "failed" ? "生成失败" : state.planReady && hasImages ? "待填表" : state.planReady ? "待配图" : briefHasContent() ? "待生成" : $("#idea-input").value.trim() ? "待补充" : "待开始";
  renderGenerationStatus();
  updateGenerationAction();
}

function syncDraftState() {
  state.officialFilled = false;
  state.autoPublished = false;
  saveDraft();
  renderStatus();
}

async function runBusy(button, task) {
  if (state.busy) return;
  state.busy = true;
  document.body.setAttribute("aria-busy", "true");
  setButtonBusy(button, true);
  renderStatus();
  try {
    return await task();
  } catch (error) {
    showNotice("操作未完成", errorMessage(error));
    throw error;
  } finally {
    state.busy = false;
    document.body.removeAttribute("aria-busy");
    setButtonBusy(button, false);
    renderStatus();
  }
}

function applyBrowserStatus(status) {
  state.browserExpanded = Boolean(status.browserExpanded);
  state.verificationPending = Boolean(status.verificationPending);
  renderStatus();
  if (status.error) showNotice("内嵌浏览器出错", status.error);
}

async function setBrowserExpanded(expanded) {
  if (!desktop) {
    showNotice("请使用桌面程序", "浏览器预览只能编辑草稿，请运行 npm run desktop 使用自动填表。");
    return;
  }
  try {
    applyBrowserStatus(await desktop.setBrowserExpanded(expanded));
  } catch (error) {
    showNotice("内嵌浏览器出错", errorMessage(error));
  }
}

function updateCoverSelection() {
  const cover = $("#cover-index");
  const index = Math.max(0, Number(cover.value || 0));
  $("#cover-control").hidden = !state.images.length;
  $$(".asset-item[data-image-index]").forEach((tile) => {
    const selected = Number(tile.dataset.imageIndex) === index;
    tile.classList.toggle("is-cover", selected);
    const badge = tile.querySelector(".cover-badge");
    if (badge) badge.hidden = !selected;
  });
}

function reorderImages(from, to) {
  if (!Number.isInteger(from) || from < 0 || from >= state.images.length) return;
  const target = Math.max(0, Math.min(Number(to), state.images.length - 1));
  if (!Number.isInteger(target) || from === target) return;
  const cover = $("#cover-index");
  let coverIndex = state.coverExplicit ? Number(cover.value || 0) : 0;
  const [moved] = state.images.splice(from, 1);
  state.images.splice(target, 0, moved);
  if (state.coverExplicit) {
    if (coverIndex === from) coverIndex = target;
    else if (from < coverIndex && target >= coverIndex) coverIndex -= 1;
    else if (from > coverIndex && target <= coverIndex) coverIndex += 1;
  }
  cover.value = String(coverIndex);
  renderFiles();
}

function renderFiles() {
  state.urls.forEach((url) => URL.revokeObjectURL(url));
  state.urls = state.images.map((file) => URL.createObjectURL(file));
  const list = $("#asset-list");
  list.replaceChildren();
  const cover = $("#cover-index");
  const previous = Number.isInteger(state.restoreCoverIndex)
    ? state.restoreCoverIndex
    : state.coverExplicit ? Number(cover.value || 0) : 0;
  cover.replaceChildren();
  state.images.forEach((file, index) => cover.add(new Option(`第 ${index + 1} 张 · ${file.name}`, String(index))));
  if (state.images.length) cover.value = String(Math.min(previous, state.images.length - 1));
  state.restoreCoverIndex = null;
  for (let index = 0; index < maxImageCount; index++) {
    const file = state.images[index];
    if (file) {
      const item = document.createElement("div");
      item.className = "asset-item";
      item.dataset.imageIndex = String(index);
      item.setAttribute("role", "group");
      item.setAttribute("aria-label", `第 ${index + 1} 张图片，可拖动排序`);
      item.draggable = true;
      const image = document.createElement("img");
      image.alt = `素材 ${index + 1}`;
      image.src = state.urls[index];
      const number = document.createElement("span");
      number.className = "asset-number";
      number.textContent = index + 1;
      const coverBadge = document.createElement("span");
      coverBadge.className = "cover-badge";
      coverBadge.textContent = "封面";
      coverBadge.hidden = true;
      const zoom = document.createElement("span");
      zoom.className = "asset-zoom";
      zoom.innerHTML = "<i data-lucide=\"maximize-2\"></i>";
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "asset-remove";
      remove.setAttribute("aria-label", `移除第 ${index + 1} 张图片`);
      remove.textContent = "×";
      remove.addEventListener("click", () => {
        const coverIndex = Number(cover.value || 0);
        state.images.splice(index, 1);
        if (coverIndex === index) state.coverExplicit = false;
        const nextCover = !state.coverExplicit ? 0 : index < coverIndex ? coverIndex - 1 : coverIndex;
        cover.value = String(Math.max(0, Math.min(nextCover, state.images.length - 1)));
        renderFiles();
      });
      item.addEventListener("click", (event) => {
        if (event.target.closest("button")) return;
        openImagePreview(index);
      });
      item.addEventListener("dragstart", (event) => {
        state.dragIndex = index;
        item.classList.add("is-dragging");
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", String(index));
      });
      item.addEventListener("dragend", () => {
        state.dragIndex = null;
        item.classList.remove("is-dragging");
        $$(".asset-item").forEach((tile) => tile.classList.remove("drag-over"));
        list.classList.remove("dragging");
      });
      item.addEventListener("dragover", (event) => {
        if (state.dragIndex === null || state.dragIndex === index) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        item.classList.add("drag-over");
      });
      item.addEventListener("dragleave", () => item.classList.remove("drag-over"));
      item.addEventListener("drop", (event) => {
        if (state.dragIndex === null) return;
        event.preventDefault();
        event.stopPropagation();
        const from = state.dragIndex;
        state.dragIndex = null;
        reorderImages(from, index);
      });
      item.append(image, number, coverBadge, zoom, remove);
      list.append(item);
    } else {
      const empty = document.createElement("button");
      empty.type = "button";
      empty.className = "asset-item empty";
      empty.setAttribute("aria-label", `添加第 ${index + 1} 张图片`);
      empty.innerHTML = "<i data-lucide=\"plus\"></i><span></span>";
      empty.querySelector("span").textContent = index === state.images.length ? "添加图片" : String(index + 1).padStart(2, "0");
      empty.addEventListener("click", () => openImagePicker());
      empty.addEventListener("dragover", (event) => {
        if (state.dragIndex === null) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        empty.classList.add("drag-over");
      });
      empty.addEventListener("dragleave", () => empty.classList.remove("drag-over"));
      empty.addEventListener("drop", (event) => {
        if (state.dragIndex === null) return;
        event.preventDefault();
        event.stopPropagation();
        const from = state.dragIndex;
        state.dragIndex = null;
        reorderImages(from, state.images.length - 1);
      });
      list.append(empty);
    }
  }
  $("#remove-all-images").hidden = !state.images.length;
  updateCoverSelection();
  if ($("#image-preview-dialog").open) syncImagePreview();
  scheduleAssetSave();
  if (window.lucide) window.lucide.createIcons();
  renderStatus();
}

function syncImagePreview() {
  const dialog = $("#image-preview-dialog");
  const total = state.images.length;
  if (!total) {
    if (dialog.open) dialog.close();
    state.previewIndex = -1;
    return;
  }
  state.previewIndex = Math.max(0, Math.min(Number(state.previewIndex), total - 1));
  const file = state.images[state.previewIndex];
  const coverIndex = Number($("#cover-index").value || 0);
  $("#image-preview-img").src = state.urls[state.previewIndex] || "";
  $("#image-preview-img").alt = file.name || `作品图片 ${state.previewIndex + 1}`;
  $("#image-preview-name").textContent = file.name;
  $("#image-preview-position").textContent = `${state.previewIndex + 1} / ${total}`;
  $("#image-preview-prev").disabled = state.previewIndex === 0;
  $("#image-preview-next").disabled = state.previewIndex === total - 1;
  const coverButton = $("#image-preview-cover");
  const isCover = coverIndex === state.previewIndex;
  coverButton.disabled = isCover;
  coverButton.querySelector("span").textContent = isCover ? "当前封面" : "设为封面";
}

function openImagePreview(index) {
  if (!state.images[index]) return;
  state.previewIndex = index;
  const dialog = $("#image-preview-dialog");
  syncImagePreview();
  if (!dialog.open) dialog.showModal();
}

async function savePreviewImage() {
  const file = state.images[state.previewIndex];
  if (!file) return;
  if (!desktop) {
    const link = document.createElement("a");
    link.href = state.urls[state.previewIndex];
    link.download = file.name || `作品图片-${state.previewIndex + 1}`;
    link.click();
    showNotice("图片已开始下载", "浏览器将把当前图片保存到默认下载目录。", "success");
    return;
  }
  await runBusy($("#image-preview-save"), async () => {
    const result = await desktop.saveImage({
      name: file.name || `作品图片-${state.previewIndex + 1}`,
      type: file.type,
      bytes: new Uint8Array(await file.arrayBuffer())
    });
    if (result?.saved) showNotice("图片已保存", result.path, "success");
  });
}

function moveImagePreview(offset) {
  const next = state.previewIndex + offset;
  if (next < 0 || next >= state.images.length) return;
  state.previewIndex = next;
  syncImagePreview();
}

function addFiles(files) {
  const supported = files.filter((file) => imageTypes.has(file.type) && file.size > 0 && file.size <= maxImageBytes);
  const seen = new Set(state.images.map((file) => `${file.name}:${file.size}:${file.lastModified}`));
  const unique = supported.filter((file) => {
    const key = `${file.name}:${file.size}:${file.lastModified}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  unique.forEach((file) => { file.imageRole = "reference"; });
  const next = [...state.images, ...unique];
  state.images = next.slice(0, maxImageCount);
  renderFiles();
  if (supported.length !== files.length || next.length > maxImageCount) showNotice("部分图片未添加", "九宫格最多添加 9 张图片，每张不超过 20 MB。");
}

async function openImagePicker() {
  if (state.busy) return;
  if (!desktop) {
    imageInput.click();
    return;
  }
  try {
    const selected = await desktop.chooseImages();
    if (!selected?.length) return;
    addFiles(selected.map((image) => new File(
      [image.bytes],
      image.name,
      { type: image.type, lastModified: Date.now() }
    )));
  } catch (error) {
    showNotice("无法添加图片", errorMessage(error));
  }
}

async function filePayload(file) {
  return {
    name: file.name,
    type: file.type,
    bytes: new Uint8Array(await file.arrayBuffer()),
    role: file.imageRole || "reference",
    promptIndex: Number.isInteger(file.imagePromptIndex) ? file.imagePromptIndex : 0
  };
}

async function aiImagePayload(file) {
  if (file.size <= aiImageLimit) return filePayload(file);
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 1400 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", .78));
    return filePayload(new File([blob], `${file.name}.jpg`, { type: "image/jpeg" }));
  } catch {
    return filePayload(file);
  }
}

async function fitGeneratedImage(result, size) {
  const original = {
    bytes: result.bytes instanceof Uint8Array ? result.bytes : new Uint8Array(result.bytes || []),
    type: result.type || "image/png",
    extension: result.extension || "png"
  };
  const [targetWidth, targetHeight] = String(size || "").split("x").map(Number);
  if (!targetWidth || !targetHeight || !original.bytes.length) return original;
  let source;
  let sourceWidth;
  let sourceHeight;
  let cleanup = () => {};
  try {
    const blob = new Blob([original.bytes], { type: original.type });
    try {
      const bitmap = await createImageBitmap(blob);
      source = bitmap;
      sourceWidth = bitmap.width;
      sourceHeight = bitmap.height;
      cleanup = () => bitmap.close();
    } catch {
      const url = URL.createObjectURL(blob);
      const image = new Image();
      image.src = url;
      await image.decode();
      source = image;
      sourceWidth = image.naturalWidth;
      sourceHeight = image.naturalHeight;
      cleanup = () => URL.revokeObjectURL(url);
    }
    if (sourceWidth === targetWidth && sourceHeight === targetHeight) {
      cleanup();
      return original;
    }
    const scale = Math.max(targetWidth / sourceWidth, targetHeight / sourceHeight);
    const drawWidth = Math.max(1, Math.round(sourceWidth * scale));
    const drawHeight = Math.max(1, Math.round(sourceHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const context = canvas.getContext("2d", { alpha: false });
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(source, Math.round((targetWidth - drawWidth) / 2), Math.round((targetHeight - drawHeight) / 2), drawWidth, drawHeight);
    cleanup();
    cleanup = () => {};
    const outputBlob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!outputBlob) return original;
    return {
      bytes: new Uint8Array(await outputBlob.arrayBuffer()),
      type: "image/png",
      extension: "png"
    };
  } catch {
    cleanup();
    return original;
  }
}

function imagesForAiReference() {
  return state.mode === "existing"
    ? state.images
    : state.images.filter((file) => file.imageRole !== "generated");
}

function renderMode() {
  $$("[data-mode]").forEach((item) => {
    const active = item.dataset.mode === state.mode;
    item.classList.toggle("active", active);
    item.setAttribute("aria-selected", String(active));
  });
  $("#count-setting").hidden = state.mode !== "generate";
  $("#size-setting").hidden = state.mode !== "generate";
  $("#image-brief-field").hidden = state.mode !== "generate";
  $("#mode-caption").textContent = state.mode === "generate" ? "AI 生成 1 - 9 张图片" : "分析已上传图片并生成文案";
  $("#asset-help").textContent = state.mode === "generate" ? "可选参考图，生成后自动替换为 AI 图片" : "上传要发布的作品图片，最多 9 张";
  updateGenerationAction();
  renderStatus();
}

function updateGenerationAction() {
  const button = $("#generate-basics");
  const label = button.querySelector("span");
  if (!label || state.busy) return;
  const total = state.generation?.total || state.prompts.length || state.lastImagePrompts.length;
  const completed = state.generation?.completed || 0;
  if (state.mode === "existing") {
    label.textContent = "生成作品文案";
  } else if (state.generation?.textStatus === "failed") {
    label.textContent = "重试生成作品图文";
  } else if (state.generation && ["partial", "failed"].includes(state.generation.imageStatus) && completed < total) {
    label.textContent = `重试失败图片（${completed}/${total}）`;
  } else if (state.generation && completed < total) {
    label.textContent = completed > 0 ? `继续生成作品图文（${completed}/${total}）` : "生成作品图文";
  } else if (state.lastImagePrompts.length) {
    label.textContent = "重新生成全部图文";
  } else {
    label.textContent = "生成作品图文";
  }
}

function resetGeneration() {
  state.prompts = [];
  state.lastImagePrompts = [];
  state.generation = null;
  updateGenerationAction();
}

function invalidateCompositionPlan() {
  if (state.generation) {
    state.prompts = [];
    state.generation = null;
  }
  state.planReady = false;
  updateGenerationAction();
  syncDraftState();
}

function renderLibraries() {
  const select = $("#library-select");
  select.replaceChildren(new Option("不使用知识库", ""));
  state.libraries.forEach((library) => select.add(new Option(`${library.name} · ${library.documents.length} 份`, library.id)));
  select.value = state.selectedLibrary;
  if (select.value !== state.selectedLibrary) {
    state.selectedLibrary = "";
    select.value = "";
  }
}

function renderKnowledge() {
  const list = $("#library-list");
  list.replaceChildren();
  state.libraries.forEach((library) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `library-item${library.id === state.selectedKnowledge ? " selected" : ""}`;
    button.innerHTML = "<strong></strong><span></span>";
    button.querySelector("strong").textContent = library.name;
    button.querySelector("span").textContent = `${library.documents.length} 份文档`;
    button.addEventListener("click", () => {
      state.selectedKnowledge = library.id;
      renderKnowledge();
    });
    list.append(button);
  });
  $("#library-empty").hidden = Boolean(state.libraries.length);
  const library = state.libraries.find(({ id }) => id === state.selectedKnowledge);
  $("#knowledge-empty").hidden = Boolean(library);
  $("#document-editor").hidden = !library;
  $("#delete-library").hidden = !library;
  if (!library) {
    $("#knowledge-title").textContent = "选择一个知识库";
    return;
  }
  $("#knowledge-title").textContent = library.name;
  const docs = $("#document-list");
  docs.replaceChildren();
  library.documents.forEach((doc) => {
    const row = document.createElement("div");
    row.className = "document-row";
    row.innerHTML = "<span></span><button class=\"text-button\" type=\"button\">删除</button>";
    row.querySelector("span").textContent = `${doc.name} · ${doc.length} 字`;
    row.querySelector("button").addEventListener("click", () => deleteDocument(doc.id).catch((error) => showNotice("文档未删除", errorMessage(error))));
    docs.append(row);
  });
}

async function refreshLibraries() {
  state.libraries = await requireDesktop().listKnowledge();
  renderLibraries();
  renderKnowledge();
}

function askConfirmation({ title, text, label = "确认", danger = true }) {
  const dialog = $("#confirm-dialog");
  $("#confirm-title").textContent = title;
  $("#confirm-text").textContent = text;
  $("#confirm-accept").textContent = label;
  $("#confirm-accept").classList.toggle("danger-button", danger);
  if (dialog.open) resolveConfirmation(false);
  return new Promise((resolve) => {
    pendingConfirmation = resolve;
    dialog.showModal();
  });
}

function resolveConfirmation(result) {
  const resolve = pendingConfirmation;
  pendingConfirmation = null;
  if ($("#confirm-dialog").open) $("#confirm-dialog").close();
  resolve?.(result);
}

function openLibraryDialog() {
  $("#library-dialog").showModal();
  $("#library-name-input").value = "";
  setTimeout(() => $("#library-name-input").focus(), 30);
}

async function saveLibrary(name) {
  const libraries = await requireDesktop().saveKnowledgeLibrary({ name });
  state.libraries = libraries;
  state.selectedKnowledge = libraries.find((item) => item.name === name)?.id || "";
  state.selectedLibrary = state.selectedKnowledge;
  renderLibraries();
  renderKnowledge();
  syncDraftState();
  showNotice("知识库已创建", `已创建「${name}」。`, "success");
}

async function saveDocument() {
  const name = $("#document-name").value.trim();
  const text = $("#document-text").value.trim();
  if (!name || !text) {
    showNotice("文档信息不完整", "请填写文档名称和内容。");
    return;
  }
  state.libraries = await requireDesktop().saveKnowledgeDocuments({ libraryId: state.selectedKnowledge, documents: [{ name, text }] });
  $("#document-name").value = "";
  $("#document-text").value = "";
  $("#document-file").value = "";
  renderLibraries();
  renderKnowledge();
  showNotice("文档已保存", "后续生成时可以选择该知识库。", "success");
}

async function deleteDocument(documentId) {
  const confirmed = await askConfirmation({
    title: "删除这份文档？",
    text: "删除后无法恢复，但不会影响知识库中的其他文档。",
    label: "删除文档"
  });
  if (!confirmed) return;
  state.libraries = await requireDesktop().deleteKnowledge({ libraryId: state.selectedKnowledge, documentId });
  renderLibraries();
  renderKnowledge();
  showNotice("文档已删除", "知识库已更新。", "success");
}

async function loadDocumentFile(event) {
  const file = event.target.files[0];
  if (!file) return;
  $("#document-name").value = file.name;
  $("#document-text").value = await file.text();
}

function resetFormFields() {
  for (const id of Object.values(fieldIds)) $(`#${id}`).value = "";
  $("#idea-input").value = "";
  $("#image-brief-input").value = "";
  $("#trend-direction").value = "";
  $("#draft-source").textContent = "尚未生成内容";
  $("#image-count").value = "1";
  $("#image-size").value = "1080x1920";
  $("#library-select").value = "";
  restoreRadio("visibility", "public");
  $("#declaration-select").value = "ai";
  restoreRadio("allow-save", "false");
  restoreRadio("publish-mode", "now");
  $("#schedule-time").value = "";
  state.mode = "generate";
  state.images = [];
  state.urls.forEach((url) => URL.revokeObjectURL(url));
  state.urls = [];
  state.selectedLibrary = "";
  state.researchSources = [];
  state.sources = [];
  state.prompts = [];
  state.lastImagePrompts = [];
  state.generation = null;
  state.dragIndex = null;
  state.coverExplicit = false;
  state.restoreCoverIndex = null;
  state.musicCandidates = [];
  state.musicReason = "";
  state.musicApplied = "";
  state.selectedTrendKey = "";
  state.planReady = false;
  state.officialFilled = false;
  state.autoPublished = false;
  if (state.trendSnapshot?.ideas?.length) renderTrendIdeas(state.trendSnapshot);
  if ($("#image-preview-dialog").open) $("#image-preview-dialog").close();
}

async function clearForm() {
  const confirmed = await askConfirmation({
    title: "清空当前表单？",
    text: "标题、正文、话题、配乐、发布设置和本地图片都会被清除。热点快照、AI 配置和知识库会保留。",
    label: "清空表单"
  });
  if (!confirmed) return;
  await runBusy($("#clear-form"), async () => {
    clearTimeout(draftSaveTimer);
    clearTimeout(assetSaveTimer);
    if (state.browserExpanded) await setBrowserExpanded(false);
    if (desktop) await desktop.clearDraft();
    localStorage.removeItem("douyin-draft");
    state.clearingDraft = true;
    try {
      resetFormFields();
      renderMode();
      renderFiles();
      renderPublishMode();
      renderStatus();
    } finally {
      state.clearingDraft = false;
    }
    draftSaveErrorShown = false;
    assetSaveErrorShown = false;
    showNotice("表单已清空", "本地草稿和作品图片已删除。", "success");
  });
}

function setDraft(draft) {
  for (const [field, id] of Object.entries(fieldIds)) $(`#${id}`).value = draft[field] || "";
  syncDraftState();
}

function renderPublishMode() {
  const scheduled = selectedValue("publish-mode") === "scheduled";
  $("#schedule-time").hidden = !scheduled;
  if (scheduled) {
    const now = new Date(Date.now() + 60 * 60 * 1000);
    const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    $("#schedule-time").min = local;
    if (!$("#schedule-time").value) $("#schedule-time").value = local;
  }
  renderStatus();
}

function selectedTrendContext() {
  return state.trendSnapshot?.ideas?.find((idea) => trendIdeaKey(idea) === state.selectedTrendKey) || null;
}

function updateSelectedTrend(patch) {
  if (!patch || !state.selectedTrendKey) return;
  const idea = selectedTrendContext();
  if (!idea) return;
  mergeTrendIdea({ ...idea, ...patch });
  renderTrendIdeas(state.trendSnapshot);
  void queueTrendSnapshotSave(state.trendSnapshot);
}

function openRewriteDialog(field) {
  pendingRewriteField = field;
  $("#rewrite-field-name").textContent = ` · ${fieldLabels[field]}`;
  $("#rewrite-direction").value = "";
  $("#rewrite-dialog").showModal();
  setTimeout(() => $("#rewrite-direction").focus(), 30);
}

async function rewriteField(field, direction) {
  const client = requireDesktop();
  await runBusy(null, async () => {
    const images = await Promise.all(imagesForAiReference().map(aiImagePayload));
    const value = await client.rewriteAi({
      field,
      idea: $("#idea-input").value,
      imageBrief: $("#image-brief-input").value,
      direction,
      draft: currentDraft(),
      imagePrompts: state.lastImagePrompts,
      imageContext: {
        count: state.images.length,
        size: $("#image-size").value,
        names: state.images.map((file) => file.name)
      },
      publishSettings: {
        visibility: selectedValue("visibility"),
        declaration: $("#declaration-select").value,
        allowSave: selectedValue("allow-save"),
        publishMode: selectedValue("publish-mode"),
        scheduleTime: $("#schedule-time").value
      },
      libraryId: state.selectedLibrary,
      images,
      topic: selectedTrendContext()
    });
    $(`#${rewriteFieldIds[field]}`).value = value;
    if (field === "music") {
      const parts = value.split(/\s*[-–—]\s*/u);
      state.musicCandidates = [{ title: parts[0] || value, artist: parts.slice(1).join(" - "), reason: "根据当前正文重新匹配" }];
      state.musicReason = state.musicCandidates[0].reason;
    }
    if (field === "idea" || field === "imageBrief") {
      invalidateCompositionPlan();
      updateSelectedTrend(field === "idea" ? {
        brief: value,
        verification: "verified",
        researchedAt: Date.now()
      } : {
        imagePrompt: value
      });
    } else {
      state.planReady = true;
      syncDraftState();
    }
    showNotice("字段已重新生成", `请检查新的${fieldLabels[field]}。`, "success");
  });
}

function applyPlanResult(result) {
  setDraft(result.draft);
  if (result.imageBrief) $("#image-brief-input").value = result.imageBrief;
  state.musicCandidates = normalizedMusicCandidates(result.musicCandidates);
  state.musicReason = state.musicCandidates[0]?.reason || "";
  state.lastImagePrompts = normalizedPrompts(result.prompts);
  state.prompts = [...state.lastImagePrompts];
  state.sources = result.sources || [];
  state.generation = state.mode === "generate"
    ? createGeneration(state.prompts.length, { textStatus: "ready", imageStatus: "idle" })
    : null;
  state.planReady = true;
  syncDraftState();
  const sourceNotes = [];
  const researchNames = [...new Set(state.researchSources.map(({ source }) => source))].filter(Boolean);
  if (researchNames.length) sourceNotes.push(`权威资料：${researchNames.join("、")}`);
  if (state.sources.length) sourceNotes.push(`知识库引用：${state.sources.join("、")}`);
  $("#draft-source").textContent = sourceNotes.length ? sourceNotes.join(" · ") : "未使用知识库或外部资料";
  updateGenerationAction();
  renderStatus();
}

async function requestCompositionPlan(client) {
  const idea = $("#idea-input").value.trim();
  if (!idea) throw new Error("请先填写热点事实与讨论点。");
  if (state.mode === "existing" && !state.images.length) throw new Error("有图生文模式请先上传作品图片。");
  const aiImages = await Promise.all(imagesForAiReference().map(aiImagePayload));
  const result = await client.planAi({
    idea,
    imageBrief: $("#image-brief-input").value.trim(),
    mode: state.mode,
    count: Number($("#image-count").value),
    size: $("#image-size").value,
    libraryId: state.selectedLibrary,
    images: aiImages
  });
  applyPlanResult(result);
  return result;
}

async function generateBasics() {
  const client = requireDesktop();
  if (!briefHasContent()) throw new Error("请先补全创作简报。");
  const resumeImages = Boolean(
    state.mode === "generate" &&
    state.generation?.textStatus === "ready" &&
    state.prompts.length &&
    state.generation.completed < state.generation.total
  );
  try {
    await runBusy($("#generate-basics"), async () => {
      if (!resumeImages) {
        try {
          await requestCompositionPlan(client);
        } catch (error) {
          state.generation = createGeneration(0, {
            textStatus: "failed",
            textError: errorMessage(error)
          });
          state.planReady = false;
          syncDraftState();
          throw error;
        }
        if (state.mode === "generate") {
          state.images = state.images.filter((file) => file.imageRole !== "generated");
          renderFiles();
        }
      }
      if (state.mode === "existing") {
        showNotice("作品文案已生成", "请检查标题、描述、话题和配乐建议。", "success");
        return;
      }
      const generated = await generatePendingImages(client);
      showNotice("作品图文已生成", `文案和 ${generated.length} 张图片已准备，可以填入官方发布页。`, "success");
    });
  } catch (error) {
    if (state.generation?.imageStatus === "failed" || state.generation?.imageStatus === "partial") {
      $("#publish-hint").textContent = `已生成 ${state.generation.completed} / ${state.generation.total} 张，可重试失败图片。`;
    }
    renderStatus();
    throw error;
  } finally {
    updateGenerationAction();
  }
}

async function generatePendingImages(client) {
  if (!state.prompts.length) throw new Error("当前没有生图任务，请重新生成作品图文。");
  if (!state.generation || state.generation.textStatus !== "ready") {
    state.generation = createGeneration(state.prompts.length, { textStatus: "ready", imageStatus: "partial" });
  }
  const generated = new Map(state.generation.files
    .filter((file) => Number.isInteger(file.imagePromptIndex))
    .map((file) => [file.imagePromptIndex, file]));
  const failures = new Map(state.generation.failures.map((failure) => [failure.index, failure.message]));
  state.generation.imageStatus = "running";
  state.generation.total = state.prompts.length;
  renderGenerationStatus();
  for (let index = 0; index < state.prompts.length; index++) {
    if (generated.has(index)) continue;
    const prompt = state.prompts[index];
    $("#publish-hint").textContent = `正在生成第 ${index + 1} / ${state.prompts.length} 张图片…`;
    try {
      const result = await client.generateImage({
        prompt,
        continuityBrief: $("#image-brief-input").value,
        size: $("#image-size").value
      });
      const image = await fitGeneratedImage(result, $("#image-size").value);
      const generatedFile = new File([image.bytes], `ai-${String(index + 1).padStart(2, "0")}.${image.extension}`, {
        type: image.type,
        lastModified: Date.now()
      });
      generatedFile.imageRole = "generated";
      generatedFile.imagePromptIndex = index;
      generated.set(index, generatedFile);
      failures.delete(index);
    } catch (error) {
      failures.set(index, errorMessage(error));
    }
    const files = [...generated.entries()].sort(([left], [right]) => left - right).map(([, file]) => file);
    state.generation.files = files;
    state.generation.completed = files.length;
    state.generation.failures = [...failures.entries()].sort(([left], [right]) => left - right)
      .map(([failureIndex, message]) => ({ index: failureIndex, message }));
    state.images = [...files];
    state.coverExplicit = false;
    renderFiles();
    saveDraft();
  }
  const files = [...generated.entries()].sort(([left], [right]) => left - right).map(([, file]) => file);
  state.generation.files = files;
  state.generation.completed = files.length;
  state.images = files;
  if (files.length === state.prompts.length) {
    state.prompts = [];
    state.generation.imageStatus = "complete";
    state.generation.failures = [];
    renderFiles();
    syncDraftState();
    updateGenerationAction();
    return files;
  }
  state.generation.imageStatus = files.length ? "partial" : "failed";
  state.generation.failures = [...failures.entries()].sort(([left], [right]) => left - right)
    .map(([failureIndex, message]) => ({ index: failureIndex, message }));
  renderFiles();
  syncDraftState();
  throw new Error(`已生成 ${files.length} / ${state.prompts.length} 张图片，可点击“重试失败图片”继续。`);
}

function validateCreatorFill() {
  const values = currentDraft();
  if (!state.images.length) throw new Error("请先添加或生成作品图片。");
  if (!values.title.trim()) throw new Error("请填写作品标题。");
  if (!values.description.trim()) throw new Error("请填写作品描述。");
  if (descriptionLength(values) > descriptionLimit) throw new Error("作品描述不能超过 500 字。");
  if (combinedDescriptionLength(values) > 1000) throw new Error("作品描述与话题合计不能超过 1000 字。");
  if (hashtagCount(values.hashtags) > 5) throw new Error("话题最多添加 5 个。");
  if (selectedValue("publish-mode") === "scheduled" && !$("#schedule-time").value) throw new Error("已选择定时发布，请设置发布时间。");
  if (selectedValue("publish-mode") === "scheduled" && Date.parse($("#schedule-time").value) <= Date.now() + 5 * 60 * 1000) {
    throw new Error("定时发布时间需设置为至少 5 分钟后的有效时间。");
  }
}

async function fillCurrentCreatorForm(client) {
  validateCreatorFill();
  $("#publish-hint").textContent = "正在打开官方发布页…";
  await setBrowserExpanded(true);
  await new Promise((resolve) => setTimeout(resolve, 900));
  const images = await Promise.all(state.images.map(filePayload));
  const result = await client.fillCreator({
    images,
    coverImageIndex: Number($("#cover-index").value || 0),
    title: $("#title-input").value,
    description: $("#description-input").value,
    hashtags: $("#hashtags-input").value,
    music: $("#music-input").value,
    musicCandidates: state.musicCandidates,
    visibility: selectedValue("visibility"),
    declaration: $("#declaration-select").value,
    allowSave: selectedValue("allow-save") === "true",
    publishMode: selectedValue("publish-mode"),
    scheduleTime: $("#schedule-time").value
  });
  const warnings = Array.isArray(result?.warnings) ? result.warnings : [];
  if (result?.filled?.musicTrack) state.musicApplied = result.filled.musicTrack;
  state.officialFilled = warnings.length === 0;
  renderStatus();
  return { result, warnings };
}

async function fillCreator() {
  const client = requireDesktop();
  await runBusy($("#fill-creator"), async () => {
    const { warnings } = await fillCurrentCreatorForm(client);
    if (warnings.length) showNotice("已填入，需人工确认", warnings.join(" "), "warning");
    else showNotice("已填入官方发布页", "请核对图片、文案和发布设置，然后手动点击发布。", "success");
  });
}

async function applyMusicSuggestion() {
  const client = requireDesktop();
  const track = $("#music-input").value.trim();
  if (!track) throw new Error("请先填写或让 AI 生成一个真实的歌曲名称。");
  await runBusy($("#choose-music"), async () => {
    await setBrowserExpanded(true);
    await new Promise((resolve) => setTimeout(resolve, 900));
    try {
      const result = await client.applyMusic({ music: track, candidates: state.musicCandidates });
      state.musicApplied = result.track || track;
      renderStatus();
      showNotice("配乐已应用", `官方作品中已使用「${result.track || track}」${result.fallback ? "（搜索结果第一项）" : ""}。`, "success");
    } catch (error) {
      await setBrowserExpanded(false);
      throw error;
    }
  });
}

function autoReviewDraft(expectedCount, promptCount = state.prompts.length) {
  const values = currentDraft();
  const audienceMeta = /(?:以[^。！？]{0,100}(?:官方|权威)[^。！？]{0,100}为准|本图文[^。！？]{0,160}(?:推测|补充)|不编造|未确认信息|后续进展[^。！？]{0,120}官方|热搜|词条|已确认(?:事实|信息)|热度\s*\d|镜头|构图|生图|提示词|画面执行|配图说明)/u;
  if (!values.title.trim() || values.title.trim().length > 20) throw new Error("自动审核未通过：作品标题为空或超过 20 字。");
  if (audienceMeta.test(values.title)) throw new Error("自动审核未通过：作品标题仍包含内部或生图信息。");
  if (values.description.trim().length < 30) throw new Error("自动审核未通过：作品描述信息不足。");
  if (values.description.trim().length > descriptionLimit) throw new Error("自动审核未通过：作品描述超过 500 字。");
  if (audienceMeta.test(values.description)) throw new Error("自动审核未通过：作品描述仍包含内部信息、生图提示或免责声明。");
  const topics = hashtagCount(values.hashtags);
  if (topics < 1 || topics > 5) throw new Error("自动审核未通过：话题数量应为 1 到 5 个。");
  if (!values.music.trim()) throw new Error("自动审核未通过：缺少内容匹配配乐。");
  if (!promptCount || promptCount !== expectedCount) throw new Error("自动审核未通过：生图提示词数量与配置不一致。");
}

function applyReviewedDraft(draft) {
  const previousMusic = $("#music-input").value.trim();
  for (const [field, id] of Object.entries(fieldIds)) $(`#${id}`).value = draft[field] || "";
  if (draft.music && draft.music !== previousMusic) {
    const parts = draft.music.split(/\s*[-–—]\s*/u);
    state.musicCandidates = [{ title: parts[0] || draft.music, artist: parts.slice(1).join(" - "), reason: "AI 发布前审核优化后的内容匹配配乐" }];
    state.musicReason = state.musicCandidates[0].reason;
  }
  syncDraftState();
}

async function reviewAndOptimizeBeforePublish(client, imagePrompts, expectedCount) {
  const issues = [];
  for (let round = 1; round <= 3; round++) {
    $("#publish-hint").textContent = `自动模式：AI 审核优化第 ${round} / 3 轮…`;
    const review = await client.reviewAi({
      idea: $("#idea-input").value,
      imageBrief: $("#image-brief-input").value,
      draft: currentDraft(),
      imagePrompts,
      size: $("#image-size").value,
      imageContext: {
        count: state.images.length,
        size: $("#image-size").value,
        names: state.images.map((file) => file.name)
      },
      publishSettings: {
        visibility: selectedValue("visibility"),
        declaration: $("#declaration-select").value,
        allowSave: selectedValue("allow-save"),
        publishMode: selectedValue("publish-mode"),
        scheduleTime: $("#schedule-time").value
      }
    });
    if (review?.optimized) applyReviewedDraft(review.optimized);
    issues.push(...(Array.isArray(review?.issues) ? review.issues : []));
    let deterministicIssue = "";
    try {
      autoReviewDraft(expectedCount, imagePrompts.length);
    } catch (error) {
      deterministicIssue = errorMessage(error);
      issues.push(deterministicIssue);
    }
    if (review?.approved === true && !deterministicIssue) return { rounds: round, issues: [] };
  }
  throw new Error(`AI 审核经三轮优化后仍未通过，已中止发布：${[...new Set(issues)].slice(0, 8).join("；") || "生成内容仍需调整"}`);
}

async function autoPublishWorkflow() {
  const confirmed = await askConfirmation({
    title: "开启一键自动发布？",
    text: "确认后会使用当前选中的热点；若未选择则使用综合热榜第一条。随后自动核对事实、生成文案与图片、审核、填入官方页面并点击发布按钮，中途不再等待人工确认。请确认当前账号和发布设置无误。",
    label: "开始自动发布"
  });
  if (!confirmed) return;
  await runBusy($("#auto-publish"), async () => {
    const client = requireDesktop();
    const count = Number($("#image-count").value);
    state.mode = "generate";
    const trendResult = state.trendSnapshot;
    const selectedIdea = trendResult?.ideas?.find((idea) => trendIdeaKey(idea) === state.selectedTrendKey);
    const firstIdea = selectedIdea || trendResult?.ideas?.[0];
    if (!firstIdea) throw new Error("本地还没有热点快照，请先点击「检索实时热点」。");
    $("#publish-hint").textContent = "自动模式：正在读取本地热点快照…";
    renderTrendIdeas(trendResult);
    $("#publish-hint").textContent = `自动模式：正在核对「${firstIdea.title}」…`;
    const researchedIdea = await enrichTrendBrief(client, firstIdea);
    applyTrendIdea(researchedIdea);

    $("#publish-hint").textContent = "自动模式：正在生成文案…";
    await requestCompositionPlan(client);
    const imagePrompts = [...state.prompts];

    $("#publish-hint").textContent = "自动模式：正在生成作品图片…";
    const generated = await generatePendingImages(client);
    if (generated.length !== count) throw new Error(`自动审核未通过：应有 ${count} 张图片，实际生成 ${generated.length} 张。`);
    await reviewAndOptimizeBeforePublish(client, imagePrompts, count);

    $("#publish-hint").textContent = "自动模式：正在回填官方发布页…";
    const { warnings } = await fillCurrentCreatorForm(client);
    if (warnings.length) throw new Error(`自动审核已中止发布：${warnings.join(" ")}`);

    $("#publish-hint").textContent = "自动模式：正在点击官方发布按钮…";
    const publication = await client.publishCreator({ publishMode: selectedValue("publish-mode") });
    state.autoPublished = true;
    renderStatus();
    showNotice("自动发布成功", publication?.url ? `作品已提交，官方页面：${publication.url}` : "作品已提交官方发布流程。", "success");
  });
}

function trendIdeaKey(idea) {
  return `${String(idea?.source || "")}\n${String(idea?.sourceTitle || "")}\n${String(idea?.title || "")}`;
}

function trendTitleKey(value) {
  return String(value || "").replace(/[#“”"'《》【】[\]（）()]/gu, "").replace(/[^\p{Script=Han}a-z\d]+/giu, "").toLowerCase();
}

function sameTrendTopic(left, right) {
  const leftKey = trendTitleKey(left);
  const rightKey = trendTitleKey(right);
  if (!leftKey || !rightKey) return false;
  return leftKey === rightKey || (Math.min(leftKey.length, rightKey.length) >= 8 &&
    (leftKey.includes(rightKey) || rightKey.includes(leftKey)));
}

function favoriteTrendIdeas() {
  return state.trendSnapshot?.ideas?.filter((idea) => idea.favorite === true) || [];
}

function trendCountLabel(snapshot = state.trendSnapshot) {
  const ideas = snapshot?.ideas || [];
  const favoriteCount = ideas.filter((idea) => idea.favorite === true).length;
  const freshCount = ideas.length - favoriteCount;
  if (!ideas.length) return "尚未加载";
  return `${freshCount} 条新热点${favoriteCount ? ` · ${favoriteCount} 条收藏` : ""}`;
}

async function toggleTrendFavorite(idea) {
  const key = trendIdeaKey(idea);
  const snapshot = state.trendSnapshot;
  if (!snapshot?.ideas?.length) return;
  const nextFavorite = idea.favorite !== true;
  const updated = {
    ...idea,
    favorite: nextFavorite,
    favoritedAt: nextFavorite ? Date.now() : 0
  };
  const others = snapshot.ideas.filter((item) => trendIdeaKey(item) !== key);
  const ideas = nextFavorite
    ? [updated, ...others]
    : [
      ...others.filter((item) => item.favorite === true),
      updated,
      ...others.filter((item) => item.favorite !== true)
    ];
  state.trendSnapshot = { ...snapshot, ideas };
  renderTrendIdeas(state.trendSnapshot);
  await queueTrendSnapshotSave(state.trendSnapshot);
}

function syncTrendSelection() {
  $$(".trend-card").forEach((card) => {
    const selected = card.dataset.trendKey === state.selectedTrendKey;
    card.classList.toggle("selected", selected);
    card.setAttribute("aria-pressed", String(selected));
  });
}

function applyTrendIdea(idea) {
  if (!idea) return;
  state.selectedTrendKey = trendIdeaKey(idea);
  $("#idea-input").value = idea.brief || "";
  $("#image-brief-input").value = idea.imagePrompt || "";
  state.researchSources = normalizedResearchSources(idea.sources);
  state.mode = "generate";
  state.planReady = false;
  resetGeneration();
  renderMode();
  syncDraftState();
  syncTrendSelection();
}

function trendStatusText(result, suffix = "") {
  const source = String(result?.source || "公开热搜榜").trim();
  return `${formatTrendQueryTime(result?.queriedAt || result?.fetchedAt)} · ${source}${suffix}`;
}

function updateTrendScrollControls() {
  const list = $("#trend-list");
  const maxScroll = Math.max(0, list.scrollWidth - list.clientWidth);
  $("#trend-prev").disabled = maxScroll <= 1 || list.scrollLeft <= 1;
  $("#trend-next").disabled = maxScroll <= 1 || list.scrollLeft >= maxScroll - 1;
}

function scrollTrendCards(direction) {
  const list = $("#trend-list");
  const card = list.querySelector(".trend-card");
  const distance = card ? card.getBoundingClientRect().width + 8 : list.clientWidth * .8;
  list.scrollBy({ left: direction * distance, behavior: "smooth" });
}

function fallbackImageDirection(title, brief) {
  return `围绕“${title}”创作写实新闻纪实画面，聚焦事件主体和关键动作，交代现场环境，镜头克制，光线自然，色彩统一，多张图从远景、中景、细节到结果连续叙事，不出现文字、水印或虚构人物特写。${String(brief || "").slice(0, 260)}`.slice(0, briefLimit);
}

function queueTrendSnapshotSave(snapshot) {
  if (!desktop) return Promise.resolve();
  const operation = trendSnapshotSave.then(async () => {
    await desktop.saveTrendSnapshot(snapshot);
    trendSnapshotSaveErrorShown = false;
  }).catch((error) => {
    if (trendSnapshotSaveErrorShown) return;
    trendSnapshotSaveErrorShown = true;
    showNotice("热点缓存更新失败", errorMessage(error));
  });
  trendSnapshotSave = operation;
  return operation;
}

function mergeTrendIdea(idea) {
  if (!state.trendSnapshot?.ideas?.length) return state.trendSnapshot;
  const key = trendIdeaKey(idea);
  const ideas = state.trendSnapshot.ideas.map((item) =>
    trendIdeaKey(item) === key ? { ...item, ...idea } : item
  );
  const snapshot = { ...state.trendSnapshot, ideas };
  state.trendSnapshot = snapshot;
  return snapshot;
}

async function persistResearchedTrend(idea, { render = true } = {}) {
  const snapshot = mergeTrendIdea(idea);
  if (render && snapshot) renderTrendIdeas(snapshot);
  await queueTrendSnapshotSave(snapshot);
  return snapshot;
}

async function researchTrendIdea(client, idea, { force = false } = {}) {
  if (!force && idea.brief && idea.imagePrompt && idea.verification === "verified") {
    return idea;
  }
  const key = trendIdeaKey(idea);
  if (trendResearchPromises.has(key)) return trendResearchPromises.get(key);
  const operation = (async () => {
    let result;
    let lastError;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        result = await client.researchTopic({
          title: idea.title,
          summary: idea.summary || idea.sourceTitle || idea.title,
          source: idea.source,
          force
        });
        break;
      } catch (error) {
        lastError = error;
        if (attempt === 2) break;
        await new Promise((resolve) => setTimeout(resolve, 700));
      }
    }
    if (!result?.brief) throw lastError || new Error("联网检索未返回有效创作简报。");
    return {
      ...idea,
      brief: result.brief,
      imagePrompt: String(result.imagePrompt || idea.imagePrompt || fallbackImageDirection(idea.title, result.brief)).trim().slice(0, briefLimit),
      sources: normalizedResearchSources(result.sources),
      verification: result.verification === "summary" ? "summary" : "verified",
      researchedAt: Date.now()
    };
  })();
  trendResearchPromises.set(key, operation);
  try {
    return await operation;
  } finally {
    if (trendResearchPromises.get(key) === operation) trendResearchPromises.delete(key);
  }
}

async function enrichTrendBrief(client, idea) {
  $("#trend-status").textContent = `正在联网核对「${idea.title}」…`;
  const enriched = await researchTrendIdea(client, idea, { force: idea.verification !== "verified" });
  state.researchSources = enriched.sources;
  applyTrendIdea(enriched);
  const sourceNames = [...new Set(state.researchSources.map(({ source }) => source))].filter(Boolean);
  try {
    await persistResearchedTrend(enriched);
  } catch (error) {
    showNotice("热点缓存更新失败", errorMessage(error));
  }
  $("#trend-status").textContent = trendStatusText(state.trendSnapshot,
    enriched.verification === "summary"
      ? " · 已整理榜单摘要，权威正文暂不可用"
      : ` · 已联网核对${sourceNames.length ? `：${sourceNames.join(" / ")}` : ""}`);
  return enriched;
}

async function researchAndApplyTrend(client, idea) {
  const key = trendIdeaKey(idea);
  if (trendVerifyingKeys.has(key)) return;
  trendVerifyingKeys.add(key);
  state.selectedTrendKey = key;
  renderTrendIdeas(state.trendSnapshot);
  $("#trend-status").textContent = `正在联网检索「${idea.title}」并整理事实、讨论点与画面方向…`;
  try {
    const resolved = await researchTrendIdea(client, idea, { force: idea.verification !== "verified" });
    trendVerifyingKeys.delete(key);
    const snapshot = mergeTrendIdea(resolved);
    if (state.selectedTrendKey === key) applyTrendIdea(resolved);
    renderTrendIdeas(snapshot);
    await queueTrendSnapshotSave(snapshot);
    if (state.selectedTrendKey === key) {
      const sourceNames = [...new Set(resolved.sources.map(({ source }) => source))].filter(Boolean);
      $("#trend-status").textContent = trendStatusText(snapshot,
        resolved.verification === "summary"
          ? " · 已回填热点简介，权威正文暂不可用，再点卡片可重试"
          : ` · 已回填${sourceNames.length ? `：${sourceNames.join(" / ")}` : ""}`);
      showNotice("热点资料已回填", resolved.verification === "summary"
        ? "当前使用榜单可确认信息，建议检查后直接生成。"
        : "热点事实与讨论点、生图提示词已联网核对并回填。", "success");
    }
  } catch (error) {
    trendVerifyingKeys.delete(key);
    const resolved = {
      ...idea,
      verification: "failed",
      verificationError: errorMessage(error),
      researchedAt: Date.now()
    };
    const snapshot = mergeTrendIdea(resolved);
    renderTrendIdeas(snapshot);
    await queueTrendSnapshotSave(snapshot);
    if (state.selectedTrendKey === key) {
      $("#trend-status").textContent = trendStatusText(snapshot, ` · 检索失败，再点该热点重试：${resolved.verificationError}`);
    }
    showNotice("热点检索失败", `${resolved.verificationError || "请稍后重试。"} 再次点击该热点即可重试。`);
  }
}

function renderTrendIdeas(result) {
  const list = $("#trend-list");
  if (!result?.ideas?.length) {
    list.replaceChildren();
    list.hidden = true;
    $("#trend-count").textContent = "尚未加载";
    $("#trend-prev").disabled = true;
    $("#trend-next").disabled = true;
    return;
  }
  const previousScroll = list.scrollLeft;
  list.replaceChildren();
  result.ideas.forEach((idea, index) => {
    const card = document.createElement("article");
    const key = trendIdeaKey(idea);
    const favorite = idea.favorite === true;
    card.className = `trend-card${key === state.selectedTrendKey ? " selected" : ""}${favorite ? " favorite" : ""}`;
    card.dataset.heatScore = String(idea.heatScore || 0);
    card.dataset.trendKey = key;
    const verifying = trendVerifyingKeys.has(key);
    const verification = verifying
      ? "检索中"
      : idea.verification === "summary"
        ? "已回填"
        : idea.verification === "failed"
          ? "检索失败"
          : idea.brief
            ? "已回填"
            : "点击检索";
    card.classList.toggle("verifying", verifying);
    card.classList.toggle("failed", idea.verification === "failed");
    card.title = `${idea.title}\n\n${idea.summary || idea.sourceTitle || ""}${idea.verificationError ? `\n\n检索失败：${idea.verificationError}` : ""}`;
    const main = document.createElement("button");
    main.type = "button";
    main.className = "trend-card-main";
    main.setAttribute("aria-pressed", String(key === state.selectedTrendKey));
    main.setAttribute("aria-label", `${index + 1}. ${idea.title}，${verification}，来源 ${idea.source || "未知"}`);
    main.innerHTML = "<span class=\"trend-card-head\"><span class=\"trend-rank\"></span><span class=\"trend-state\"></span></span><strong></strong><span class=\"trend-summary\"></span><small></small>";
    main.querySelector(".trend-rank").textContent = String(index + 1).padStart(2, "0");
    main.querySelector(".trend-state").textContent = verification;
    main.querySelector("strong").textContent = idea.title;
    main.querySelector(".trend-summary").textContent = idea.summary || idea.sourceTitle || "点击后联网检索事实与画面方向";
    main.querySelector("small").textContent = `${idea.source}${idea.heat ? ` · ${idea.heat}` : ""}${idea.heatScore ? ` · 综合 ${idea.heatScore}` : ""}`;
    main.addEventListener("click", () => {
      if (suppressTrendClick) return;
      if (!desktop) {
        showNotice("请使用桌面程序", "浏览器预览无法联网检索热点事实。");
        return;
      }
      void researchAndApplyTrend(requireDesktop(), idea);
    });
    const favoriteButton = document.createElement("button");
    favoriteButton.type = "button";
    favoriteButton.className = `trend-favorite${favorite ? " active" : ""}`;
    favoriteButton.title = favorite ? "取消收藏" : "收藏热点";
    favoriteButton.setAttribute("aria-label", `${favorite ? "取消收藏" : "收藏"}：${idea.title}`);
    favoriteButton.setAttribute("aria-pressed", String(favorite));
    favoriteButton.innerHTML = "<i data-lucide=\"star\"></i>";
    favoriteButton.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (suppressTrendClick) return;
      void toggleTrendFavorite(idea).catch((error) => showNotice("收藏状态未保存", errorMessage(error)));
    });
    card.append(main, favoriteButton);
    list.append(card);
  });
  list.hidden = false;
  list.scrollLeft = previousScroll;
  $("#trend-count").textContent = trendCountLabel(result);
  $("#trend-status").textContent = trendStatusText(result,
    result.aiEnhanced === false ? " · 直读榜单" : "");
  if (window.lucide) window.lucide.createIcons();
  requestAnimationFrame(updateTrendScrollControls);
}

async function fetchTrends() {
  const client = requireDesktop();
  trendVerifyingKeys.clear();
  await runBusy($("#fetch-trends"), async () => {
    const favorites = favoriteTrendIdeas();
    const selectedIsFavorite = favorites.some((idea) => trendIdeaKey(idea) === state.selectedTrendKey);
    const exclude = [...new Set(favorites.flatMap((idea) => [idea.title, idea.sourceTitle]).filter(Boolean))];
    const result = await client.fetchTrends({
      direction: $("#trend-direction").value,
      libraryId: state.selectedLibrary,
      exclude
    });
    const freshIdeas = (Array.isArray(result.ideas) ? result.ideas : [])
      .filter((idea) => !favorites.some((favorite) => sameTrendTopic(favorite.title, idea.title) ||
        sameTrendTopic(favorite.sourceTitle, idea.sourceTitle)));
    if (favorites.length && freshIdeas.length < 10) {
      showNotice("热点数量不足", `已去掉与收藏重复的条目，本轮仅得到 ${freshIdeas.length} 条新热点。`);
    }
    state.selectedTrendKey = selectedIsFavorite ? state.selectedTrendKey : "";
    const snapshot = {
      ideas: [...favorites, ...freshIdeas],
      source: result.source || "",
      aiEnhanced: result.aiEnhanced === true,
      queriedAt: Number(result.fetchedAt) || Date.now()
    };
    state.trendSnapshot = snapshot;
    renderTrendIdeas(snapshot);
    try {
      await client.saveTrendSnapshot(snapshot);
    } catch (error) {
      showNotice("热点已更新但未保存", `${errorMessage(error)} 本轮结果仍可继续使用。`);
    }
  });
}

async function restoreTrendSnapshot() {
  if (!desktop) return;
  const snapshot = await desktop.getTrendSnapshot();
  if (!snapshot?.ideas?.length) return;
  state.trendSnapshot = {
    ...snapshot,
    ideas: snapshot.ideas.map((idea) => {
      const [legacySource, legacyTitle] = String(idea.source || "").split("｜");
      return {
        ...idea,
        source: legacySource || idea.source || "公开热搜榜",
        sourceTitle: idea.sourceTitle || legacyTitle || idea.title,
        summary: idea.summary || idea.prompt || legacyTitle || idea.title,
        favorite: idea.favorite === true,
        sources: normalizedResearchSources(idea.sources),
        verification: idea.verification || (idea.brief ? "verified" : "")
      };
    })
  };
  renderTrendIdeas(state.trendSnapshot);
}

async function loadSettings() {
  const settings = await requireDesktop().getAiSettings();
  applySettings(settings);
}

function aiSettingsPayload(kind = "") {
  const value = (name) => ({
    endpoint: $(`#${name}-endpoint`).value,
    model: $(`#${name}-model`).value,
    key: $(`#${name}-key`).value
  });
  return kind ? { [kind]: value(kind) } : { text: value("text"), image: value("image") };
}

function applySettings(settings) {
  for (const kind of ["text", "image"]) {
    $(`#${kind}-endpoint`).value = settings[kind].endpoint || "";
    $(`#${kind}-model`).value = settings[kind].model || "";
    $(`#${kind}-key-state`).textContent = settings[kind].hasKey ? "已保存" : "未保存";
  }
}

function formatDuration(durationMs) {
  const value = Number(durationMs);
  if (!Number.isFinite(value) || value < 0) return "耗时未知";
  return value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(2)} 秒`;
}

function testTimeLabel(durationMs) {
  const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  return `耗时 ${formatDuration(durationMs)} · ${time}`;
}

function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return "";
  return value < 1024 * 1024 ? `${(value / 1024).toFixed(1)} KB` : `${(value / 1024 / 1024).toFixed(2)} MB`;
}

function setTestPanelState(kind, passed) {
  const status = $(`#${kind}-test-status`);
  status.textContent = passed ? "通过" : "失败";
  status.classList.toggle("failed", !passed);
  $(`#${kind}-test-result`).hidden = false;
}

function renderTestResult(kind, result) {
  setTestPanelState(kind, true);
  $(`#${kind}-test-duration`).textContent = testTimeLabel(result.durationMs);
  $(`#${kind}-test-request`).textContent = JSON.stringify(result.request || {}, null, 2);
  if (kind === "text") {
    $(`#${kind}-test-response`).textContent = result.response?.content || "模型返回了空文本。";
  } else {
    const image = $("#image-test-image");
    if (state.testImageUrl) URL.revokeObjectURL(state.testImageUrl);
    const bytes = result.bytes instanceof Uint8Array ? result.bytes : new Uint8Array(result.bytes || []);
    state.testImageUrl = URL.createObjectURL(new Blob([bytes], { type: result.type || "image/png" }));
    image.src = state.testImageUrl;
    image.hidden = false;
    $("#image-test-meta").textContent = [result.type, formatBytes(result.response?.bytes), "连通性测试 1024×1024"].filter(Boolean).join(" · ");
  }
  $(`#${kind}-test-result`).scrollIntoView({ block: "nearest", behavior: "smooth" });
}

function renderTestFailure(kind, error, durationMs, requestText) {
  setTestPanelState(kind, false);
  $(`#${kind}-test-duration`).textContent = testTimeLabel(durationMs);
  $(`#${kind}-test-request`).textContent = requestText;
  if (kind === "text") {
    $(`#${kind}-test-response`).textContent = errorMessage(error);
  } else {
    if (state.testImageUrl) URL.revokeObjectURL(state.testImageUrl);
    state.testImageUrl = "";
    $("#image-test-image").hidden = true;
    $("#image-test-image").removeAttribute("src");
    $("#image-test-meta").textContent = "未获得图片";
  }
  $(`#${kind}-test-result`).scrollIntoView({ block: "nearest", behavior: "smooth" });
}

async function saveSettings() {
  const client = requireDesktop();
  await runBusy($("#save-ai-settings"), async () => {
    const settings = await client.saveAiSettings(aiSettingsPayload());
    applySettings(settings);
    $("#text-key").value = "";
    $("#image-key").value = "";
    showNotice("AI 配置已保存", "可以回到 AI 创作页面开始生成。", "success");
  });
}

async function testAi(kind, button) {
  const client = requireDesktop();
  await runBusy(button, async () => {
    const startedAt = performance.now();
    try {
      const result = await client.testAi(kind, {
        endpoint: $(`#${kind}-endpoint`).value,
        model: $(`#${kind}-model`).value,
        key: $(`#${kind}-key`).value
      });
      renderTestResult(kind, result);
      showNotice("模型测试通过", `${kind === "text" ? "文本" : "生图"}模型接口耗时 ${formatDuration(result.durationMs)}；本次仅测试，未修改已保存配置。`, "success");
    } catch (error) {
      renderTestFailure(kind, error, performance.now() - startedAt, "已使用当前填写的地址、模型和密钥发送测试请求。");
      throw error;
    }
  });
}

const imageInput = $("#image-input");
for (let count = 1; count <= 9; count++) $("#image-count").add(new Option(`${count} 张`, String(count)));
$("#image-count").value = "1";

$("#add-images").addEventListener("click", () => openImagePicker());
imageInput.addEventListener("change", (event) => {
  addFiles([...event.target.files]);
  event.target.value = "";
});
$("#remove-all-images").addEventListener("click", async () => {
  if (!await askConfirmation({
    title: "清空全部素材？",
    text: `当前 ${state.images.length} 张图片会从草稿中移除，此操作无法撤销。`,
    label: "清空素材"
  })) return;
  state.images = [];
  state.coverExplicit = false;
  resetGeneration();
  state.planReady = false;
  renderFiles();
});
$("#asset-list").addEventListener("dragover", (event) => {
  if (state.dragIndex !== null) return;
  event.preventDefault();
  $("#asset-list").classList.add("dragging");
});
$("#asset-list").addEventListener("dragleave", () => $("#asset-list").classList.remove("dragging"));
$("#asset-list").addEventListener("drop", (event) => {
  if (state.dragIndex !== null) return;
  event.preventDefault();
  $("#asset-list").classList.remove("dragging");
  addFiles([...event.dataTransfer.files]);
});
$("#cover-index").addEventListener("change", () => {
  state.coverExplicit = true;
  updateCoverSelection();
  syncDraftState();
  scheduleAssetSave();
  if ($("#image-preview-dialog").open) syncImagePreview();
});
$$("[data-mode]").forEach((button) => button.addEventListener("click", () => {
  state.mode = button.dataset.mode;
  state.planReady = false;
  resetGeneration();
  renderMode();
  syncDraftState();
}));
$("#library-select").addEventListener("change", (event) => {
  state.selectedLibrary = event.target.value;
  invalidateCompositionPlan();
});
const handleBriefInput = () => {
  invalidateCompositionPlan();
};
$("#idea-input").addEventListener("input", handleBriefInput);
$("#image-brief-input").addEventListener("input", handleBriefInput);
$("#trend-direction").addEventListener("input", syncDraftState);
$("#image-count").addEventListener("change", invalidateCompositionPlan);
$("#image-size").addEventListener("change", invalidateCompositionPlan);
$("#generate-basics").addEventListener("click", () => generateBasics().catch(() => {}));
$("#fill-creator").addEventListener("click", () => fillCreator().catch(() => {}));
$("#fetch-trends").addEventListener("click", () => fetchTrends().catch(() => {}));
$("#retry-text-generation").addEventListener("click", () => generateBasics().catch(() => {}));
$("#trend-prev").addEventListener("click", () => scrollTrendCards(-1));
$("#trend-next").addEventListener("click", () => scrollTrendCards(1));
const trendList = $("#trend-list");
trendList.addEventListener("scroll", updateTrendScrollControls, { passive: true });
trendList.addEventListener("wheel", (event) => {
  if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || trendList.scrollWidth <= trendList.clientWidth) return;
  event.preventDefault();
  trendList.scrollLeft += event.deltaY;
}, { passive: false });
trendList.addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || trendList.scrollWidth <= trendList.clientWidth) return;
  trendPointer = { id: event.pointerId, startX: event.clientX, startScroll: trendList.scrollLeft, moved: false, captured: false };
});
trendList.addEventListener("pointermove", (event) => {
  if (!trendPointer || trendPointer.id !== event.pointerId) return;
  const distance = event.clientX - trendPointer.startX;
  if (Math.abs(distance) > 4) trendPointer.moved = true;
  if (trendPointer.moved) {
    if (!trendPointer.captured) {
      try {
        trendList.setPointerCapture(event.pointerId);
        trendPointer.captured = true;
        trendList.classList.add("dragging");
      } catch {}
    }
    event.preventDefault();
    trendList.scrollLeft = trendPointer.startScroll - distance;
  }
});
const finishTrendDrag = (event) => {
  if (!trendPointer || trendPointer.id !== event.pointerId) return;
  const { moved, captured } = trendPointer;
  trendList.classList.remove("dragging");
  if (captured) {
    try { trendList.releasePointerCapture(event.pointerId); } catch {}
  }
  trendPointer = null;
  if (moved) {
    suppressTrendClick = true;
    setTimeout(() => { suppressTrendClick = false; }, 0);
  }
  updateTrendScrollControls();
};
trendList.addEventListener("pointerup", finishTrendDrag);
trendList.addEventListener("pointercancel", finishTrendDrag);
trendList.addEventListener("click", (event) => {
  if (!suppressTrendClick) return;
  event.preventDefault();
  event.stopPropagation();
}, true);
window.addEventListener("resize", updateTrendScrollControls);
$("#auto-publish").addEventListener("click", () => autoPublishWorkflow().catch(() => {}));
$$(".ai-action").forEach((button) => button.addEventListener("click", () => openRewriteDialog(button.dataset.field)));
$("#rewrite-cancel").addEventListener("click", () => $("#rewrite-dialog").close());
$("#rewrite-dismiss").addEventListener("click", () => $("#rewrite-dialog").close());
$("#rewrite-confirm").addEventListener("click", async () => {
  const field = pendingRewriteField;
  const direction = $("#rewrite-direction").value.trim();
  $("#rewrite-dialog").close();
  if (field) await rewriteField(field, direction).catch(() => {});
});
$("#rewrite-dialog").addEventListener("close", () => { pendingRewriteField = ""; });
Object.values(fieldIds).filter((id) => id !== "music-input").forEach((id) => $(`#${id}`).addEventListener("input", syncDraftState));
$("#music-input").addEventListener("input", () => {
  state.musicApplied = "";
  state.musicCandidates = [];
  state.musicReason = "";
  syncDraftState();
});
$$('input[name="visibility"], input[name="allow-save"], input[name="publish-mode"]').forEach((input) => input.addEventListener("change", () => {
  renderPublishMode();
  syncDraftState();
}));
$("#schedule-time").addEventListener("input", syncDraftState);
$("#declaration-select").addEventListener("change", syncDraftState);
$("#add-topic").addEventListener("click", () => {
  const input = $("#hashtags-input");
  input.focus();
  if (!input.value.trim()) input.value = "#";
  input.setSelectionRange(input.value.length, input.value.length);
  syncDraftState();
});
$("#mention-friends").addEventListener("click", () => {
  const input = $("#description-input");
  input.focus();
  input.setRangeText("@", input.selectionStart, input.selectionEnd, "end");
  syncDraftState();
});
$("#choose-music").addEventListener("click", () => applyMusicSuggestion().catch(() => {}));
$$("[data-open-creator]").forEach((button) => button.addEventListener("click", () => setBrowserExpanded(true)));
$("#browser-toggle").addEventListener("click", () => setBrowserExpanded(!state.browserExpanded));
$("#clear-form").addEventListener("click", () => clearForm().catch(() => {}));
document.addEventListener("keydown", (event) => {
  if ($("#image-preview-dialog").open) {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      moveImagePreview(-1);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      moveImagePreview(1);
    }
    return;
  }
  if (event.key === "Escape" && state.browserExpanded) void setBrowserExpanded(false);
});
$("#image-preview-close").addEventListener("click", () => $("#image-preview-dialog").close());
$("#image-preview-prev").addEventListener("click", () => moveImagePreview(-1));
$("#image-preview-next").addEventListener("click", () => moveImagePreview(1));
$("#image-preview-save").addEventListener("click", () => savePreviewImage().catch(() => {}));
$("#image-preview-cover").addEventListener("click", () => {
  if (state.previewIndex < 0) return;
  state.coverExplicit = true;
  $("#cover-index").value = String(state.previewIndex);
  updateCoverSelection();
  syncDraftState();
  scheduleAssetSave();
  syncImagePreview();
});
$("#image-preview-dialog").addEventListener("close", () => { state.previewIndex = -1; });
$("#image-preview-dialog").addEventListener("click", (event) => {
  if (event.target === $("#image-preview-dialog")) $("#image-preview-dialog").close();
});
$("#notice-close").addEventListener("click", clearNotice);
$$("[data-nav]").forEach((item) => item.addEventListener("click", () => selectSection(item.dataset.nav)));
$("#confirm-cancel").addEventListener("click", () => resolveConfirmation(false));
$("#confirm-accept").addEventListener("click", () => resolveConfirmation(true));
$("#confirm-dialog").addEventListener("cancel", (event) => {
  event.preventDefault();
  resolveConfirmation(false);
});
$("#new-library").addEventListener("click", openLibraryDialog);
$("#library-dialog-close").addEventListener("click", () => $("#library-dialog").close());
$("#library-dialog-cancel").addEventListener("click", () => $("#library-dialog").close());
$("#library-dialog-confirm").addEventListener("click", async () => {
  const name = $("#library-name-input").value.trim();
  $("#library-dialog-error").hidden = true;
  if (!name) {
    showNotice("知识库名称不能为空", "请输入一个便于识别的知识库名称。");
    $("#library-name-input").focus();
    return;
  }
  try {
    await runBusy($("#library-dialog-confirm"), async () => {
      await saveLibrary(name);
      $("#library-dialog").close();
    });
  } catch (error) {
    $("#library-dialog-error").textContent = errorMessage(error);
    $("#library-dialog-error").hidden = false;
  }
});
$("#library-name-input").addEventListener("input", () => { $("#library-dialog-error").hidden = true; });
$("#library-name-input").addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    $("#library-dialog-confirm").click();
  }
});
$("#save-document").addEventListener("click", () => saveDocument().catch((error) => showNotice("文档未保存", errorMessage(error))));
$("#document-file").addEventListener("change", (event) => loadDocumentFile(event).catch((error) => showNotice("文件读取失败", errorMessage(error))));
$("#delete-library").addEventListener("click", async () => {
  const library = state.libraries.find(({ id }) => id === state.selectedKnowledge);
  if (!library) return;
  if (!await askConfirmation({
    title: `删除「${library.name}」？`,
    text: `其中的 ${library.documents.length} 份文档会一并删除，此操作无法撤销。`,
    label: "删除知识库"
  })) return;
  try {
    state.libraries = await requireDesktop().deleteKnowledge({ libraryId: state.selectedKnowledge });
    state.selectedKnowledge = "";
    renderLibraries();
    renderKnowledge();
    syncDraftState();
    showNotice("知识库已删除", `已删除「${library.name}」。`, "success");
  } catch (error) {
    showNotice("知识库未删除", errorMessage(error));
  }
});
$("#save-ai-settings").addEventListener("click", () => saveSettings().catch(() => {}));
$$("[data-test-ai]").forEach((button) => button.addEventListener("click", () => testAi(button.dataset.testAi, button).catch(() => {})));

window.addEventListener("beforeunload", () => {
  if (state.testImageUrl) URL.revokeObjectURL(state.testImageUrl);
});
window.addEventListener("error", (event) => {
  showNotice("界面发生异常", errorMessage(event.error || event.message));
});
window.addEventListener("unhandledrejection", (event) => {
  if (event.reason?.name === "AbortError") return;
  showNotice("操作未完成", errorMessage(event.reason));
});

async function initializeWorkbench() {
  try {
    await restoreDraft();
    await restoreDraftAssets();
    await restoreTrendSnapshot();
  } catch (error) {
    showNotice("本地数据读取失败", errorMessage(error));
  }
  state.draftHydrated = true;
  renderMode();
  renderFiles();
  renderPublishMode();
  syncDraftState();
  window.scrollTo(0, 0);
  if (window.lucide) window.lucide.createIcons();
  if (desktop) {
    desktop.onStatus(applyBrowserStatus);
    desktop.getBrowserStatus().then(applyBrowserStatus).catch((error) => showNotice("工作台连接失败", errorMessage(error)));
    refreshLibraries().catch((error) => showNotice("知识库读取失败", errorMessage(error)));
    loadSettings().catch((error) => showNotice("AI 配置读取失败", errorMessage(error)));
  } else {
    $("#connection-chip").classList.remove("connected");
    showNotice("当前是浏览器预览", "请运行 npm run desktop，才能调用 AI、保存知识库并自动填表。");
  }
}

initializeWorkbench().catch((error) => showNotice("工作台初始化失败", errorMessage(error)));
