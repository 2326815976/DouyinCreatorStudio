const { app, BrowserWindow, WebContentsView, dialog, ipcMain, Menu, protocol, safeStorage, shell } = require("electron");
const { join, resolve, sep } = require("node:path");
const { access, appendFile, cp, mkdir, readFile, rm, writeFile } = require("node:fs/promises");
const { randomUUID } = require("node:crypto");
const { createStorage } = require("./studio-storage.cjs");
const { createAi, testConnectionWithConfig, readImage, validateEndpoint } = require("./studio-ai.cjs");
const { chooseImageFiles } = require("./image-picker.cjs");

const rootDir = join(__dirname, "..");
const appIcon = join(rootDir, "build", "icon.png");
const publicDir = join(rootDir, "public");
const lucideDir = join(rootDir, "node_modules", "lucide", "dist", "umd");
const workbenchUrl = "studio://app/";
const legacyUserData = app.getPath("userData");
const stableUserData = join(app.getPath("appData"), "DouyinCreatorStudio");
if (legacyUserData.toLowerCase() !== stableUserData.toLowerCase()) app.setPath("userData", stableUserData);
const creatorOrigin = "https://creator.douyin.com";
const creatorUrl = `${creatorOrigin}/creator-micro/content/post/image?enter_from=publish_page&media_type=image&type=new`;
const sidebarWidth = 208;
const traceRequests = process.argv.includes("--trace-creator-requests");
let mainWindow;
let creatorView;
let verificationPending = false;
let studioStorage;
let studioAi;
const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) app.quit();

protocol.registerSchemesAsPrivileged([{
  scheme: "studio",
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
}]);

function browserStatus() {
  return { browserExpanded: creatorView?.getVisible() ?? false, verificationPending };
}

function sendStatus(error) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("creator-status", { ...browserStatus(), error });
}

function setVerificationPending(pending) {
  if (verificationPending === pending) return;
  verificationPending = pending;
  sendStatus();
}

const mimeTypes = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".png", "image/png"],
  [".ico", "image/x-icon"],
  [".svg", "image/svg+xml"],
  [".woff2", "font/woff2"]
]);

function resolveWorkbenchFile(requestUrl) {
  const url = new URL(requestUrl);
  if (url.protocol !== "studio:" || url.host !== "app") return null;
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); } catch { return null; }
  if (pathname === "/vendor/lucide/lucide.min.js") return join(lucideDir, "lucide.min.js");
  if (pathname.startsWith("/vendor/")) return null;
  const relativePath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/u, "");
  const filePath = resolve(publicDir, relativePath);
  return filePath.startsWith(`${resolve(publicDir)}${sep}`) ? filePath : null;
}

async function handleWorkbenchRequest(request) {
  const filePath = resolveWorkbenchFile(request.url);
  if (!filePath) return new Response("Not found", { status: 404 });
  try {
    const body = await readFile(filePath);
    const extension = filePath.slice(filePath.lastIndexOf(".")).toLowerCase();
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": mimeTypes.get(extension) || "application/octet-stream",
        "Content-Security-Policy": "default-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-cache"
      }
    });
  } catch (error) {
    return new Response(error.code === "ENOENT" ? "Not found" : "Internal error", { status: error.code === "ENOENT" ? 404 : 500 });
  }
}

function layoutBrowserView() {
  const view = creatorView;
  if (!view || !mainWindow || mainWindow.isDestroyed()) return;
  const [width, height] = mainWindow.getContentSize();
  const left = Math.min(width - 1, Math.ceil(sidebarWidth * mainWindow.webContents.getZoomFactor()));
  view.setBounds({ x: left, y: 0, width: width - left, height });
}

function hideBrowserView() {
  const view = creatorView;
  if (!view?.getVisible()) return;
  view.setVisible(false);
  mainWindow.webContents.focus();
  sendStatus();
}

function showBrowserView(view) {
  layoutBrowserView();
  view.setVisible(true);
  view.webContents.focus();
  sendStatus();
}

function createBrowserView(partition) {
  const view = new WebContentsView({
    webPreferences: {
      partition, preload: join(__dirname, "creator-preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true
    }
  });
  view.webContents.on("did-navigate", () => setVerificationPending(false));
  view.webContents.on("render-process-gone", () => setVerificationPending(false));
  view.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown" || input.key !== "Escape" || creatorView !== view || !view.getVisible()) return;
    event.preventDefault();
    hideBrowserView();
  });
  mainWindow.contentView.addChildView(view);
  return view;
}

function isDouyinPage(url) {
  return url.protocol === "https:" && !url.username && !url.password && !url.port &&
    (url.hostname === "douyin.com" || url.hostname.endsWith(".douyin.com"));
}

function setBrowserExpanded(expanded) {
  if (!expanded) {
    hideBrowserView();
    return browserStatus();
  }
  if (creatorView) {
    showBrowserView(creatorView);
    return browserStatus();
  }
  const view = createBrowserView("persist:douyin-creator");
  creatorView = view;
  traceCreatorRequests(view.webContents);
  const restrictNavigation = (event) => {
    if (event.isMainFrame !== false && !isDouyinPage(new URL(event.url))) event.preventDefault();
  };
  view.webContents.on("will-navigate", restrictNavigation);
  view.webContents.on("will-redirect", restrictNavigation);
  view.webContents.setWindowOpenHandler(({ url }) => {
    if (isDouyinPage(new URL(url))) void view.webContents.loadURL(url).catch(() => {});
    return { action: "deny" };
  });
  showBrowserView(view);
  void view.webContents.loadURL(creatorUrl).catch(() => {
    if (creatorView !== view || view.webContents.isDestroyed()) return;
    hideBrowserView();
    creatorView = undefined;
    setVerificationPending(false);
    mainWindow.contentView.removeChildView(view);
    view.webContents.close({ waitForBeforeUnload: false });
    sendStatus("无法打开创作者中心，请检查网络后重新展开。");
  });
  return browserStatus();
}

function traceCreatorRequests(webContents) {
  if (!traceRequests) return;
  const logPath = join(rootDir, "tmp", `creator-requests-${process.pid}.log`);
  const webContentsId = webContents.id;
  const webRequest = webContents.session.webRequest;
  webRequest.onCompleted({ urls: ["https://creator.douyin.com/*"] }, (request) => {
    if (request.webContentsId !== webContentsId || request.resourceType !== "xhr") return;
    const path = new URL(request.url).pathname.split("/").map((segment) => {
      return /^(?:[a-z_-]{1,32}|v[0-9]{1,2})$/u.test(segment) ? segment : segment ? ":segment" : "";
    }).join("/");
    const entry = `${new Date().toISOString()} ${request.method} ${path} ${request.statusCode}\n`;
    void appendFile(logPath, entry, "utf8").catch((error) => console.error(`无法保存创作者中心请求诊断 (${error.code})`));
  });
  webContents.once("destroyed", () => webRequest.onCompleted(null));
}

function handleWorkbench(channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame || event.senderFrame?.url !== workbenchUrl) {
      throw new Error("该操作仅允许从本地工作台发起。");
    }
    return handler(...args);
  });
}

