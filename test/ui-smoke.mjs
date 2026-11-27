import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { CdpClient, fetchJson, waitFor } from "../src/cdp.js";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const edgeCandidates = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe"
];

function findEdge() {
  return edgeCandidates.find((candidate) => existsSync(candidate));
}

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForServer(url) {
  return waitFor(async () => {
    try {
      const response = await fetch(`${url}/api/health`);
      return response.ok;
    } catch {
      return false;
    }
  }, { timeoutMs: 15_000, message: "本地工作台未启动。" });
}

const workDir = await mkdtemp(join(tmpdir(), "douyin-ui-smoke-"));
const fixturePath = join(workDir, "fixture.png");
const profileDir = join(workDir, "edge-profile");
const serverPort = await reservePort();
const debugPort = await reservePort();
const baseUrl = `http://127.0.0.1:${serverPort}`;
const smokeWidth = Math.max(720, Number(process.env.UI_SMOKE_WIDTH) || 1500);
const expectedVisibleTrendCards = smokeWidth <= 1320 ? 2 : 4;
const expectedBriefColumns = smokeWidth <= 720 ? 1 : 2;
let server;
let edge;
let client;

try {
  await writeFile(fixturePath, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z1ZkAAAAASUVORK5CYII=", "base64"));
  server = spawn(process.execPath, [join(rootDir, "src/server.js")], {
    cwd: rootDir,
    env: { ...process.env, PORT: String(serverPort) },
    stdio: "ignore",
    windowsHide: true
  });
  await waitForServer(baseUrl);

  const edgePath = findEdge();
  if (!edgePath) throw new Error("未找到 Microsoft Edge，无法执行界面冒烟测试。");
  edge = spawn(edgePath, [
    "--headless=new",
    "--disable-gpu",
    "--hide-scrollbars",
    "--no-first-run",
    "--disable-cache",
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${debugPort}`,
    `--window-size=${smokeWidth},1200`,
    baseUrl
  ], { stdio: "ignore", windowsHide: true });

  const target = await waitFor(async () => {
    try {
      const targets = await fetchJson(`http://127.0.0.1:${debugPort}/json/list`);
      return targets.find((item) => item.type === "page" && item.url.startsWith(baseUrl) && item.webSocketDebuggerUrl);
    } catch {
      return null;
    }
  }, { timeoutMs: 15_000, message: "无法连接无头 Edge 调试端口。" });

  client = await new CdpClient(target.webSocketDebuggerUrl).connect();
  const runtimeErrors = [];
  client.on("Runtime.exceptionThrown", ({ exceptionDetails }) => runtimeErrors.push(exceptionDetails?.text || "页面脚本异常"));
  client.on("Runtime.consoleAPICalled", ({ type, args }) => {
    if (type === "error") runtimeErrors.push(args.map((item) => item.value || item.description || "").join(" "));
  });
  await client.send("Runtime.enable");
  await client.send("Page.enable");
  await client.send("DOM.enable");

  const evaluate = async (expression) => {
    const result = await client.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || "界面脚本执行失败。");
    return result.result?.value;
  };

  await waitFor(async () => evaluate("document.readyState === 'complete' && document.querySelectorAll('.nav-item svg').length >= 4"), {
    timeoutMs: 10_000,
    message: "页面或图标未完成加载。"
  });

  const initial = await evaluate(`(() => ({
    title: document.title,
    sections: document.querySelectorAll("[data-section]").length,
    iconCount: document.querySelectorAll("svg.lucide").length,
    fillDisabled: document.querySelector("#fill-creator").disabled,
    modeCaption: document.querySelector("#mode-caption").textContent,
    briefFields: document.querySelectorAll(".brief-field textarea").length,
    briefAiButtons: document.querySelectorAll(".brief-ai-action").length,
    imageBriefVisible: !document.querySelector("#image-brief-field").hidden,
    generateLabel: document.querySelector("#generate-basics").textContent.trim(),
    generateDisabled: document.querySelector("#generate-basics").disabled,
    verifyAllAbsent: !document.querySelector("#verify-all-trends"),
    ideaLimit: document.querySelector("#idea-input").maxLength,
    imageBriefLimit: document.querySelector("#image-brief-input").maxLength,
    descriptionLimit: document.querySelector("#description-input").maxLength,
    imageSize: document.querySelector("#image-size").value,
    imageSizeOptions: document.querySelector("#image-size").options.length,
    visibility: document.querySelector('input[name="visibility"]:checked').value,
    declaration: document.querySelector("#declaration-select").value,
    allowSave: document.querySelector('input[name="allow-save"]:checked').value,
    statusInTopbar: Boolean(document.querySelector(".topbar .header-status")),
    statusRightOfTitle: document.querySelector(".header-status").getBoundingClientRect().left > document.querySelector(".topbar-title").getBoundingClientRect().right,
    statusSameRow: Math.abs(document.querySelector(".header-status").getBoundingClientRect().top - document.querySelector(".topbar-title").getBoundingClientRect().top) < 25,
    statusBeforeWorkspace: document.querySelector(".header-status").getBoundingClientRect().top < document.querySelector(".workspace-grid").getBoundingClientRect().top,
    hintSingleLine: getComputedStyle(document.querySelector("#publish-hint")).whiteSpace === "nowrap",
    clearFormLabel: document.querySelector("#clear-form").textContent.trim(),
    horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 1
  }))()`);
  if (initial.sections !== 4 || initial.iconCount < 4 || !initial.fillDisabled || !initial.modeCaption.includes("AI 生成") ||
    initial.briefFields !== 2 || initial.briefAiButtons !== 2 || !initial.imageBriefVisible || initial.generateLabel !== "生成作品图文" ||
    !initial.generateDisabled || !initial.verifyAllAbsent ||
    initial.ideaLimit !== 500 || initial.imageBriefLimit !== 500 || initial.descriptionLimit !== 500 ||
    initial.imageSize !== "1080x1920" || initial.imageSizeOptions < 8 || initial.visibility !== "public" || initial.declaration !== "ai" || initial.allowSave !== "false" ||
    !initial.statusInTopbar || !initial.statusRightOfTitle ||
    !initial.statusSameRow || !initial.statusBeforeWorkspace || !initial.hintSingleLine ||
    initial.clearFormLabel !== "清空表单" || initial.horizontalOverflow) {
    throw new Error(`初始界面检查失败：${JSON.stringify(initial)}`);
  }

  const edited = await evaluate(`(() => {
    const setValue = (selector, value) => {
      const element = document.querySelector(selector);
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")?.set;
      if (setter) setter.call(element, value); else element.value = value;
      element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
    };
    setValue("#idea-input", "周末城市散步图文");
    setValue("#image-brief-input", "清晨城市街道，低机位跟拍，暖色树影");
    setValue("#title-input", "城市散步指南");
    setValue("#description-input", "沿着街区慢慢走，记录城市里容易被忽略的细节。");
    setValue("#hashtags-input", "#城市散步 #生活方式");
    return {
      titleCount: document.querySelector("#title-count").textContent,
      descriptionCount: document.querySelector("#description-count").textContent,
      ideaCount: document.querySelector("#idea-count").textContent,
      imageBriefCount: document.querySelector("#image-brief-count").textContent,
      draftState: document.querySelector("#draft-state").textContent,
      generateDisabled: document.querySelector("#generate-basics").disabled
    };
  })()`);
  if (edited.titleCount !== "6 / 20" || !edited.descriptionCount.endsWith("/ 500") ||
    !edited.ideaCount.endsWith("/ 500 字") || !edited.imageBriefCount.endsWith("/ 500 字") ||
    edited.draftState !== "待生成") {
    throw new Error(`字段同步检查失败：${JSON.stringify(edited)}`);
  }
  const hashtagLimit = await evaluate(`(() => {
    const input = document.querySelector("#hashtags-input");
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set;
    setter.call(input, "#一 #二 #三 #四 #五 #六");
    input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: input.value }));
    const result = {
      count: document.querySelector("#hashtags-count").textContent,
      warning: document.querySelector("#hashtags-count").classList.contains("limit-warning")
    };
    setter.call(input, "#城市散步 #生活方式");
    input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: input.value }));
    return result;
  })()`);
  if (hashtagLimit.count !== "6 / 5" || !hashtagLimit.warning) {
    throw new Error(`话题数量限制检查失败：${JSON.stringify(hashtagLimit)}`);
  }

  const modeAndDialog = await evaluate(`(() => {
    document.querySelector('[data-mode="existing"]').click();
    const existingActive = document.querySelector('[data-mode="existing"]').classList.contains("active");
    const countHidden = document.querySelector("#count-setting").hidden;
    const imageBriefHidden = document.querySelector("#image-brief-field").hidden;
    document.querySelector('[data-mode="generate"]').click();
    const imageBriefVisible = !document.querySelector("#image-brief-field").hidden;
    document.querySelector('.ai-action[data-field="title"]').click();
    const dialogOpen = document.querySelector("#rewrite-dialog").open;
    document.querySelector("#rewrite-dismiss").click();
    document.querySelector('[data-nav="knowledge"]').click();
    const knowledgeVisible = !document.querySelector('[data-section="knowledge"]').hidden;
    document.querySelector("#new-library").click();
    const libraryDialogOpen = document.querySelector("#library-dialog").open;
    document.querySelector("#library-dialog-close").click();
    document.querySelector('[data-nav="about"]').click();
    const aboutVisible = !document.querySelector('[data-section="about"]').hidden;
    const authorText = document.querySelector(".author-panel").innerText;
    const authorHref = document.querySelector(".author-link").getAttribute("href");
    const footerText = document.querySelector(".footer").innerText;
    document.querySelector('[data-nav="compose"]').click();
    return {
      existingActive,
      countHidden,
      imageBriefHidden,
      imageBriefVisible,
      dialogOpen,
      knowledgeVisible,
      libraryDialogOpen,
      aboutVisible,
      authorText,
      authorHref,
      footerText
    };
  })()`);
  if (!modeAndDialog.existingActive || !modeAndDialog.countHidden || !modeAndDialog.imageBriefHidden ||
    !modeAndDialog.imageBriefVisible || !modeAndDialog.dialogOpen || !modeAndDialog.knowledgeVisible ||
    !modeAndDialog.libraryDialogOpen || !modeAndDialog.aboutVisible ||
    !modeAndDialog.authorText.includes("Lumos") || !modeAndDialog.authorText.includes("2326815976") ||
    modeAndDialog.authorHref !== "https://github.com/2326815976" ||
    !modeAndDialog.footerText.includes("Copyright") && !modeAndDialog.footerText.includes("© 2026 Lumos")) {
    throw new Error(`交互检查失败：${JSON.stringify(modeAndDialog)}`);
  }

  const documentNode = await client.send("DOM.getDocument", { depth: -1, pierce: true });
  const fileInput = await client.send("DOM.querySelector", { nodeId: documentNode.root.nodeId, selector: "#image-input" });
  if (!fileInput.nodeId) throw new Error("未找到图片上传控件。");
  await client.send("DOM.setFileInputFiles", { nodeId: fileInput.nodeId, files: [fixturePath] });
  await waitFor(async () => (await evaluate("document.querySelector('#asset-count').textContent")).includes("1 张"), {
    timeoutMs: 5_000,
    message: "图片选择后界面未更新。"
  });

  const assetState = await evaluate(`(() => ({
    count: document.querySelector("#asset-count").textContent,
    coverOptions: document.querySelector("#cover-index").options.length,
    coverVisible: !document.querySelector("#cover-control").hidden,
    assetsState: document.querySelector("#assets-state").textContent,
    gridSlots: document.querySelectorAll("#asset-list .asset-item").length,
    helpSingleLine: getComputedStyle(document.querySelector("#asset-help")).whiteSpace === "nowrap",
    coverCopy: document.querySelector("#cover-control").innerText,
    redundantAssetTip: Boolean(document.querySelector("#asset-drop-tip")),
    redundantPreviewHint: Boolean(document.querySelector("#image-preview-hint")),
    horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 1
  }))()`);
  if (assetState.coverOptions !== 1 || !assetState.coverVisible || !assetState.assetsState.includes("1 张") ||
    assetState.gridSlots !== 9 || !assetState.helpSingleLine || assetState.redundantAssetTip ||
    assetState.redundantPreviewHint || assetState.coverCopy.includes("默认第一张展示图") || assetState.horizontalOverflow) {
    throw new Error(`素材状态检查失败：${JSON.stringify(assetState)}`);
  }
  await evaluate("document.querySelector('#remove-all-images').click()");
  const confirmOpened = await evaluate("document.querySelector('#confirm-dialog').open");
  await evaluate("document.querySelector('#confirm-cancel').click()");
  if (!confirmOpened || (await evaluate("document.querySelector('#asset-count').textContent")).includes("0 张")) {
    throw new Error("素材清空确认弹窗未正确工作。");
  }

  await client.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `window.__saveShouldFail = true;
    window.__generationShouldFail = true;
    window.__generationCalls = 0;
    window.__draftCleared = false;
    window.__published = null;
    window.__reviewCalls = 0;
    window.__researchCalls = 0;
    window.__researchShouldRetry = true;
    window.__savedAssets = null;
    window.__musicCandidates = null;
    window.__savedImage = null;
    window.__rewritePayload = null;
    window.__rewriteShouldFail = false;
    window.__reviewPayload = null;
    window.__planPayload = null;
    window.__planShouldFail = false;
    window.__planCalls = 0;
    window.__generationPayloads = [];
    window.__fetchTrendCalls = Number(localStorage.getItem("__fetchTrendCalls") || 0);
    window.__fetchTrendPayloads = [];
    const testPng = () => Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z1ZkAAAAASUVORK5CYII="), (character) => character.charCodeAt(0));
    window.desktop = {
      getBrowserStatus: async () => ({ browserExpanded: false, verificationPending: false }),
      setBrowserExpanded: async () => ({ browserExpanded: false, verificationPending: false }),
      getAiSettings: async () => ({
        text: { endpoint: "", model: "", hasKey: false },
        image: { endpoint: "", model: "", hasKey: false }
      }),
      getDraft: async () => {
        try {
          const saved = JSON.parse(localStorage.getItem("__savedDraft") || "null");
          if (saved) return saved;
        } catch {}
        return {
          title: "远程草稿",
          description: "从本机存储恢复的草稿内容",
          hashtags: "#恢复测试",
          mode: "generate",
          imageCount: "2",
          imageSize: "1080x1920",
          visibility: "private",
          allowSave: "true",
          publishMode: "now",
          updatedAt: Date.now() + 100000
        };
      },
      saveDraft: async (draft) => {
        localStorage.setItem("__savedDraft", JSON.stringify(draft));
        return draft;
      },
      getDraftAssets: async () => {
        const count = Number(localStorage.getItem("__savedAssetCount") || 0);
        let manifest = [];
        try { manifest = JSON.parse(localStorage.getItem("__savedAssetManifest") || "[]"); } catch {}
        return {
          images: Array.from({ length: count }, (_value, index) => ({
            name: manifest[index]?.name || \`stored-\${index + 1}.png\`,
            type: "image/png",
            bytes: testPng(),
            role: manifest[index]?.role || "reference",
            promptIndex: manifest[index]?.promptIndex,
            lastModified: manifest[index]?.lastModified || 456
          })),
          coverImageIndex: Number(localStorage.getItem("__savedCover") || 0),
          coverExplicit: localStorage.getItem("__savedCoverExplicit") === "true",
          updatedAt: Date.now()
        };
      },
      saveDraftAssets: async (payload) => {
        window.__savedAssets = payload;
        localStorage.setItem("__savedAssetCount", String(payload.images.length));
        localStorage.setItem("__savedAssetManifest", JSON.stringify(payload.images.map(({ name, type, role, promptIndex, lastModified }) => ({
          name, type, role, promptIndex, lastModified
        }))));
        localStorage.setItem("__savedCover", String(payload.coverImageIndex));
        localStorage.setItem("__savedCoverExplicit", String(payload.coverExplicit));
        return { images: payload.images, coverImageIndex: payload.coverImageIndex, coverExplicit: payload.coverExplicit };
      },
      clearDraft: async () => {
        localStorage.removeItem("__savedAssetCount");
        localStorage.removeItem("__savedCover");
        localStorage.removeItem("__savedCoverExplicit");
        localStorage.removeItem("__savedAssetManifest");
        localStorage.removeItem("__savedDraft");
        window.__draftCleared = true;
      },
      getTrendSnapshot: async () => {
        try { return JSON.parse(localStorage.getItem("__trendSnapshot") || "null"); } catch { return null; }
      },
      saveTrendSnapshot: async (snapshot) => {
        localStorage.setItem("__trendSnapshot", JSON.stringify(snapshot));
        return snapshot;
      },
      chooseImages: async () => [
        { name: "picker-a.png", type: "image/png", bytes: testPng() },
        { name: "picker-b.png", type: "image/png", bytes: testPng() }
      ],
      saveAiSettings: async () => {
        if (window.__saveShouldFail) throw new Error("模拟保存失败");
        return {
          text: { endpoint: "https://example.com/v1/chat/completions", model: "test-chat", hasKey: true },
          image: { endpoint: "https://example.com/v1/images/generations", model: "test-image", hasKey: true }
        };
      },
      testAi: async (kind, config) => {
        window.__testedConfig = { kind, config };
        return kind === "text" ? {
          kind: "text",
          ok: true,
          durationMs: 321,
          request: { endpoint: config.endpoint, body: { model: config.model, messages: [{ role: "user", content: "connectivity_test" }] } },
          response: { content: "{\\"ok\\":true,\\"message\\":\\"连接成功\\"}" }
        } : {
          kind: "image",
          ok: true,
          durationMs: 654,
          request: { endpoint: config.endpoint, body: { model: config.model, prompt: "测试海报", size: "1024x1024" } },
          response: { source: "base64", contentType: "image/png", bytes: 68 },
          type: "image/png",
          bytes: testPng()
        };
      },
      planAi: async (payload) => {
        window.__planCalls += 1;
        if (window.__planShouldFail) throw new Error("模拟文案生成失败");
        window.__planPayload = payload;
        return {
          draft: {
            title: "城市散步指南",
            description: "沿着街区慢慢走，记录城市里容易被忽略的细节，从街角店铺、树影和通勤人群中发现真实的生活节奏，让读者看完就能规划自己的散步路线。",
            hashtags: "#城市散步 #生活方式",
            music: "城市夜行 - 测试歌手"
          },
          musicCandidates: [
            { title: "城市夜行", artist: "测试歌手", reason: "节奏与夜间散步场景匹配" },
            { title: "晚风", artist: "测试歌手二", reason: "情绪自然放松" }
          ],
          imageBrief: "城市街景纪实摄影，清晨暖光，统一暖灰色调",
          prompts: ["城市散步插图一", "城市散步插图二"],
          sources: []
        };
      },
      fetchTrends: async (payload) => {
        window.__fetchTrendCalls += 1;
        window.__fetchTrendPayloads.push(payload);
        localStorage.setItem("__fetchTrendCalls", String(window.__fetchTrendCalls));
        const round = window.__fetchTrendCalls;
        return {
          source: "百度热搜 / 微博热搜 / 抖音热搜 / 游戏热门榜",
          aiEnhanced: false,
          fetchedAt: 1764140700000 + round * 60_000,
          ideas: Array.from({ length: 10 }, (_value, index) => ({
            source: ["百度热搜", "微博热搜", "抖音热搜", "游戏热门榜"][index % 4],
            sourceTitle: (round === 1 ? "测试热点" : "第" + round + "轮热点") + (index + 1),
            title: round === 1 ? "综合热点" + (index + 1) : "新热点" + round + "-" + (index + 1),
            summary: "围绕第 " + round + " 轮第 " + (index + 1) + " 条热点，简要说明事件主体、背景和值得讨论的问题。",
            heat: (1000 - index * 20) + "万",
            heatScore: 100 - index * 3
          }))
        };
      },
      researchTopic: async ({ title }) => {
        const callNumber = ++window.__researchCalls;
        await new Promise((resolve) => setTimeout(resolve, 40));
        if (window.__researchShouldRetry && callNumber === 1) throw new Error("模拟首次核对失败");
        return {
          brief: "创作简报：" + title + "。北京时间测试日期，事件主体完成关键进展，核心数据为 111 比 104，关键人物贡献主要数据，结果改变了近期走势，并向观众解释比赛过程和后续影响。",
          imagePrompt: "比赛现场写实新闻摄影，关键人物完成决定性动作，观众席灯光璀璨，低机位抓拍，色彩统一。",
          sources: [
            { source: "测试体育", title: "权威比赛战报", url: "https://example.com/report" }
          ]
        };
      },
      rewriteAi: async (payload) => {
        if (window.__rewriteShouldFail) throw new Error("Error invoking remote method 'ai-rewrite': Error: 模拟 AI 改写失败");
        window.__rewritePayload = payload;
        return "城市夜行路线，藏着多少人的真实生活？";
      },
      reviewAi: async (payload) => {
        const { draft } = payload;
        window.__reviewPayload = payload;
        window.__reviewCalls += 1;
        if (window.__reviewCalls === 1) {
          return {
            approved: false,
            issues: ["作品描述需要进一步补充可执行信息"],
            optimized: {
              ...draft,
              title: "城市散步实用指南",
              description: "沿着街区慢慢走，记录城市里容易被忽略的细节，从街角店铺、树影和通勤人群中发现真实的生活节奏，并整理出一条适合周末体验的城市散步路线。",
              hashtags: "#城市散步 #周末路线",
              music: "城市夜行 - 测试歌手"
            }
          };
        }
        return {
          approved: true,
          issues: [],
          optimized: draft
        };
      },
      generateImage: async (payload) => {
        window.__generationCalls += 1;
        window.__generationPayloads.push(payload);
        if (window.__generationShouldFail && window.__generationCalls === 2) throw new Error("模拟第二张生图失败");
        return { bytes: testPng(), type: "image/png", extension: "png" };
      },
      saveImage: async (payload) => {
        window.__savedImage = payload;
        return { saved: true, canceled: false, path: "E:\\\\Pictures\\\\" + payload.name };
      },
      applyMusic: async ({ music, candidates }) => {
        window.__musicCandidates = candidates;
        return { ok: true, track: music, fallback: false };
      },
      fillCreator: async () => ({ ok: true, warnings: [], filled: { titleDone: true, textDone: true } }),
      publishCreator: async (payload) => {
        window.__published = payload;
        return { ok: true, url: "https://creator.douyin.com/creator-micro/content/manage" };
      },
      listKnowledge: async () => [],
      onStatus: () => () => {}
    };`
  });
  await client.send("Page.reload", { ignoreCache: true });
  await waitFor(async () => evaluate("document.readyState === 'complete' && document.querySelector('#save-ai-settings') && [...document.querySelectorAll('[data-test-ai]')].every((button) => button.textContent.includes('测试模型'))"), {
    timeoutMs: 10_000,
    message: "模拟桌面环境页面未完成加载。"
  });
  await waitFor(async () => evaluate("document.querySelector('#title-input').value === '远程草稿' && document.querySelector('#image-size').value === '1080x1920' && document.querySelector('input[name=\"visibility\"]:checked').value === 'public' && document.querySelector('input[name=\"allow-save\"]:checked').value === 'false'"), {
    timeoutMs: 5_000,
    message: "本地持久化草稿没有正确恢复。"
  });
  await evaluate(`(() => {
    const setValue = (selector, value) => {
      const element = document.querySelector(selector);
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value").set;
      setter.call(element, value);
      element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
    };
    setValue("#idea-input", "周末城市散步图文");
    setValue("#image-brief-input", "清晨城市街道，低机位跟拍，暖色树影");
    window.__rewritePayload = null;
    document.querySelector('.brief-ai-action[data-field="idea"]').click();
    document.querySelector("#rewrite-confirm").click();
  })()`);
  await waitFor(async () => evaluate("window.__rewritePayload?.field === 'idea' && !document.body.hasAttribute('aria-busy')"), {
    timeoutMs: 5_000,
    message: "热点事实与讨论点的 AI 改写没有执行。"
  });
  const ideaRewrite = await evaluate("window.__rewritePayload");
  if (!ideaRewrite.idea.includes("周末城市散步图文") || !ideaRewrite.imageBrief.includes("暖色树影")) {
    throw new Error(`热点事实 AI 改写上下文不完整：${JSON.stringify(ideaRewrite)}`);
  }
  await evaluate(`(() => {
    const setValue = (selector, value) => {
      const element = document.querySelector(selector);
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value").set;
      setter.call(element, value);
      element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
    };
    setValue("#idea-input", "周末城市散步图文");
    window.__rewritePayload = null;
    document.querySelector('.brief-ai-action[data-field="imageBrief"]').click();
    document.querySelector("#rewrite-confirm").click();
  })()`);
  await waitFor(async () => evaluate("window.__rewritePayload?.field === 'imageBrief' && !document.body.hasAttribute('aria-busy')"), {
    timeoutMs: 5_000,
    message: "生图提示词的 AI 改写没有执行。"
  });
  const imageBriefRewrite = await evaluate("window.__rewritePayload");
  if (!imageBriefRewrite.idea.includes("周末城市散步图文") || !imageBriefRewrite.imageBrief.includes("暖色树影")) {
    throw new Error(`生图提示词 AI 改写上下文不完整：${JSON.stringify(imageBriefRewrite)}`);
  }
  await evaluate(`(() => {
    const setValue = (selector, value) => {
      const element = document.querySelector(selector);
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value").set;
      setter.call(element, value);
      element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
    };
    setValue("#idea-input", "周末城市散步图文");
    setValue("#image-brief-input", "清晨城市街道，低机位跟拍，暖色树影");
  })()`);
  await evaluate(`(() => {
    window.__rewriteShouldFail = true;
    document.querySelector('.brief-ai-action[data-field="idea"]').click();
    document.querySelector("#rewrite-confirm").click();
  })()`);
  await waitFor(async () => evaluate("document.querySelector('#notice-title').textContent === '操作未完成' && !document.body.hasAttribute('aria-busy')"), {
    timeoutMs: 5_000,
    message: "AI 改写失败后的错误提示没有恢复可操作状态。"
  });
  const rewriteErrorText = await evaluate("document.querySelector('#notice-text').textContent");
  if (rewriteErrorText !== "模拟 AI 改写失败") {
    throw new Error(`Electron 错误前缀没有清理：${rewriteErrorText}`);
  }
  await evaluate("window.__rewriteShouldFail = false; document.querySelector('#notice-close').click()");
  await evaluate("document.querySelector('#fetch-trends').click()");
  await waitFor(async () => evaluate("document.querySelectorAll('.trend-card').length === 10"), {
    timeoutMs: 5_000,
    message: "综合热搜没有拉取 10 条。"
  });
  const initialTrends = await evaluate(`(() => ({
    verifyButtons: document.querySelectorAll(".trend-verify-button").length,
    verifying: document.querySelectorAll(".trend-card.verifying").length,
    researchCalls: window.__researchCalls,
    summaries: document.querySelectorAll(".trend-summary").length,
    summaryText: document.querySelector(".trend-summary")?.textContent || "",
    generateDisabled: document.querySelector("#generate-basics").disabled
  }))()`);
  if (initialTrends.verifyButtons !== 0 || initialTrends.verifying !== 0 || initialTrends.researchCalls !== 0 ||
    initialTrends.summaries !== 10 || !initialTrends.summaryText.includes("事件主体") || initialTrends.generateDisabled) {
    throw new Error(`热点默认不应自动核对：${JSON.stringify(initialTrends)}`);
  }
  await evaluate(`(() => {
    const list = document.querySelector("#trend-list");
    const card = document.querySelectorAll(".trend-card-main")[0];
    let captureAttempts = 0;
    const originalCapture = list.setPointerCapture;
    list.setPointerCapture = function (pointerId) {
      captureAttempts += 1;
      return originalCapture.call(this, pointerId);
    };
    const event = (type) => new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 17, pointerType: "mouse", button: 0, clientX: 420 });
    card.dispatchEvent(event("pointerdown"));
    card.dispatchEvent(event("pointerup"));
    card.click();
    list.setPointerCapture = originalCapture;
    window.__captureAttempts = captureAttempts;
  })()`);
  await waitFor(async () => evaluate("document.querySelector('.trend-card.selected')?.querySelector('.trend-state')?.textContent === '已回填' && document.querySelector('#idea-input').value.includes('创作简报：综合热点1') && document.querySelector('#image-brief-input').value.includes('新闻摄影')"), {
    timeoutMs: 5_000,
    message: "点击热点卡片后没有自动联网检索并回填。"
  });
  const singleVerify = await evaluate(`(() => ({
    researchCalls: window.__researchCalls,
    selected: document.querySelectorAll(".trend-card.selected").length,
    state: document.querySelector(".trend-card.selected .trend-state").textContent,
    idea: document.querySelector("#idea-input").value,
    imageBrief: document.querySelector("#image-brief-input").value,
    captureAttempts: window.__captureAttempts,
    generateDisabled: document.querySelector("#generate-basics").disabled,
    status: document.querySelector("#trend-status").textContent
  }))()`);
  if (singleVerify.researchCalls < 2 || singleVerify.selected !== 1 || singleVerify.state !== "已回填" ||
    !singleVerify.idea.includes("创作简报：综合热点1") || !singleVerify.imageBrief.includes("新闻摄影") ||
    singleVerify.captureAttempts !== 0 || singleVerify.generateDisabled ||
    !singleVerify.status.includes("已回填")) {
    throw new Error(`点击热点自动检索状态错误：${JSON.stringify(singleVerify)}`);
  }
  await evaluate("document.querySelectorAll('.trend-card-main')[1].click()");
  await waitFor(async () => evaluate("document.querySelector('#idea-input').value.includes('创作简报：综合热点2') && document.querySelectorAll('.trend-card.selected').length === 1"), {
    timeoutMs: 5_000,
    message: "切换到另一热点后没有重新联网回填。"
  });
  const secondSelectionCalls = await evaluate("window.__researchCalls");
  await evaluate("document.querySelectorAll('.trend-card-main')[0].click()");
  await waitFor(async () => evaluate("document.querySelector('#idea-input').value.includes('创作简报：综合热点1')"), {
    timeoutMs: 3_000,
    message: "已核对热点再次点击后没有恢复缓存结果。"
  });
  const verifiedRefill = await evaluate(`(() => ({
    idea: document.querySelector("#idea-input").value,
    imageBrief: document.querySelector("#image-brief-input").value,
    researchCalls: window.__researchCalls,
    status: document.querySelector("#trend-status").textContent,
    selected: document.querySelectorAll(".trend-card.selected").length
  }))()`);
  if (!verifiedRefill.idea.includes("创作简报：综合热点1") || !verifiedRefill.imageBrief.includes("新闻摄影") ||
    verifiedRefill.researchCalls !== secondSelectionCalls || !verifiedRefill.status.includes("已回填") || verifiedRefill.selected !== 1) {
    throw new Error(`热点事实缓存复用失败：${JSON.stringify(verifiedRefill)}`);
  }
  const trendLayout = await evaluate(`(() => {
    const list = document.querySelector("#trend-list");
    const cards = [...document.querySelectorAll(".trend-card")];
    const listRect = list.getBoundingClientRect();
    const radarRect = document.querySelector(".hot-radar").getBoundingClientRect();
    const editorRect = document.querySelector(".brief-grid").getBoundingClientRect();
    const title = cards[0].querySelector("strong");
    const summary = cards[0].querySelector(".trend-summary");
    const titleStyle = getComputedStyle(title);
    const summaryStyle = getComputedStyle(summary);
    return {
      status: document.querySelector("#trend-status").textContent,
      countLabel: document.querySelector("#trend-count").textContent,
      horizontalScrollable: list.scrollWidth > list.clientWidth,
      fullyVisibleCards: cards.filter((card) => {
        const rect = card.getBoundingClientRect();
        return rect.left >= listRect.left - 1 && rect.right <= listRect.right + 1;
      }).length,
      fifthRightOfViewport: cards[4].getBoundingClientRect().left >= listRect.right - 1,
      prevEnabled: !document.querySelector("#trend-prev").disabled,
      nextEnabled: !document.querySelector("#trend-next").disabled,
      cardHeight: cards[0].getBoundingClientRect().height,
      titleLines: title.getBoundingClientRect().height / parseFloat(titleStyle.lineHeight),
      summaryLines: summary.getBoundingClientRect().height / parseFloat(summaryStyle.lineHeight),
      titleEllipsis: titleStyle.textOverflow === "ellipsis" && titleStyle.whiteSpace === "nowrap",
      tooltipComplete: cards[0].title.includes(title.textContent) && cards[0].title.includes(summary.textContent),
      directBriefColumns: getComputedStyle(document.querySelector(".brief-fields")).gridTemplateColumns.split(" ").filter(Boolean).length,
      radarBeforeEditor: radarRect.bottom <= editorRect.top + 1,
      statusSingleLine: getComputedStyle(document.querySelector("#trend-status")).whiteSpace === "nowrap",
      scores: cards.map((card) => Number(card.dataset.heatScore))
    };
  })()`);
  if (trendLayout.countLabel !== "10 条新热点" || !trendLayout.status.includes("查询时间") || !trendLayout.horizontalScrollable ||
    trendLayout.fullyVisibleCards < expectedVisibleTrendCards || !trendLayout.fifthRightOfViewport ||
    trendLayout.prevEnabled || !trendLayout.nextEnabled ||
    trendLayout.cardHeight < 120 || trendLayout.cardHeight > 145 || trendLayout.directBriefColumns !== expectedBriefColumns ||
    trendLayout.titleLines > 1.1 || trendLayout.summaryLines > 3.1 ||
    !trendLayout.titleEllipsis || !trendLayout.tooltipComplete ||
    !trendLayout.radarBeforeEditor || !trendLayout.statusSingleLine ||
    !trendLayout.scores.every((score, index) => index === 0 || trendLayout.scores[index - 1] >= score)) {
    throw new Error(`热搜 10 条滚动布局检查失败：${JSON.stringify(trendLayout)}`);
  }
  const dragScroll = await evaluate(`(() => {
    const list = document.querySelector("#trend-list");
    list.scrollLeft = 0;
    const event = (type, x) => new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 9, pointerType: "mouse", button: 0, clientX: x });
    list.dispatchEvent(event("pointerdown", 520));
    list.dispatchEvent(event("pointermove", 380));
    list.dispatchEvent(event("pointerup", 380));
    return list.scrollLeft;
  })()`);
  if (dragScroll < 80) throw new Error(`热点雷达拖拽横向滚动失败：${dragScroll}`);
  await evaluate("document.querySelector('#trend-list').scrollLeft = 0; document.querySelector('#trend-next').click()");
  await waitFor(async () => evaluate("document.querySelector('#trend-list').scrollLeft > 20 && !document.querySelector('#trend-prev').disabled"), {
    timeoutMs: 3_000,
    message: "热点雷达右箭头没有滚到下一组热点。"
  });
  await evaluate("document.querySelector('#trend-list').scrollTo({ left: 0, behavior: 'instant' })");
  const favoriteBeforeRefresh = await evaluate(`(() => {
    const card = document.querySelectorAll(".trend-card")[1];
    const title = card.querySelector(".trend-card-main strong").textContent;
    const researchCalls = window.__researchCalls;
    card.querySelector(".trend-favorite").click();
    return {
      title,
      researchCalls,
      active: document.querySelectorAll(".trend-card")[0].querySelector(".trend-favorite").classList.contains("active"),
      pressed: document.querySelectorAll(".trend-card")[0].querySelector(".trend-favorite").getAttribute("aria-pressed")
    };
  })()`);
  await waitFor(async () => evaluate("JSON.parse(localStorage.getItem('__trendSnapshot') || '{}').ideas?.[0]?.favorite === true"), {
    timeoutMs: 3_000,
    message: "点击星星后收藏状态没有持久化。"
  });
  if (!favoriteBeforeRefresh.active || favoriteBeforeRefresh.pressed !== "true" ||
    favoriteBeforeRefresh.researchCalls !== (await evaluate("window.__researchCalls"))) {
    throw new Error(`热点收藏按钮状态错误：${JSON.stringify(favoriteBeforeRefresh)}`);
  }
  await evaluate("document.querySelector('#fetch-trends').click()");
  await waitFor(async () => evaluate("document.querySelectorAll('.trend-card').length === 11 && document.querySelector('#trend-count').textContent.includes('10 条新热点') && document.querySelector('#trend-count').textContent.includes('1 条收藏')"), {
    timeoutMs: 5_000,
    message: "刷新热点后没有保留收藏并追加 10 条新热点。"
  });
  const favoriteAfterRefresh = await evaluate(`(() => {
    const cards = [...document.querySelectorAll(".trend-card")];
    const first = cards[0];
    return {
      firstTitle: first.querySelector(".trend-card-main strong").textContent,
      firstFavorite: first.querySelector(".trend-favorite").classList.contains("active"),
      firstState: first.querySelector(".trend-state").textContent,
      titles: cards.map((card) => card.querySelector(".trend-card-main strong").textContent),
      freshStates: cards.slice(1).map((card) => card.querySelector(".trend-state").textContent),
      exclude: window.__fetchTrendPayloads[1]?.exclude || [],
      researchCalls: window.__researchCalls
    };
  })()`);
  if (favoriteAfterRefresh.firstTitle !== favoriteBeforeRefresh.title || !favoriteAfterRefresh.firstFavorite ||
    favoriteAfterRefresh.firstState !== "已回填" ||
    favoriteAfterRefresh.titles.slice(1).some((title) => title === favoriteAfterRefresh.firstTitle) ||
    favoriteAfterRefresh.titles.filter((title) => title === favoriteAfterRefresh.firstTitle).length !== 1 ||
    !favoriteAfterRefresh.exclude.includes(favoriteBeforeRefresh.title) ||
    favoriteAfterRefresh.researchCalls !== favoriteBeforeRefresh.researchCalls) {
    throw new Error(`收藏热点刷新保留或去重失败：${JSON.stringify(favoriteAfterRefresh)}`);
  }
  await evaluate("document.querySelector('#asset-list .asset-item.empty').click()");
  await waitFor(async () => evaluate("document.querySelector('#asset-count').textContent.includes('2 张')"), {
    timeoutMs: 5_000,
    message: "桌面图片选择器返回结果后没有加入素材。"
  });
  const initialCover = await evaluate(`(() => ({
    value: document.querySelector("#cover-index").value,
    firstOption: document.querySelector("#cover-index").options[0]?.textContent || ""
  }))()`);
  if (initialCover.value !== "0" || !initialCover.firstOption.includes("picker-a.png")) {
    throw new Error(`默认封面检查失败：${JSON.stringify(initialCover)}`);
  }
  const reordered = await evaluate(`(() => {
    const tiles = [...document.querySelectorAll("#asset-list .asset-item[data-image-index]")];
    const transfer = new DataTransfer();
    tiles[0].dispatchEvent(new DragEvent("dragstart", { bubbles: true, dataTransfer: transfer }));
    tiles[1].dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: transfer }));
    tiles[1].dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
    return {
      options: [...document.querySelectorAll("#cover-index option")].map((option) => option.textContent),
      coverIndex: document.querySelector("#cover-index").value
    };
  })()`);
  if (!reordered.options[0].includes("picker-b.png") || !reordered.options[1].includes("picker-a.png") || reordered.coverIndex !== "0") {
    throw new Error(`九宫格拖拽排序失败：${JSON.stringify(reordered)}`);
  }
  const preview = await evaluate(`(() => {
    const tiles = [...document.querySelectorAll("#asset-list .asset-item[data-image-index]")];
    tiles[1].click();
    const dialog = document.querySelector("#image-preview-dialog");
    const opened = dialog.open;
    const position = document.querySelector("#image-preview-position").textContent;
    const imageLoaded = Boolean(document.querySelector("#image-preview-img").src);
    const toolbar = document.querySelector(".image-preview-toolbar").getBoundingClientRect();
    const stage = document.querySelector(".image-preview-stage").getBoundingClientRect();
    document.querySelector("#image-preview-save").click();
    document.querySelector("#image-preview-cover").click();
    const coverIndex = document.querySelector("#cover-index").value;
    return {
      opened,
      position,
      imageLoaded,
      coverIndex,
      toolbarAboveStage: toolbar.bottom <= stage.top + 1,
      toolbarNotBottom: toolbar.top < dialog.getBoundingClientRect().bottom - 120
    };
  })()`);
  if (process.env.UI_SMOKE_PREVIEW_SCREENSHOT) {
    const screenshot = await client.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    await writeFile(process.env.UI_SMOKE_PREVIEW_SCREENSHOT, Buffer.from(screenshot.data, "base64"));
  }
  if (!preview.opened || preview.position !== "2 / 2" || !preview.imageLoaded || preview.coverIndex !== "1" ||
    !preview.toolbarAboveStage || !preview.toolbarNotBottom) {
    throw new Error(`图片放大预览或设为封面失败：${JSON.stringify(preview)}`);
  }
  await waitFor(async () => evaluate("window.__savedImage?.bytes?.length > 0 && window.__savedImage?.name === 'picker-a.png'"), {
    timeoutMs: 5_000,
    message: "作品图片没有保存到本地。"
  });
  await evaluate("document.querySelector('#image-preview-dialog').close()");
  await waitFor(async () => evaluate("window.__savedAssets?.images.length === 2 && window.__savedAssets?.coverImageIndex === 1"), {
    timeoutMs: 5_000,
    message: "作品图片没有写入本地草稿素材。"
  });
  await client.send("Page.reload", { ignoreCache: true });
  await waitFor(async () => evaluate("document.readyState === 'complete' && document.querySelector('#asset-count')?.textContent.includes('2 张') && document.querySelector('#cover-index')?.value === '1'"), {
    timeoutMs: 10_000,
    message: "重启恢复后没有重新显示本地作品图片和封面。"
  });
  await waitFor(async () => evaluate("document.querySelectorAll('.trend-card').length === 11 && document.querySelector('#trend-status').textContent.includes('查询时间')"), {
    timeoutMs: 5_000,
    message: "重启恢复后没有重新显示本地热点快照和查询时间。"
  });
  const restoredTrends = await evaluate(`(() => ({
    fetchCalls: window.__fetchTrendCalls,
    status: document.querySelector("#trend-status").textContent,
    cards: document.querySelectorAll(".trend-card").length,
    researchCalls: window.__researchCalls,
    states: [...document.querySelectorAll(".trend-state")].map((node) => node.textContent)
  }))()`);
  if (restoredTrends.fetchCalls !== 2 || restoredTrends.cards !== 11 || restoredTrends.researchCalls !== 0 ||
    restoredTrends.states[0] !== "已回填" ||
    restoredTrends.states.slice(1).some((state) => state !== "点击检索") || !restoredTrends.status.includes("查询时间")) {
    throw new Error(`本地热点快照恢复失败：${JSON.stringify(restoredTrends)}`);
  }
  if (process.env.UI_SMOKE_ASSET_SCREENSHOT) {
    const screenshot = await client.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    await writeFile(process.env.UI_SMOKE_ASSET_SCREENSHOT, Buffer.from(screenshot.data, "base64"));
  }
  await evaluate(`(() => {
    const input = document.querySelector("#idea-input");
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set;
    setter.call(input, "测试部分生图失败后继续生成");
    input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: input.value }));
    window.__planShouldFail = true;
    window.__generationCalls = 0;
    window.__generationPayloads = [];
    document.querySelector("#generate-basics").click();
  })()`);
  await waitFor(async () => evaluate("document.querySelector('#generation-status-title').textContent === '文案生成失败' && !document.querySelector('#retry-text-generation').hidden"), {
    timeoutMs: 5_000,
    message: "文案生成失败后没有出现手动重试入口。"
  });
  const textFailureRecovery = await evaluate(`(() => ({
    status: document.querySelector("#generation-status-title").textContent,
    retryVisible: !document.querySelector("#retry-text-generation").hidden,
    retryDisabled: document.querySelector("#retry-text-generation").disabled,
    generateLabel: document.querySelector("#generate-basics").textContent.trim(),
    imageCount: document.querySelector("#asset-count").textContent
  }))()`);
  if (textFailureRecovery.status !== "文案生成失败" || !textFailureRecovery.retryVisible ||
    textFailureRecovery.retryDisabled || !textFailureRecovery.generateLabel.includes("重试生成") ||
    !textFailureRecovery.imageCount.includes("2 张")) {
    throw new Error(`文案失败重试状态错误：${JSON.stringify(textFailureRecovery)}`);
  }
  await evaluate("window.__planShouldFail = false; document.querySelector('#retry-text-generation').click()");
  await waitFor(async () => evaluate("window.__planCalls >= 2 && document.querySelector('#title-input').value === '城市散步指南' && document.querySelector('#generation-status-title').textContent.includes('部分图片')"), {
    timeoutMs: 5_000,
    message: "手动重试文案或部分生图流程没有执行。"
  });
  const musicMatch = await evaluate(`(() => ({
    reasonVisible: !document.querySelector("#music-reason").hidden,
    reason: document.querySelector("#music-reason").textContent,
    imageBrief: document.querySelector("#image-brief-input").value,
    button: document.querySelector("#generate-basics").textContent.trim(),
    statusTitle: document.querySelector("#generation-status-title").textContent,
    upperImageRetry: Boolean(document.querySelector("#retry-image-generation")),
    payloads: window.__generationPayloads
  }))()`);
  if (!musicMatch.reasonVisible || !musicMatch.reason.includes("夜间散步场景") ||
    !musicMatch.imageBrief.includes("纪实摄影") || !musicMatch.button.includes("重试失败图片") ||
    !musicMatch.statusTitle.includes("部分图片") || musicMatch.upperImageRetry ||
    musicMatch.payloads.length !== 2 || !musicMatch.payloads.every((payload) => payload.continuityBrief.includes("城市街景纪实摄影")) ||
    musicMatch.payloads[0].prompt === musicMatch.payloads[1].prompt) {
    throw new Error(`作品图文合并生成或简报回填失败：${JSON.stringify(musicMatch)}`);
  }
  await waitFor(async () => evaluate("document.querySelector('#asset-count').textContent.includes('1 张') && document.querySelector('#generate-basics').textContent.includes('1/2')"), {
    timeoutMs: 5_000,
    message: "部分生图失败后没有进入可继续状态。"
  });
  const partialGeneration = await evaluate(`(() => ({
    button: document.querySelector("#generate-basics").textContent.trim(),
    fillDisabled: document.querySelector("#fill-creator").disabled,
    assetCount: document.querySelector("#asset-count").textContent
  }))()`);
  if (!partialGeneration.fillDisabled || !partialGeneration.button.includes("重试失败图片")) {
    throw new Error(`部分生图状态检查失败：${JSON.stringify(partialGeneration)}`);
  }
  await waitFor(async () => evaluate("window.__savedAssets?.images.length === 1 && window.__savedAssets.images[0].role === 'generated' && window.__savedAssets.images[0].promptIndex === 0 && JSON.parse(localStorage.getItem('__savedDraft') || '{}').generationPending === true"), {
    timeoutMs: 5_000,
    message: "部分生图结果没有按提示词索引持久化。"
  });
  await client.send("Page.reload", { ignoreCache: true });
  await waitFor(async () => evaluate("document.readyState === 'complete' && document.querySelector('#asset-count')?.textContent.includes('1 张') && document.querySelector('#generate-basics')?.textContent.includes('重试失败图片（1/2）')"), {
    timeoutMs: 10_000,
    message: "重启后没有恢复失败图片的准确索引和重试入口。"
  });
  await evaluate("window.__generationShouldFail = false; document.querySelector('#generate-basics').click()");
  await waitFor(async () => evaluate("document.querySelector('#generation-status-title').textContent === '作品图文已生成' && document.querySelector('#asset-count').textContent.includes('2 张') && !document.querySelector('#fill-creator').disabled && window.__savedAssets?.images.length === 2"), {
    timeoutMs: 8_000,
    message: "重试失败图片后没有形成完整可发布状态。"
  });
  const resumedGeneration = await evaluate(`(async () => {
    const dimensions = await Promise.all((window.__savedAssets?.images || []).map(async (image) => {
      const url = URL.createObjectURL(new Blob([image.bytes], { type: image.type }));
      try {
        const element = new Image();
        element.src = url;
        await element.decode();
        return { width: element.naturalWidth, height: element.naturalHeight };
      } finally {
        URL.revokeObjectURL(url);
      }
    }));
    return {
      payloads: window.__generationPayloads,
      assetRoles: window.__savedAssets?.images.map((image) => ({ role: image.role, promptIndex: image.promptIndex })),
      dimensions,
      status: document.querySelector("#generation-status-title").textContent,
      planCalls: window.__planCalls
    };
  })()`);
  if (resumedGeneration.payloads.length !== 1 || !resumedGeneration.payloads[0].prompt.includes("插图二") ||
    resumedGeneration.planCalls !== 0 || resumedGeneration.assetRoles?.length !== 2 ||
    resumedGeneration.assetRoles.some(({ role, promptIndex }) => role !== "generated" || !Number.isInteger(promptIndex)) ||
    resumedGeneration.dimensions.at(-1)?.width !== 1080 || resumedGeneration.dimensions.at(-1)?.height !== 1920) {
    throw new Error(`失败图片续跑索引检查失败：${JSON.stringify(resumedGeneration)}`);
  }
  await evaluate(`(() => {
    document.querySelector('.ai-action[data-field="title"]').click();
    const input = document.querySelector("#rewrite-direction");
    input.value = "强化讨论感";
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    document.querySelector("#rewrite-confirm").click();
  })()`);
  await waitFor(async () => evaluate("window.__rewritePayload && document.querySelector('#title-input').value.includes('真实生活')"), {
    timeoutMs: 5_000,
    message: "AI 改写没有基于完整作品上下文完成。"
  });
  const rewriteContext = await evaluate(`(() => ({
    payload: window.__rewritePayload,
    title: document.querySelector("#title-input").value
  }))()`);
  if (!rewriteContext.payload.idea.includes("测试部分生图失败后继续生成") ||
    !rewriteContext.payload.imageBrief.includes("纪实摄影") ||
    rewriteContext.payload.draft.description.length < 20 ||
    rewriteContext.payload.imagePrompts.length !== 2 ||
    rewriteContext.payload.imageContext.count !== 2 ||
    rewriteContext.payload.publishSettings.visibility !== "public") {
    throw new Error(`AI 改写完整上下文检查失败：${JSON.stringify(rewriteContext)}`);
  }
  await evaluate(`(() => {
    const input = document.querySelector("#title-input");
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set;
    setter.call(input, "城市散步指南");
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  })()`);
  const hintLayout = await evaluate(`(() => {
    const hint = document.querySelector("#publish-hint");
    return {
      text: hint.textContent,
      singleLine: getComputedStyle(hint).whiteSpace === "nowrap",
      fits: hint.scrollWidth <= hint.clientWidth + 1
    };
  })()`);
  if (!hintLayout.singleLine || !hintLayout.fits || !hintLayout.text.includes("文案与素材已准备")) {
    throw new Error(`发布状态提示没有单行完整展示：${JSON.stringify(hintLayout)}`);
  }
  await evaluate("document.querySelector('#choose-music').click()");
  await waitFor(async () => evaluate("document.querySelector('#music-help').textContent.includes('已应用')"), {
    timeoutMs: 5_000,
    message: "配乐应用按钮没有完成闭环。"
  });
  const musicState = await evaluate(`(() => ({
    candidates: window.__musicCandidates,
    applied: document.querySelector("#music-help").textContent
  }))()`);
  if (!Array.isArray(musicState.candidates) || !musicState.candidates[0]?.reason.includes("夜间散步场景") || !musicState.applied.includes("已应用")) {
    throw new Error(`内容匹配配乐候选未传给官方填表流程：${JSON.stringify(musicState)}`);
  }
  await evaluate("document.querySelector('#fill-creator').click()");
  await waitFor(async () => evaluate("document.querySelector('#official-state').textContent.includes('已填入') && document.querySelector('#fill-creator').textContent.includes('重新填入')"), {
    timeoutMs: 5_000,
    message: "官方填表完成后没有形成闭环状态。"
  });
  await evaluate("document.querySelector('[data-nav=\"settings\"]').click()");
  await evaluate("document.querySelector('#save-ai-settings').click()");
  await waitFor(async () => evaluate("document.querySelector('#notice-title').textContent === '操作未完成' && !document.querySelector('#save-ai-settings').disabled"), {
    timeoutMs: 5_000,
    message: "保存失败后按钮没有恢复可点击状态。"
  });
  const failureRecovery = await evaluate(`(() => ({
    notice: document.querySelector("#notice-title").textContent,
    saveDisabled: document.querySelector("#save-ai-settings").disabled,
    testButtonDisabled: document.querySelector('[data-test-ai="text"]').disabled
  }))()`);

  await evaluate(`(() => {
    window.__saveShouldFail = false;
    const setValue = (selector, value) => {
      const element = document.querySelector(selector);
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value").set;
      setter.call(element, value);
      element.dispatchEvent(new InputEvent("input", { bubbles: true }));
    };
    setValue("#text-endpoint", "https://example.com/v1/chat/completions");
    setValue("#text-model", "test-chat");
    setValue("#text-key", "current-test-key");
    document.querySelector('[data-test-ai="text"]').click();
  })()`);
  await waitFor(async () => evaluate("!document.querySelector('#text-test-result').hidden && document.querySelector('#text-test-duration').textContent.includes('321 ms')"), {
    timeoutMs: 5_000,
    message: "文本测试结果未显示。"
  });
  const directTest = await evaluate("window.__testedConfig");
  if (directTest?.kind !== "text" || directTest?.config?.endpoint !== "https://example.com/v1/chat/completions" ||
    directTest?.config?.model !== "test-chat" || directTest?.config?.key !== "current-test-key") {
    throw new Error(`模型直接测试没有使用当前表单配置：${JSON.stringify(directTest)}`);
  }
  await evaluate(`(() => {
    const setValue = (selector, value) => {
      const element = document.querySelector(selector);
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value").set;
      setter.call(element, value);
      element.dispatchEvent(new InputEvent("input", { bubbles: true }));
    };
    setValue("#image-endpoint", "https://example.com/v1/images/generations");
    setValue("#image-model", "test-image");
    setValue("#image-key", "image-test-key");
    document.querySelector('[data-test-ai="image"]').click();
  })()`);
  await waitFor(async () => evaluate("!document.querySelector('#image-test-result').hidden && !document.querySelector('#image-test-image').hidden"), {
    timeoutMs: 5_000,
    message: "生图测试结果未显示。"
  });
  const testPreviews = await evaluate(`(() => ({
    textRequest: document.querySelector("#text-test-request").textContent,
    textResponse: document.querySelector("#text-test-response").textContent,
    imageDuration: document.querySelector("#image-test-duration").textContent,
    imageMeta: document.querySelector("#image-test-meta").textContent,
    imageSource: document.querySelector("#image-test-image").src
  }))()`);
  if (!testPreviews.textRequest.includes("test-chat") || !testPreviews.textResponse.includes("连接成功") ||
    !testPreviews.imageDuration.includes("654 ms") || !testPreviews.imageMeta.includes("image/png") || !testPreviews.imageSource.startsWith("blob:")) {
    throw new Error(`测试预览检查失败：${JSON.stringify(testPreviews)}`);
  }
  await evaluate("document.querySelector('#fetch-trends').click()");
  await waitFor(async () => evaluate("document.querySelectorAll('.trend-card').length === 11 && document.querySelectorAll('.trend-verify-button').length === 0"), {
    timeoutMs: 5_000,
    message: "一键自动发布前刷新热点失败。"
  });
  await evaluate("document.querySelectorAll('.trend-card-main')[1].click()");
  await waitFor(async () => evaluate("document.querySelector('#idea-input').value.includes('创作简报：新热点3-1') && document.querySelectorAll('.trend-card.selected').length === 1"), {
    timeoutMs: 5_000,
    message: "一键自动发布前热点联网回填失败。"
  });
  const autoSelectedCard = await evaluate(`(() => ({
    idea: document.querySelector("#idea-input").value,
    selected: document.querySelectorAll(".trend-card.selected").length,
    researchCalls: window.__researchCalls,
    state: document.querySelector(".trend-card.selected .trend-state").textContent
  }))()`);
  if (!autoSelectedCard.idea.includes("创作简报：新热点3-1") ||
    autoSelectedCard.selected !== 1 || autoSelectedCard.researchCalls < 2 || autoSelectedCard.state !== "已回填") {
    throw new Error(`一键自动发布前选择热点失败：${JSON.stringify(autoSelectedCard)}`);
  }
  await evaluate("document.querySelector('#auto-publish').click()");
  await waitFor(async () => evaluate("document.querySelector('#confirm-dialog').open"), {
    timeoutMs: 3_000,
    message: "一键自动发布没有打开确认窗口。"
  });
  await evaluate("document.querySelector('#confirm-accept').click()");
  await waitFor(async () => evaluate("window.__published && window.__researchCalls >= 2 && window.__reviewCalls >= 2 && document.querySelector('#draft-state').textContent === '已发布'"), {
    timeoutMs: 10_000,
    message: "一键自动发布没有完成全流程。"
  });
  const autoPublish = await evaluate(`(() => ({
    state: document.querySelector("#draft-state").textContent,
    published: window.__published,
    reviewCalls: window.__reviewCalls,
    researchCalls: window.__researchCalls,
    fetchTrendCalls: window.__fetchTrendCalls,
    title: document.querySelector("#title-input").value,
    trendCount: document.querySelectorAll(".trend-card").length,
    imageCount: document.querySelector("#asset-count").textContent,
    reviewImageBrief: window.__reviewPayload?.imageBrief || "",
    planIdea: window.__planPayload?.idea || ""
  }))()`);
  if (!autoPublish.published || autoPublish.researchCalls < 2 || autoPublish.reviewCalls < 2 || autoPublish.title !== "城市散步实用指南" ||
    autoPublish.state !== "已发布" || autoPublish.trendCount !== 11 || !autoPublish.imageCount.includes("2 张") ||
    autoPublish.fetchTrendCalls !== 3 || !autoPublish.reviewImageBrief.includes("纪实摄影") ||
    !autoPublish.planIdea.includes("新热点3-1")) {
    throw new Error(`一键自动发布闭环失败：${JSON.stringify(autoPublish)}`);
  }
  await evaluate("document.querySelectorAll('.trend-card-main')[1].click()");
  await waitFor(async () => evaluate("document.querySelector('#idea-input').value.includes('创作简报：新热点3-1') && document.querySelector('#trend-status').textContent.includes('已回填')"), {
    timeoutMs: 3_000,
    message: "自动发布后热点缓存回填失败。"
  });
  const cachedTrend = await evaluate(`(() => ({
    researchCalls: window.__researchCalls,
    idea: document.querySelector("#idea-input").value,
    imageBrief: document.querySelector("#image-brief-input").value,
    status: document.querySelector("#trend-status").textContent,
    selected: document.querySelector(".trend-card.selected")?.dataset.trendKey === document.querySelectorAll(".trend-card")[1]?.dataset.trendKey
  }))()`);
  if (cachedTrend.researchCalls !== autoPublish.researchCalls || !cachedTrend.idea.includes("创作简报") ||
    !cachedTrend.imageBrief.includes("新闻摄影") || !cachedTrend.status.includes("已回填") || !cachedTrend.selected) {
    throw new Error(`热点事实缓存没有复用：${JSON.stringify(cachedTrend)}`);
  }
  await evaluate("document.querySelector('[data-nav=\"compose\"]').click(); document.querySelector('#clear-form').click()");
  const clearDialogOpen = await evaluate("document.querySelector('#confirm-dialog').open");
  await evaluate("document.querySelector('#confirm-accept').click()");
  await waitFor(async () => evaluate("window.__draftCleared && !document.querySelector('#title-input').value && document.querySelector('#assets-state').textContent.includes('0 张')"), {
    timeoutMs: 5_000,
    message: "清空表单没有删除草稿和作品图片。"
  });
  const cleared = await evaluate(`(() => ({
    dialogOpened: ${JSON.stringify(clearDialogOpen)},
    title: document.querySelector("#title-input").value,
    assetCount: document.querySelector("#assets-state").textContent,
    draftCleared: window.__draftCleared,
    fillDisabled: document.querySelector("#fill-creator").disabled,
    draftState: document.querySelector("#draft-state").textContent,
    officialState: document.querySelector("#official-state").textContent,
    trendCards: document.querySelectorAll(".trend-card").length,
    trendStatus: document.querySelector("#trend-status").textContent
  }))()`);
  if (!cleared.dialogOpened || cleared.title || !cleared.assetCount.includes("0 张") || !cleared.draftCleared ||
    !cleared.fillDisabled || cleared.draftState !== "待开始" || cleared.officialState.includes("发布成功") ||
    cleared.trendCards !== 11 || !cleared.trendStatus.includes("查询时间")) {
    throw new Error(`清空表单检查失败：${JSON.stringify(cleared)}`);
  }
  if (runtimeErrors.length) throw new Error(`页面出现运行时错误：${runtimeErrors.join(" | ")}`);
  if (process.env.UI_SMOKE_SCREENSHOT) {
    const screenshot = await client.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    await writeFile(process.env.UI_SMOKE_SCREENSHOT, Buffer.from(screenshot.data, "base64"));
  }

  console.log(JSON.stringify({
    ok: true,
    sections: initial.sections,
    icons: initial.iconCount,
    titleCount: edited.titleCount,
    descriptionCount: edited.descriptionCount,
    assetCount: assetState.count,
    trends: {
      generated: 10,
      favoriteRetained: true,
      favoriteCount: 1
    },
    generationRecovery: {
      partial: partialGeneration.assetCount,
      completed: "2 张",
      textRetry: textFailureRecovery.retryVisible,
      indexedResume: resumedGeneration.payloads.length === 1
    },
    failureRecovery,
    clearForm: cleared.draftCleared,
    imagePreview: preview.opened,
    musicMatch: musicState.candidates.length,
    autoPublish: "已发布",
    testPreviews: {
      textDuration: "321 ms",
      imageDuration: "654 ms",
      imagePreview: true
    }
  }));
} finally {
  client?.close();
  if (edge && !edge.killed) edge.kill();
  if (server && !server.killed) server.kill();
  await new Promise((resolve) => setTimeout(resolve, 300));
  await rm(workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => {});
}