function requireDesktopPayload(payload) {
  if (!payload || typeof payload !== "object") throw new Error("请求参数无效。");
  return payload;
}

async function withCreatorDebugger(callback) {
  if (!creatorView || creatorView.webContents.isDestroyed()) throw new Error("请先打开创作者中心。");
  const debuggerApi = creatorView.webContents.debugger;
  let attached = false;
  try {
    if (!debuggerApi.isAttached()) {
      debuggerApi.attach("1.3");
      attached = true;
    }
    return await callback(debuggerApi);
  } finally {
    if (attached && debuggerApi.isAttached()) debuggerApi.detach();
  }
}

async function executeCreatorScript(expression, timeout = 20_000) {
  let timer;
  const request = withCreatorDebugger(async (debuggerApi) => {
    const result = await debuggerApi.sendCommand("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || "官方页面脚本执行失败。");
    }
    return result.result?.value;
  });
  return Promise.race([
    request,
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("官方页面填表操作超时。")), timeout);
    })
  ]).finally(() => clearTimeout(timer));
}

async function chooseImages() {
  return chooseImageFiles({ dialog, parent: mainWindow });
}

async function saveImageFile(payload) {
  const { bytes, type, extension } = readImage(payload?.bytes);
  const rawName = String(payload?.name || `作品图片.${extension}`).trim();
  const baseName = rawName
    .replace(/[<>:"/\\|?*\u0000-\u001f]/gu, "-")
    .replace(/\s+/gu, " ")
    .slice(0, 120) || `作品图片.${extension}`;
  const defaultName = baseName.toLowerCase().endsWith(`.${extension}`) ? baseName : `${baseName.replace(/\.[a-z0-9]{2,5}$/iu, "")}.${extension}`;
  const filters = {
    "image/png": [{ name: "PNG 图片", extensions: ["png"] }],
    "image/jpeg": [{ name: "JPEG 图片", extensions: ["jpg", "jpeg"] }],
    "image/webp": [{ name: "WebP 图片", extensions: ["webp"] }],
    "image/gif": [{ name: "GIF 图片", extensions: ["gif"] }]
  }[type] || [];
  const result = await dialog.showSaveDialog(mainWindow, {
    title: "保存作品图片",
    defaultPath: join(app.getPath("pictures"), defaultName),
    buttonLabel: "保存图片",
    filters
  });
  if (result.canceled || !result.filePath) return { saved: false, canceled: true };
  const acceptedExtensions = {
    png: [".png"],
    jpg: [".jpg", ".jpeg"],
    webp: [".webp"],
    gif: [".gif"]
  }[extension] || [`.${extension}`];
  const lowerPath = result.filePath.toLowerCase();
  const target = acceptedExtensions.some((suffix) => lowerPath.endsWith(suffix))
    ? result.filePath
    : `${result.filePath}.${extension}`;
  await writeFile(target, bytes);
  return { saved: true, canceled: false, path: target };
}

function normalizeDraftAssetsPayload(payload) {
  if (!payload || typeof payload !== "object") throw new Error("草稿素材参数无效。");
  const images = Array.isArray(payload.images) ? payload.images : [];
  if (images.length > 9) throw new Error("草稿图片最多保存 9 张。");
  const allowedTypes = new Set(["image/png", "image/jpeg", "image/webp"]);
  return {
    ...payload,
    images: images.map((image, index) => {
      const { bytes, type } = readImage(image?.bytes);
      if (!allowedTypes.has(type)) throw new Error(`第 ${index + 1} 张图片格式不支持。`);
      return {
        name: String(image?.name || `image-${index + 1}`).trim().slice(0, 180),
        type,
        bytes: new Uint8Array(bytes),
        role: image?.role === "generated" ? "generated" : "reference",
        promptIndex: Math.max(0, Math.min(8, Number.parseInt(image?.promptIndex, 10) || 0)),
        lastModified: Number(image?.lastModified) || Date.now()
      };
    })
  };
}

async function writeCreatorAssets(images, coverImageIndex = 0) {
  if (!Array.isArray(images) || !images.length || images.length > 9) throw new Error("请先准备 1 到 9 张图片。");
  const orderedImages = Number.isInteger(coverImageIndex) && coverImageIndex >= 0 && coverImageIndex < images.length
    ? [images[coverImageIndex], ...images.filter((_image, index) => index !== coverImageIndex)]
    : images;
  const directory = join(app.getPath("temp"), `douyin-publish-${randomUUID()}`);
  await mkdir(directory, { recursive: true });
  try {
    const files = [];
    for (const [index, image] of orderedImages.entries()) {
      if (!image || typeof image.name !== "string" || !image.bytes) throw new Error("图片数据无效。");
      const { extension } = readImage(image.bytes);
      const filePath = join(directory, `${String(index + 1).padStart(2, "0")}.${extension}`);
      await writeFile(filePath, Buffer.from(image.bytes));
      files.push(filePath);
    }
    return { directory, files };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

async function uploadCreatorImages(files) {
  if (!creatorView || creatorView.webContents.isDestroyed()) throw new Error("请先打开创作者中心。");
  if (!Array.isArray(files) || !files.length) throw new Error("没有可上传的图片。");
  const debuggerApi = creatorView.webContents.debugger;
  let attached = false;
  const evaluate = async (expression) => {
    const result = await debuggerApi.sendCommand("Runtime.evaluate", {
      expression,
      returnByValue: true,
      userGesture: true
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || "无法读取官方发布页。");
    }
    return result.result?.value;
  };
  const readUploadState = () => evaluate(`(() => {
    const bodyText = document.body?.innerText || "";
    const match = bodyText.match(/已添加\\s*(\\d+)\\s*张图片/u);
    return {
      imageCount: match ? Number(match[1]) : 0,
      hasImageEditor: /编辑图片/u.test(bodyText),
      uploading: /图片上传中|正在上传图片/u.test(bodyText)
    };
  })()`);
  const sleep = (duration) => new Promise((resolve) => setTimeout(resolve, duration));
  try {
    if (!debuggerApi.isAttached()) {
      debuggerApi.attach("1.3");
      attached = true;
    }
    await debuggerApi.sendCommand("Page.enable");
    await debuggerApi.sendCommand("DOM.enable");

    const findUploadPoint = () => evaluate(`(() => {
        const visible = (element) => {
          const style = getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
        };
        const label = [...document.querySelectorAll("div,span")]
          .find((element) => visible(element) && element.childElementCount === 0 && element.textContent.trim() === "点击上传");
        const area = label?.closest("[class*=container-], [class*=phone-screen-]") || label?.parentElement?.parentElement;
        if (!area) return null;
        area.scrollIntoView({ block: "center", behavior: "instant" });
        const rect = area.getBoundingClientRect();
        return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
      })()`);
    const dragData = {
      items: [{ mimeType: "text/plain", data: "" }],
      files,
      dragOperationsMask: 1
    };

    const uploadStarted = Date.now();
    let lastDropAt = 0;
    while (Date.now() - uploadStarted < 120_000) {
      const state = await readUploadState();
      if (state.imageCount > 0 && state.imageCount !== files.length) {
        throw new Error(`官方发布页已有 ${state.imageCount} 张图片，与工作台中的 ${files.length} 张不一致。请先在官方页清空图片后重试。`);
      }
      if (state.imageCount === files.length && !state.uploading && state.hasImageEditor) {
        return {
          ok: true,
          imageCount: state.imageCount,
          alreadyUploaded: lastDropAt === 0
        };
      }
      if (Date.now() - lastDropAt >= 3500) {
        const point = await findUploadPoint();
        if (point) {
          for (const type of ["dragEnter", "dragOver", "drop"]) {
            await debuggerApi.sendCommand("Input.dispatchDragEvent", {
              type,
              x: point.x,
              y: point.y,
              data: dragData
            });
            await sleep(120);
          }
          lastDropAt = Date.now();
        }
      }
      await sleep(300);
    }
    throw new Error("等待官方图文发布页上传图片超时，请检查网络和图片格式后重试。");
  } finally {
    if (attached && debuggerApi.isAttached()) debuggerApi.detach();
  }
}

function hashtagCount(value) {
  const text = String(value || "").trim();
  if (!text) return 0;
  const tags = text.match(/#[^\s#]+/gu);
  const values = tags || text.split(/[\s,，、#]+/u).filter(Boolean);
  return new Set(values.map((tag) => tag.toLowerCase())).size;
}

function hashtagTopics(value) {
  const tags = String(value || "").match(/#[^\s#]+/gu) || [];
  return [...new Set(tags.map((tag) => tag.slice(1).trim()).filter(Boolean))];
}

async function applyCreatorContent(description, topics) {
  if (!description) throw new Error("作品描述为空。");
  if (!creatorView || creatorView.webContents.isDestroyed()) throw new Error("请先打开创作者中心。");
  const sleep = (duration) => new Promise((resolve) => setTimeout(resolve, duration));
  return withCreatorDebugger(async (debuggerApi) => {
    const evaluate = async (expression) => {
      const result = await debuggerApi.sendCommand("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true
      });
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description || "无法操作官方话题编辑器。");
      }
      return result.result?.value;
    };
    const focusEditorEnd = () => evaluate(`(() => {
      const editor = [...document.querySelectorAll('[contenteditable="true"]')]
        .find((element) => element.matches("[data-slate-editor=true], [data-zone-id], .editor-kit-container")) ||
        [...document.querySelectorAll('[contenteditable="true"]')][0];
      if (!editor) return false;
      editor.focus();
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
      return true;
    })()`);

    const selectedEditor = await evaluate(`(() => {
      const editor = [...document.querySelectorAll('[contenteditable="true"]')]
        .find((element) => element.matches("[data-slate-editor=true], [data-zone-id], .editor-kit-container")) ||
        [...document.querySelectorAll('[contenteditable="true"]')][0];
      if (!editor) return false;
      editor.focus();
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      selection.removeAllRanges();
      selection.addRange(range);
      return true;
    })()`);
    if (!selectedEditor) throw new Error("没有找到官方作品描述编辑区域。");
    await debuggerApi.sendCommand("Input.insertText", { text: description });
    await sleep(600);
    const normalize = (value) => String(value || "").replace(/\u200B/gu, "").replace(/\s+/gu, " ").trim();
    const descriptionText = await evaluate(`(() => {
      const editor = [...document.querySelectorAll('[contenteditable="true"]')]
        .find((element) => element.matches("[data-slate-editor=true], [data-zone-id], .editor-kit-container")) ||
        [...document.querySelectorAll('[contenteditable="true"]')][0];
      return editor?.innerText || "";
    })()`);
    if (normalize(descriptionText) !== normalize(description)) {
      throw new Error("官方作品描述回填后校验失败。");
    }

    const selected = [];
    for (const [index, topic] of topics.entries()) {
      if (!await focusEditorEnd()) throw new Error("没有找到官方话题编辑区域。");
      await debuggerApi.sendCommand("Input.insertText", {
        text: `${index === 0 ? "\n\n" : " "}#${topic}`
      });

      let suggestion = null;
      const started = Date.now();
      while (Date.now() - started < 7000) {
        suggestion = await evaluate(`(() => {
          const topic = ${JSON.stringify(topic)};
          const items = [...document.querySelectorAll(".tag-dVUDkJ")];
          const exact = items.find((element) =>
            element.querySelector("[class*=tag-hash-view-name]")?.textContent.trim() === topic
          );
          return {
            found: Boolean(exact),
            available: items.slice(0, 10)
              .map((element) => element.querySelector("[class*=tag-hash-view-name]")?.textContent.trim())
              .filter(Boolean)
          };
        })()`);
        if (suggestion?.found) break;
        await sleep(250);
      }
      if (!suggestion?.found) {
        const available = suggestion?.available?.length ? `，可选项：${suggestion.available.join("、")}` : "";
        throw new Error(`官方话题库没有找到「#${topic}」${available}`);
      }
      const clicked = await evaluate(`(() => {
        const topic = ${JSON.stringify(topic)};
        const item = [...document.querySelectorAll(".tag-dVUDkJ")].find((element) =>
          element.querySelector("[class*=tag-hash-view-name]")?.textContent.trim() === topic
        );
        if (!item) return false;
        item.click();
        return true;
      })()`);
      if (!clicked) throw new Error(`无法选中官方话题「#${topic}」。`);

      const verifyStarted = Date.now();
      let verified = false;
      while (Date.now() - verifyStarted < 3000) {
        verified = await evaluate(`(() => {
          const topic = ${JSON.stringify(topic)};
          const editor = [...document.querySelectorAll('[contenteditable="true"]')]
            .find((element) => element.matches("[data-slate-editor=true], [data-zone-id], .editor-kit-container")) ||
            [...document.querySelectorAll('[contenteditable="true"]')][0];
          return Boolean(editor && [...editor.querySelectorAll("[data-mention]")]
            .some((element) => element.innerText.trim() === "#" + topic));
        })()`);
        if (verified) break;
        await sleep(150);
      }
      if (!verified) throw new Error(`话题「#${topic}」没有变成官方已选状态。`);
      selected.push(`#${topic}`);
    }

    const mentions = await evaluate(`(() => {
      const editor = [...document.querySelectorAll('[contenteditable="true"]')]
        .find((element) => element.matches("[data-slate-editor=true], [data-zone-id], .editor-kit-container")) ||
        [...document.querySelectorAll('[contenteditable="true"]')][0];
      return editor ? [...editor.querySelectorAll("[data-mention]")].map((element) => element.innerText.trim()) : [];
    })()`);
    if (mentions.length !== topics.length) {
      throw new Error(`官方话题数量校验失败，应为 ${topics.length} 个，实际为 ${mentions.length} 个。`);
    }
    return { ok: true, topics: selected, description };
  });
}

function validateCreatorPayload(payload) {
  const title = String(payload.title || "").trim();
  const description = String(payload.description || "").trim();
  const hashtags = String(payload.hashtags || "").trim();
  const combined = [description, hashtags].filter(Boolean).join("\n").length;
  const visibility = payload.visibility === "public" ? "public" : payload.visibility === "friends" ? "friends" : payload.visibility === "private" ? "private" : "";
  if (!title || title.length > 20) throw new Error("作品标题需为 1 到 20 个字符。");
  if (!description) throw new Error("请填写作品描述。");
  if (combined > 1000) throw new Error("作品描述与话题合计不能超过 1000 字。");
  if (hashtagCount(hashtags) > 5) throw new Error("话题最多添加 5 个。");
  if (!visibility) throw new Error("请选择有效的可见范围。");
  if (!["ai", "none"].includes(payload.declaration)) throw new Error("请选择有效的自主声明。");
  if (typeof payload.allowSave !== "boolean") throw new Error("请选择是否允许保存作品。");
  if (payload.publishMode === "scheduled") {
    const timestamp = Date.parse(payload.scheduleTime);
    if (!Number.isFinite(timestamp) || timestamp <= Date.now() + 5 * 60 * 1000) {
      throw new Error("定时发布时间需设置为至少 5 分钟后的有效时间。");
    }
  }
}

async function applySingleCreatorMusic(rawTrack) {
  const track = String(rawTrack || "").trim();
  const traceMusic = process.argv.includes("--trace-music") || process.env.STUDIO_TRACE_MUSIC === "1";
  const trace = (message) => {
    if (traceMusic) console.log(`[music] ${message}`);
  };
  if (!track) throw new Error("请先填写或生成配乐建议。");
  if (!creatorView || creatorView.webContents.isDestroyed()) throw new Error("请先打开创作者中心。");
  const webContents = creatorView.webContents;
  if (!creatorView.webContents.getURL().startsWith(creatorUrl)) {
    await webContents.loadURL(creatorUrl);
    await new Promise((resolve) => setTimeout(resolve, 900));
  }
  const sleep = (duration) => new Promise((resolve) => setTimeout(resolve, duration));
  const evaluate = (expression) => {
    let timer;
    return Promise.race([
      webContents.executeJavaScript(expression),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("官方页面脚本响应超时。")), 6000);
      })
    ]).finally(() => clearTimeout(timer));
  };
  const evaluateWithGesture = (expression) => {
    let timer;
    const request = withCreatorDebugger(async (debuggerApi) => {
      const result = await debuggerApi.sendCommand("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true
      });
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description || "官方页面脚本执行失败。");
      }
      return result.result?.value;
    });
    return Promise.race([
      request,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("官方页面操作超时。")), 12_000);
      })
    ]).finally(() => clearTimeout(timer));
  };
  const clickAt = async ({ x, y }) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("官方页面控件坐标无效。");
    const point = { x: Math.round(x), y: Math.round(y) };
    try {
      await withCreatorDebugger(async (debuggerApi) => {
        await debuggerApi.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
        await new Promise((resolve) => setTimeout(resolve, 80));
        await debuggerApi.sendCommand("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 });
        await debuggerApi.sendCommand("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 });
      });
    } catch {
      webContents.focus();
      webContents.sendInputEvent({ type: "mouseMove", x: point.x, y: point.y });
      await sleep(100);
      webContents.sendInputEvent({ type: "mouseDown", x: point.x, y: point.y, button: "left", clickCount: 1 });
      webContents.sendInputEvent({ type: "mouseUp", x: point.x, y: point.y, button: "left", clickCount: 1 });
    }
  };
  const moveAt = async ({ x, y }) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("官方页面控件坐标无效。");
    try {
      await withCreatorDebugger((debuggerApi) => debuggerApi.sendCommand("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: Math.round(x),
        y: Math.round(y)
      }));
    } catch {
      webContents.sendInputEvent({ type: "mouseMove", x: Math.round(x), y: Math.round(y) });
    }
  };
  const waitForSearch = async (timeout = 2500) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      if (await evaluate(`Boolean([...document.querySelectorAll("input")].find((input) => {
        const rect = input.getBoundingClientRect();
        const style = getComputedStyle(input);
        return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && /搜索音乐|搜索歌曲/u.test([input.placeholder, input.getAttribute("aria-label")].join(" "));
      }))`)) return true;
      await sleep(180);
    }
    return false;
  };
  const waitForMusicEntry = async (timeout = 10_000) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      const ready = await evaluate(`(() => {
        const text = document.body?.innerText || "";
        return /选择音乐|修改音乐|点击添加合适作品风格音乐/u.test(text);
      })()`);
      if (ready) return true;
      await sleep(400);
    }
    return false;
  };

  const trackParts = track.match(/^(.+?)\s*(?:[-–—·｜|])\s*(.+)$/u);
  const title = (trackParts?.[1] || track).trim();
  const artist = (trackParts?.[2] || "").trim();
  const searchTitle = title.replace(/\s*[（(][^）)]*[）)]\s*$/u, "").trim() || title;
  trace(`开始应用：${title}${artist ? ` / ${artist}` : ""}，搜索词：${searchTitle}`);
  if (!await waitForMusicEntry()) {
    const pageState = await evaluate(`({ url: location.href, text: (document.body?.innerText || "").slice(0, 1200) })`);
    trace(`未找到音乐入口：${pageState.url}`);
    if (/login|passport/iu.test(pageState.url) || /扫码登录|登录后发布|请先登录/iu.test(pageState.text)) {
      throw new Error("创作者中心尚未登录，请先扫码登录后重试。");
    }
    throw new Error("创作者中心尚未加载出音乐设置，请确认已打开图文发布页后重试。");
  }
  if (!await waitForSearch(300)) {
    trace("打开官方音乐弹窗");
    const triggerState = await evaluate(`(async () => {
      const sleep = (duration) => new Promise((resolve) => setTimeout(resolve, duration));
      const visible = (element) => {
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
      };
      const normalize = (value) => String(value || "").replace(/\\s+/g, "");
      const findSearch = () => [...document.querySelectorAll("input")]
        .find((input) => visible(input) && /搜索音乐|搜索歌曲/u.test([input.placeholder, input.getAttribute("aria-label")].join(" ")));
      const exactTrigger = [...document.querySelectorAll("button,[role=button],span,div")]
        .filter((element) => visible(element) && /^(选择音乐|修改音乐)$/u.test(normalize(element.innerText || element.getAttribute("aria-label"))))
        .sort((left, right) => right.getBoundingClientRect().left - left.getBoundingClientRect().left)[0];
      const placeholderTrigger = [...document.querySelectorAll("button,[role=button],span,div")]
        .filter((element) => visible(element) && /点击添加合适作品风格音乐/u.test(element.innerText || "") && (element.innerText || "").length < 100)
        .sort((left, right) => (left.innerText || "").length - (right.innerText || "").length)[0];
      const trigger = exactTrigger || placeholderTrigger;
      if (!trigger) return [];
      trigger.scrollIntoView({ block: "center" });
      await sleep(250);
      const nodes = [trigger, trigger.parentElement, trigger.parentElement?.parentElement, trigger.parentElement?.parentElement?.parentElement].filter(Boolean);
      const fireClick = (element) => {
        const rect = element.getBoundingClientRect();
        const options = { bubbles: true, cancelable: true, view: window, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2, button: 0 };
        for (const type of ["pointerover", "mouseover", "pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
          element.dispatchEvent(type.startsWith("pointer") ? new PointerEvent(type, options) : new MouseEvent(type, options));
        }
      };
      for (const element of nodes) {
        fireClick(element);
        await sleep(260);
        if (findSearch()) return { opened: true, rects: [] };
      }
      return {
        opened: false,
        rects: [...new Map(nodes.map((element) => {
          const rect = element.getBoundingClientRect();
          return [element, { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }];
        })).values()],
        debug: nodes.map((element) => {
          const rect = element.getBoundingClientRect();
          return {
            tag: element.tagName,
            className: typeof element.className === "string" ? element.className.slice(0, 120) : "",
            text: (element.innerText || "").slice(0, 120),
            rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
          };
        })
      };
    })()`);
    if (!triggerState || (!triggerState.opened && !triggerState.rects?.length)) throw new Error("未找到官方「选择音乐」入口。");
    trace(`音乐入口操作结果：${triggerState.opened ? "已打开" : "尝试指针点击"}`);
    if (!triggerState.opened && traceMusic) trace(`音乐入口信息：${JSON.stringify(triggerState.debug)}`);
    if (!triggerState.opened) {
      for (const rect of triggerState.rects) {
        await clickAt(rect);
        if (await waitForSearch(1200)) break;
      }
    }
  }
  if (!await waitForSearch(500)) throw new Error("官方音乐弹窗没有出现。");
  trace("官方音乐弹窗已打开");

  const searchRect = await evaluate(`(() => {
    const visible = (element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const search = [...document.querySelectorAll("input")]
      .find((input) => visible(input) && /搜索音乐|搜索歌曲/u.test([input.placeholder, input.getAttribute("aria-label")].join(" ")));
    if (!search) return null;
    const rect = search.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  if (!searchRect) throw new Error("未找到官方音乐搜索框。");
  await clickAt(searchRect);
  await evaluate(`(() => {
    const search = [...document.querySelectorAll("input")]
      .find((input) => /搜索音乐|搜索歌曲/u.test([input.placeholder, input.getAttribute("aria-label")].join(" ")));
    if (!search) return false;
    search.focus();
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(search), "value")?.set;
    if (setter) setter.call(search, ${JSON.stringify(searchTitle)}); else search.value = ${JSON.stringify(searchTitle)};
    search.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: ${JSON.stringify(searchTitle)} }));
    search.dispatchEvent(new Event("change", { bubbles: true }));
    search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }));
    search.dispatchEvent(new KeyboardEvent("keypress", { key: "Enter", code: "Enter", bubbles: true }));
    search.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", bubbles: true }));
    return true;
  })()`);
  trace(`已填写搜索词：${searchTitle}`);
  await sleep(600);

  const selectedMusic = await evaluateWithGesture(`(async () => {
    const sleep = (duration) => new Promise((resolve) => setTimeout(resolve, duration));
    const visible = (element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const normalize = (value) => String(value || "").replace(/\\s+/g, "");
    const desired = normalize(${JSON.stringify(title)});
    const base = normalize(${JSON.stringify(searchTitle)});
    const desiredArtist = normalize(${JSON.stringify(artist)}).replace(/(?:乐队|组合)$/u, "");
    const useCard = (card, fallback) => {
      const applyButton = card.querySelector("button[class*=apply-btn]") ||
        [...card.querySelectorAll("button")].find((button) => normalize(button.innerText) === "使用");
      if (!applyButton) return { ok: false, reason: "未找到歌曲对应的「使用」按钮。" };
      card.scrollIntoView({ block: "center" });
      applyButton.click();
      return {
        ok: true,
        fallback,
        selectedTitle: card.querySelector("[class*=song-name]")?.innerText.trim() || ${JSON.stringify(title)},
        selectedArtist: card.querySelector("[class*=song-author]")?.innerText.trim() || ${JSON.stringify(artist)}
      };
    };
    let fallbackCard = null;
    for (let attempt = 0; attempt < 25; attempt++) {
      const cards = [...document.querySelectorAll(".card-container-tmocjc")]
        .filter((element) => visible(element) && element.querySelector("[class*=song-name]"));
      if (cards.length && !fallbackCard) fallbackCard = cards[0];
      const card = cards.find((element) => {
        const cardTitle = normalize(element.querySelector("[class*=song-name]")?.innerText);
        const cardArtist = normalize(element.querySelector("[class*=song-author]")?.innerText);
        const titleMatches = cardTitle === desired || cardTitle === base || cardTitle.startsWith(base);
        const artistMatches = !desiredArtist || cardArtist === desiredArtist ||
          cardArtist.includes(desiredArtist) || desiredArtist.includes(cardArtist);
        return titleMatches && artistMatches;
      });
      if (card) return useCard(card, false);
      if (fallbackCard && attempt >= 10) return useCard(fallbackCard, true);
      await sleep(400);
    }
    if (fallbackCard) return useCard(fallbackCard, true);
    return { ok: false, reason: "没有找到匹配歌曲与歌手的结果。" };
  })()`);
  if (!selectedMusic?.ok) {
    throw new Error(`官方音乐库没有搜索到「${title}${artist ? ` - ${artist}` : ""}」。${selectedMusic?.reason || ""}`);
  }
  trace(`已提交歌曲：${selectedMusic.selectedTitle}${selectedMusic.selectedArtist ? ` / ${selectedMusic.selectedArtist}` : ""}${selectedMusic.fallback ? "（精确匹配不足，采用搜索结果第一项）" : ""}`);
  const started = Date.now();
  while (Date.now() - started < 5000) {
    const appliedState = await evaluate(`(() => {
      const visible = (element) => {
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
      };
      const selectedTitle = ${JSON.stringify(selectedMusic.selectedTitle)};
      const marker = [...document.querySelectorAll("div,span,button")]
        .find((element) => visible(element) && element.childElementCount === 0 &&
          String(element.innerText || "").trim() === "修改音乐");
      if (!marker) return false;
      let row = marker;
      for (let depth = 0; depth < 7 && row; depth++, row = row.parentElement) {
        const text = String(row.innerText || "");
        if (text.includes("选择音乐") && text.includes(selectedTitle)) {
          return true;
        }
      }
      return false;
    })()`);
    if (appliedState) {
      trace("官方配乐已应用");
      return {
        ok: true,
        track: `${selectedMusic.selectedTitle}${selectedMusic.selectedArtist ? ` - ${selectedMusic.selectedArtist}` : ""}`,
        fallback: selectedMusic.fallback === true,
        dialogOpen: false
      };
    }
    await sleep(180);
  }
  throw new Error("点击「使用」后官方配乐状态未更新，请手动确认。");
}

function normalizeMusicCandidate(value) {
  if (typeof value === "string") {
    const text = value.trim().slice(0, 220);
    const match = text.match(/^(.+?)\s*[-–—·｜|]\s*(.+)$/u);
    return {
      title: (match?.[1] || text).trim().slice(0, 100),
      artist: (match?.[2] || "").trim().slice(0, 100),
      reason: ""
    };
  }
  return {
    title: String(value?.title || "").trim().slice(0, 100),
    artist: String(value?.artist || "").trim().slice(0, 100),
    reason: String(value?.reason || "").trim().slice(0, 240)
  };
}

async function applyCreatorMusic(rawTrack, rawCandidates = []) {
  const values = [
    ...(Array.isArray(rawCandidates) ? rawCandidates : []).map(normalizeMusicCandidate),
    normalizeMusicCandidate(rawTrack)
  ].filter(({ title }) => title);
  const unique = new Map();
  for (const candidate of values) {
    const key = `${candidate.title.toLowerCase()}\n${candidate.artist.toLowerCase()}`;
    if (!unique.has(key)) unique.set(key, candidate);
  }
  const candidates = [...unique.values()].slice(0, 4);
  if (!candidates.length) throw new Error("请先填写或生成内容匹配的配乐建议。");
  const errors = [];
  for (const candidate of candidates) {
    try {
      const track = `${candidate.title}${candidate.artist ? ` - ${candidate.artist}` : ""}`;
      const result = await applySingleCreatorMusic(track);
      return {
        ...result,
        requested: track,
        reason: candidate.reason,
        candidateIndex: candidates.indexOf(candidate)
      };
    } catch (error) {
      errors.push(`「${candidate.title}」${error.message}`);
    }
  }
  throw new Error(`内容匹配配乐均未能应用：${errors.join("；")}`);
}

async function fillCreatorForm(payload) {
  validateCreatorPayload(payload);
  const coverImageIndex = Number(payload.coverImageIndex);
  const { files, directory } = await writeCreatorAssets(payload.images, Number.isInteger(coverImageIndex) ? coverImageIndex : 0);
  try {
    if (!creatorView || creatorView.webContents.isDestroyed()) throw new Error("请先打开创作者中心。");
    if (!creatorView.webContents.getURL().startsWith(creatorUrl)) {
      await creatorView.webContents.loadURL(creatorUrl);
      await new Promise((resolve) => setTimeout(resolve, 900));
    }
    let imageUpload;
    try {
      imageUpload = await uploadCreatorImages(files);
    } catch (error) {
      if (verificationPending) throw new Error("创作者中心需要完成安全验证，请在官方页面验证后重试。");
      let pageState = { url: "", text: "" };
      try {
        pageState = await creatorView.webContents.executeJavaScript(`({
          url: location.href,
          text: (document.body?.innerText || "").slice(0, 4000)
        })`);
      } catch {}
      if (/login|passport/iu.test(pageState.url) || /扫码登录|登录后发布|请先登录/iu.test(pageState.text)) {
        throw new Error("创作者中心尚未登录，请先在官方页面扫码登录后重试。");
      }
      throw new Error(`${error.message} 请确认当前停留在“发布图文”页面。`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    const values = {
      title: String(payload.title || "").trim(),
      description: String(payload.description || "").trim(),
      hashtags: String(payload.hashtags || "").trim(),
      music: String(payload.music || "").trim(),
      musicCandidates: Array.isArray(payload.musicCandidates) ? payload.musicCandidates.slice(0, 5) : [],
      visibility: payload.visibility === "public" ? "public" : payload.visibility === "friends" ? "friends" : "private",
      declaration: payload.declaration === "none" ? "none" : "ai",
      allowSave: payload.allowSave !== false,
      publishMode: payload.publishMode === "scheduled" ? "scheduled" : "now",
      scheduleTime: String(payload.scheduleTime || "").trim()
    };
    const filled = await executeCreatorScript(`(async () => {
      const values = ${JSON.stringify(values)};
      const visible = (element) => {
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
      };
      const normalize = (value) => String(value || "").replace(/\\u200B/gu, "").replace(/\\s+/gu, " ").trim();
      const escapeHtml = (text) => text
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;");
      const setValue = (element, value) => {
        if (!element || !value) return false;
        if (element.isContentEditable) {
          if (normalize(element.innerText) === normalize(value)) return true;
          element.focus();
          const selection = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(element);
          selection.removeAllRanges();
          selection.addRange(range);
          let inserted = false;
          try {
            const html = value.split(/\\n{2,}/u)
              .map((paragraph) => '<div>' + escapeHtml(paragraph).replaceAll("\\n", "<br>") + '</div>')
              .join("");
            inserted = document.execCommand("insertHTML", false, html);
          } catch {}
          if (!inserted || normalize(element.innerText) !== normalize(value)) {
            element.replaceChildren(document.createTextNode(value));
            element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertReplacementText", data: value }));
            element.dispatchEvent(new Event("change", { bubbles: true }));
          }
          return normalize(element.innerText) === normalize(value);
        } else {
          const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")?.set;
          if (setter) setter.call(element, value); else element.value = value;
          element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertReplacementText", data: value }));
          element.dispatchEvent(new Event("change", { bubbles: true }));
          return element.value === value;
        }
      };
      const clickRadioOption = (option) => {
        const label = [...document.querySelectorAll("label")]
          .find((element) => visible(element) && normalize(element.innerText) === normalize(option));
        if (!label) return false;
        const input = label.querySelector('input[type="checkbox"],input[type="radio"]');
        if (input && !input.checked) label.click();
        return input ? input.checked : label.getAttribute("data-checked") === "true";
      };
      const all = [...document.querySelectorAll("input, textarea, [contenteditable=true]")].filter(visible);
      const hint = (element) => [element.placeholder, element.getAttribute("aria-label"), element.getAttribute("data-placeholder"), element.innerText].join(" ");
      const title = all.find((element) => /标题/u.test(hint(element))) || all.find((element) => element.tagName === "INPUT");
      const text = all.find((element) => /描述|文案|正文/u.test(hint(element))) || all.find((element) => element.tagName === "TEXTAREA") || all.find((element) => element.isContentEditable);
      const titleDone = setValue(title, values.title);
      const textDone = Boolean(text);
      const musicDone = false;
      const visibilityDone = clickRadioOption({ private: "仅自己可见", friends: "好友可见", public: "公开" }[values.visibility]);
      const declarationText = values.declaration === "ai" ? "内容由AI生成" : "无需添加自主声明";
      const declarationScope = [...document.querySelectorAll("div")]
        .filter((element) => visible(element) && normalize(element.innerText).includes("自主声明") &&
          /请选择自主声明|内容由AI生成|无需添加自主声明/u.test(element.innerText || ""))
        .sort((left, right) => left.innerText.length - right.innerText.length)[0];
      let declarationDone = Boolean(declarationScope &&
        [...declarationScope.querySelectorAll("div,span")].some((element) =>
          visible(element) && element.childElementCount === 0 && normalize(element.innerText) === normalize(declarationText)
        ));
      if (!declarationDone && declarationScope) {
        const trigger = [...declarationScope.querySelectorAll("div,span,button,[role=button]")]
          .filter((element) => visible(element) && /请选择自主声明/u.test(element.innerText || ""))
          .sort((left, right) => (left.innerText || "").length - (right.innerText || "").length)[0];
        trigger?.click();
        if (trigger) {
          await new Promise((resolve) => setTimeout(resolve, 300));
          const dialog = [...document.querySelectorAll('[role="modal"]')]
            .find((element) => visible(element) && /选择声明类型/u.test(element.innerText || ""));
          const option = dialog
            ? [...dialog.querySelectorAll("label")].find((element) => normalize(element.innerText) === normalize(declarationText))
            : null;
          option?.click();
          const confirm = dialog
            ? [...dialog.querySelectorAll("button")].find((element) => normalize(element.innerText) === "确定")
            : null;
          if (option && confirm) {
            confirm.click();
            await new Promise((resolve) => setTimeout(resolve, 350));
            declarationDone = [...document.querySelectorAll("div,span")].some((element) =>
              visible(element) && element.childElementCount === 0 && normalize(element.innerText) === normalize(declarationText)
            );
          }
        }
      }
      const allowSaveDone = clickRadioOption(values.allowSave ? "允许" : "不允许");
      const publishModeDone = clickRadioOption(values.publishMode === "scheduled" ? "定时发布" : "立即发布");
      let scheduleDone = true;
      if (values.publishMode === "scheduled") {
        await new Promise((resolve) => setTimeout(resolve, 350));
        const scheduleInputs = [...document.querySelectorAll("input")]
          .filter((element) => visible(element) && (/date|time/iu.test(element.type) || /发布时间|日期|时间/u.test(hint(element))));
        const dateInput = scheduleInputs.find((element) => /date/u.test(element.type) && !/time/u.test(element.type));
        const timeInput = scheduleInputs.find((element) => element.type === "time");
        const dateTimeInput = scheduleInputs.find((element) => element.type === "datetime-local") || scheduleInputs[0];
        if (dateTimeInput?.type === "datetime-local") {
          scheduleDone = setValue(dateTimeInput, values.scheduleTime);
        } else if (dateInput && timeInput) {
          const [date, time = ""] = values.scheduleTime.split("T");
          scheduleDone = setValue(dateInput, date) && setValue(timeInput, time.slice(0, 5));
        } else {
          scheduleDone = false;
        }
      }
      window.scrollTo({ top: 0, behavior: "smooth" });
      return {
        titleDone,
        textDone,
        musicDone,
        visibilityDone,
        declarationDone,
        allowSaveDone,
        publishModeDone,
        scheduleDone
      };
    })()`);
    filled.imageCount = imageUpload.imageCount;
    const warnings = [];
    if (!filled.titleDone) warnings.push("作品标题未能定位，请在官方页补充。");
    const topics = hashtagTopics(values.hashtags);
    try {
      const contentResult = await applyCreatorContent(values.description, topics);
      filled.textDone = contentResult.ok;
      filled.hashtagsDone = contentResult.ok;
      filled.hashtags = contentResult.topics;
    } catch (error) {
      filled.textDone = false;
      filled.hashtagsDone = false;
      warnings.push(`作品描述或话题未能完整回填：${error.message}`);
    }
    if (values.music) {
      try {
        const music = await applyCreatorMusic(values.music, values.musicCandidates);
        filled.musicDone = music.ok;
        filled.musicTrack = music.track;
      } catch (error) {
        warnings.push(`配乐未能自动应用：${error.message}`);
      }
    } else {
      warnings.push("未填写配乐建议，请在官方页面按需选择。");
    }
    if (!filled.visibilityDone) warnings.push("可见范围未能自动选中，请人工确认。");
    if (values.declaration === "ai" && !filled.declarationDone) warnings.push("自主声明未能自动选中，请人工确认「内容由AI生成」。");
    if (!filled.allowSaveDone) warnings.push("保存权限未能自动选中，请人工确认。");
    if (!filled.publishModeDone) warnings.push("发布时间未能自动选中，请人工确认。");
    if (values.publishMode === "scheduled" && !filled.scheduleDone) warnings.push("定时发布时间未能填入，请在官方页设置。");
    return { ok: true, warnings, filled };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function findCreatorButton(labels, requireEnabled = true) {
  return executeCreatorScript(`(() => {
    const labels = new Set(${JSON.stringify(labels)});
    const visible = (element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const normalize = (value) => String(value || "").replace(/\\s+/gu, "").trim();
    const button = [...document.querySelectorAll("button,[role=button]")]
      .find((element) => visible(element) && !element.disabled && labels.has(normalize(element.innerText || element.getAttribute("aria-label"))));
    if (!button) return null;
    button.scrollIntoView({ block: "center", behavior: "instant" });
    const rect = button.getBoundingClientRect();
    return {
      x: Math.round(rect.left + rect.width / 2),
      y: Math.round(rect.top + rect.height / 2),
      label: normalize(button.innerText || button.getAttribute("aria-label")),
      enabled: !button.disabled
    };
  })()`);
}

async function clickCreatorPoint(point) {
  await withCreatorDebugger(async (debuggerApi) => {
    await debuggerApi.sendCommand("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: point.x,
      y: point.y
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    await debuggerApi.sendCommand("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: point.x,
      y: point.y,
      button: "left",
      clickCount: 1
    });
    await debuggerApi.sendCommand("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: point.x,
      y: point.y,
      button: "left",
      clickCount: 1
    });
  });
}

async function publishCreatorPost({ dryRun = false, publishMode = "now" } = {}) {
  if (!creatorView || creatorView.webContents.isDestroyed()) throw new Error("请先打开创作者中心。");
  const primaryLabels = publishMode === "scheduled" ? ["定时发布"] : ["发布"];
  const primary = await findCreatorButton(primaryLabels);
  if (!primary) throw new Error(`官方页面没有找到可用的「${primaryLabels[0]}」按钮。`);
  if (dryRun) {
    return { ok: true, dryRun: true, button: primary.label };
  }
  await clickCreatorPoint(primary);
  const started = Date.now();
  let confirmationClicks = 0;
  while (Date.now() - started < 120_000) {
    const state = await executeCreatorScript(`(() => ({
      url: location.href,
      text: (document.body?.innerText || "").slice(-8000)
    }))()`);
    const text = state?.text || "";
    if (/(?:发布成功|发布完成|作品已发布|提交成功|投稿成功)/u.test(text) ||
      /creator-micro\/content\/manage|creator-micro\/content\/manage\/works/u.test(state?.url || "")) {
      return { ok: true, button: primary.label, url: state.url };
    }
    if (/(?:安全验证|验证码|请完成验证|拖动滑块|扫码验证)/u.test(text) || verificationPending) {
      throw new Error("自动发布被官方安全验证拦截，请在内嵌页面手动验证后重试。");
    }
    if (confirmationClicks < 2) {
      const confirmation = await findCreatorButton(["确认发布", "确定发布", "继续发布", "仍要发布"]);
      if (confirmation) {
        await clickCreatorPoint(confirmation);
        confirmationClicks++;
        await new Promise((resolve) => setTimeout(resolve, 700));
        continue;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 700));
  }
  throw new Error("已提交官方发布按钮，但未在 2 分钟内确认到发布成功状态。");
}

async function testAiConnection(payload) {
  const kind = typeof payload === "string" ? payload : payload?.kind;
  if (!["text", "image"].includes(kind)) throw new Error("请选择要测试的模型类型。");
  const input = payload?.config || {};
  const endpoint = String(input.endpoint || "").trim();
  const model = String(input.model || "").trim();
  let key = String(input.key || "").trim();
  if (!endpoint || !model) throw new Error("请先填写接口地址和模型 ID。");
  validateEndpoint(endpoint, kind);
  if (!key) {
    try {
      const saved = await studioStorage.config(kind);
      if (saved.endpoint === endpoint) key = saved.key;
    } catch {}
  }
  if (!key) throw new Error("请填写 API 密钥；若使用已保存密钥，请保持接口地址不变。");
  return testConnectionWithConfig(kind, { endpoint, model, key });
}

ipcMain.on("creator-verification-pending", (event, pending) => {
  const contents = creatorView?.webContents;
  const frame = event.senderFrame;
  if (!contents || event.sender !== contents || !frame || frame !== contents.mainFrame) return;
  if (URL.parse(frame.url)?.origin !== creatorOrigin || typeof pending !== "boolean") return;
  setVerificationPending(pending);
});

handleWorkbench("creator-state", browserStatus);
handleWorkbench("creator-browser-expanded", setBrowserExpanded);
handleWorkbench("studio-settings", () => studioStorage.settings());
handleWorkbench("studio-save-settings", (payload) => studioStorage.saveSettings(requireDesktopPayload(payload)));
handleWorkbench("studio-draft", () => studioStorage.draft());
handleWorkbench("studio-save-draft", (payload) => studioStorage.saveDraft(requireDesktopPayload(payload)));
handleWorkbench("studio-draft-assets", () => studioStorage.draftAssets());
handleWorkbench("studio-save-draft-assets", (payload) => studioStorage.saveDraftAssets(normalizeDraftAssetsPayload(requireDesktopPayload(payload))));
handleWorkbench("studio-clear-draft", () => studioStorage.clearDraft());
handleWorkbench("studio-trends", () => studioStorage.trendSnapshot());
handleWorkbench("studio-save-trends", (payload) => studioStorage.saveTrendSnapshot(requireDesktopPayload(payload)));
handleWorkbench("studio-choose-images", () => chooseImages());
handleWorkbench("studio-save-image", (payload) => saveImageFile(requireDesktopPayload(payload)));
handleWorkbench("knowledge-list", () => studioStorage.knowledge());
handleWorkbench("knowledge-save-library", (payload) => studioStorage.saveLibrary(requireDesktopPayload(payload)).then(studioStorage.knowledge));
handleWorkbench("knowledge-save-documents", (payload) => studioStorage.saveDocuments(requireDesktopPayload(payload)).then(studioStorage.knowledge));
handleWorkbench("knowledge-delete", (payload) => studioStorage.deleteKnowledge(requireDesktopPayload(payload)).then(studioStorage.knowledge));
handleWorkbench("ai-plan", (payload) => studioAi.plan(requireDesktopPayload(payload)));
handleWorkbench("ai-review", (payload) => studioAi.review(requireDesktopPayload(payload)));
handleWorkbench("ai-rewrite", (payload) => studioAi.rewrite(requireDesktopPayload(payload)));
handleWorkbench("ai-trends", (payload) => studioAi.trends(requireDesktopPayload(payload)));
handleWorkbench("ai-research", (payload) => studioAi.research(requireDesktopPayload(payload)));
handleWorkbench("ai-test", (payload) => testAiConnection(payload));
handleWorkbench("ai-generate-image", (payload) => studioAi.generateImage(requireDesktopPayload(payload)));
handleWorkbench("creator-fill", (payload) => fillCreatorForm(requireDesktopPayload(payload)));
handleWorkbench("creator-publish", (payload) => publishCreatorPost(requireDesktopPayload(payload)));
handleWorkbench("creator-apply-music", (payload) => {
  const value = requireDesktopPayload(payload);
  return applyCreatorMusic(value.music, value.candidates);
});

async function migrateUserData() {
  if (legacyUserData.toLowerCase() === app.getPath("userData").toLowerCase()) return;
  for (const relativePath of [join("workbench"), join("Partitions", "douyin-creator")]) {
    const source = join(legacyUserData, relativePath);
    const destination = join(app.getPath("userData"), relativePath);
    try {
      await access(destination);
      continue;
    } catch {}
    try {
      await cp(source, destination, { recursive: true, force: false, errorOnExist: false });
    } catch (error) {
      if (error.code !== "ENOENT") console.error(`用户数据迁移失败 (${relativePath}): ${error.message}`);
    }
  }
}

async function initializeStudio() {
  studioStorage = createStorage(join(app.getPath("userData"), "workbench"), safeStorage, validateEndpoint);
  studioAi = createAi(studioStorage);
}

async function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1500, height: 980, minWidth: 1180, minHeight: 760,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: "#f3f4f6",
    icon: appIcon,
    title: traceRequests ? "抖音发布工作台 · 请求诊断" : "抖音发布工作台",
    webPreferences: { preload: join(__dirname, "preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.once("ready-to-show", () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
  });
  mainWindow.on("resize", layoutBrowserView);
  mainWindow.webContents.on("zoom-changed", () => setImmediate(layoutBrowserView));
  mainWindow.on("closed", () => {
    mainWindow = undefined;
    if (creatorView && !creatorView.webContents.isDestroyed()) creatorView.webContents.close({ waitForBeforeUnload: false });
    creatorView = undefined;
    setVerificationPending(false);
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const target = URL.parse(url);
    if (target?.protocol === "https:" && target.hostname === "github.com" &&
      target.pathname.startsWith("/2326815976")) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event) => {
    if (event.url !== workbenchUrl) event.preventDefault();
  });
  await mainWindow.loadURL(workbenchUrl);
  if (traceRequests) setBrowserExpanded(true);
}

if (hasSingleInstanceLock) {
  app.on("second-instance", () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    app.setAppUserModelId("com.douyin.creatorstudio");
    app.setAboutPanelOptions({
      applicationName: "抖音创作发布台",
      applicationVersion: app.getVersion(),
      version: `v${app.getVersion()}`,
      copyright: "Copyright © 2026 Lumos (GitHub: 2326815976)",
      credits: "作者：Lumos\nGitHub：https://github.com/2326815976",
      authors: ["Lumos"],
      website: "https://github.com/2326815976/DouyinCreatorStudio",
      iconPath: appIcon
    });
    app.setAccessibilitySupportEnabled(true);
    protocol.handle("studio", handleWorkbenchRequest);
    await migrateUserData();
    await initializeStudio();
  }).then(createMainWindow).catch((error) => {
    console.error(error.message);
    dialog.showErrorBox("工作台启动失败", error.message);
    app.quit();
  });
  app.on("window-all-closed", () => app.quit());
}
