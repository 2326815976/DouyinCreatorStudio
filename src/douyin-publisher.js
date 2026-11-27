import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import net from "node:net";
import { CdpClient, fetchJson, waitFor } from "./cdp.js";

const CREATOR_URL = "https://creator.douyin.com/creator-micro/content/post/image?enter_from=publish_page&media_type=image&type=new";
const CONTENT_MANAGE_URL = "https://creator.douyin.com/creator-micro/content/manage";
const LOGIN_COOKIE_NAMES = new Set(["sessionid", "sessionid_ss", "sid_guard", "sid_tt", "passport_auth_status"]);

function findEdge() {
  const candidates = [
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Microsoft/Edge/Application/msedge.exe") : "",
    process.env.PROGRAMFILES ? join(process.env.PROGRAMFILES, "Microsoft/Edge/Application/msedge.exe") : "",
    process.env["PROGRAMFILES(X86)"] ? join(process.env["PROGRAMFILES(X86)"], "Microsoft/Edge/Application/msedge.exe") : ""
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) || "";
}

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function visibleElementExpression() {
  return `el => { const style = getComputedStyle(el); const rect = el.getBoundingClientRect(); return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0; }`;
}

function processExists(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export class DouyinPublisher {
  constructor({ dataDir, onState }) {
    this.dataDir = dataDir;
    this.profileDir = join(dataDir, "browser-profile");
    this.runtimePath = join(dataDir, "browser-runtime.json");
    this.onState = onState;
    this.browser = null;
    this.page = null;
    this.state = {
      browser: "closed",
      pageUrl: "",
      title: "",
      loggedIn: false,
      action: "未连接",
      detail: "点击“打开创作者中心”启动独立浏览器。",
      lastPublishAt: null
    };
    mkdirSync(this.profileDir, { recursive: true });
  }

  getState() {
    return { ...this.state };
  }

  #setState(patch) {
    this.state = { ...this.state, ...patch };
    this.onState?.(this.getState());
  }

  async start() {
    if (this.browser?.port) {
      const live = await this.#probePort(this.browser.port);
      if (live) return this.getState();
      this.browser = null;
    }

    const recorded = this.#readRuntime();
    if (recorded?.port) {
      const live = await this.#probePort(recorded.port);
      if (live) {
        this.browser = { process: null, pid: recorded.pid || 0, port: recorded.port };
        this.#setState({ browser: "open", action: "已连接", detail: "已复用正在运行的独立 Edge。" });
        return this.getState();
      }
    }

    const executable = findEdge();
    if (!executable) throw new Error("未找到 Microsoft Edge，请先安装 Edge。");
    const port = await reservePort();
    mkdirSync(dirname(this.runtimePath), { recursive: true });
    this.#setState({ browser: "starting", action: "正在启动", detail: "正在连接独立浏览器调试接口。" });

    let launchError = null;
    const child = spawn(executable, [
      `--user-data-dir=${this.profileDir}`,
      `--remote-debugging-port=${port}`,
      "--remote-debugging-address=127.0.0.1",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-sync",
      "--disable-popup-blocking",
      "--new-window",
      CREATOR_URL
    ], { detached: true, windowsHide: true, stdio: "ignore" });
    child.once("error", (error) => { launchError = error; });
    child.once("exit", () => {
      if (this.browser?.pid === child.pid) {
        this.browser = null;
        this.page?.close();
        this.page = null;
        this.#setState({ browser: "closed", loggedIn: false, action: "浏览器已关闭", detail: "独立浏览器窗口已关闭。" });
      }
    });
    child.unref();
    this.browser = { process: child, pid: child.pid, port };
    writeFileSync(this.runtimePath, JSON.stringify({ pid: child.pid, port }, null, 2), "utf8");
    try {
      await waitFor(async () => {
        if (launchError) throw new Error(`Edge 启动失败：${launchError.message}`);
        if (child.exitCode !== null) throw new Error(`Edge 进程已退出（代码 ${child.exitCode}），请关闭占用该独立配置的浏览器后重试。`);
        return await this.#probePort(port);
      }, { timeoutMs: 20_000, message: "Edge 未能建立调试接口，请检查 Edge 是否被其他进程占用。" });
    } catch (error) {
      if (this.browser?.pid === child.pid) this.browser = null;
      throw error;
    }
    return this.getState();
  }

  #readRuntime() {
    try {
      const record = JSON.parse(readFileSync(this.runtimePath, "utf8"));
      return processExists(record.pid) || Number.isInteger(record.port) ? record : null;
    } catch {
      return null;
    }
  }

  async #probePort(port) {
    if (!Number.isInteger(port) || port <= 0) return null;
    try {
      return await fetchJson(`http://127.0.0.1:${port}/json/version`);
    } catch {
      return null;
    }
  }

  async #targets() {
    if (!this.browser?.port) throw new Error("浏览器尚未启动。");
    return fetchJson(`http://127.0.0.1:${this.browser.port}/json/list`);
  }

  async #pageClient() {
    await this.start();
    const targets = await this.#targets();
    let target = targets.find((item) => item.type === "page" && /creator\.douyin\.com/iu.test(item.url || ""));
    if (!target) target = targets.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
    if (!target?.webSocketDebuggerUrl) throw new Error("没有找到可控制的浏览器页面。");
    if (this.page) this.page.close();
    this.page = await new CdpClient(target.webSocketDebuggerUrl).connect();
    return this.page;
  }

  async openCreator() {
    const page = await this.#pageClient();
    await page.send("Page.enable");
    await page.send("Page.navigate", { url: CREATOR_URL });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await this.#refreshState(page);
    return this.getState();
  }

  async inspect() {
    const page = await this.#pageClient();
    const result = await this.#evaluate(page, `(() => {
      const visible = ${visibleElementExpression()};
      const buttons = [...document.querySelectorAll("button,[role=button]")].filter(visible).map((el) => ({ text: (el.innerText || el.getAttribute("aria-label") || "").trim().slice(0, 120), tag: el.tagName, disabled: Boolean(el.disabled) })).filter((item) => item.text);
      const inputs = [...document.querySelectorAll("input,textarea,[contenteditable=true]")].filter(visible).map((el) => ({ tag: el.tagName, type: el.getAttribute("type") || "", placeholder: el.getAttribute("placeholder") || "", aria: el.getAttribute("aria-label") || "" }));
      return { url: location.href, title: document.title, text: (document.body?.innerText || "").slice(0, 1800), buttons, inputs };
    })()`);
    await this.#refreshState(page, result);
    return result;
  }

  async publish({ filePath, title, visibility = "private" }) {
    if (!filePath) throw new Error("请选择一张图片。");
    if (!existsSync(filePath)) throw new Error("图片文件不存在。");
    const page = await this.#pageClient();
    await page.send("Page.enable");
    const current = await this.#evaluate(page, "location.href");
    if (!/creator\.douyin\.com/iu.test(current || "") || !/content\/post/iu.test(current || "")) {
      await page.send("Page.navigate", { url: CREATOR_URL });
      await new Promise((resolve) => setTimeout(resolve, 1200));
    }
    const pageState = await this.#refreshState(page);
    if (!pageState.loggedIn) throw new Error("请先在独立 Edge 窗口完成抖音登录，再发布作品。");
    await waitFor(async () => {
      const count = await this.#evaluate(page, "document.querySelectorAll('input[type=file]').length");
      return Number(count) > 0;
    }, { timeoutMs: 20_000, message: "发布页面未出现图片上传入口，请确认已登录并打开了图文发布页。" });

    const documentNode = await page.send("DOM.getDocument", { depth: -1, pierce: true });
    const fileNode = await page.send("DOM.querySelector", { nodeId: documentNode.root.nodeId, selector: "input[type=file]" });
    if (!fileNode.nodeId) throw new Error("没有找到图片上传控件。");
    await page.send("DOM.setFileInputFiles", { nodeId: fileNode.nodeId, files: [filePath] });
    await new Promise((resolve) => setTimeout(resolve, 1800));

    const safeTitle = String(title || "").trim();
    if (safeTitle) {
      await this.#evaluate(page, `(() => {
        const value = ${JSON.stringify(safeTitle)};
        const candidates = [...document.querySelectorAll("textarea,input,[contenteditable=true]")];
        const target = candidates.find((el) => {
          const hint = [el.getAttribute("placeholder"), el.getAttribute("aria-label"), el.getAttribute("data-placeholder")].join(" ");
          return /标题|描述|文案|作品/iu.test(hint) || el.isContentEditable;
        }) || candidates.find((el) => el.tagName === "TEXTAREA");
        if (!target) return false;
        if (target.isContentEditable) target.textContent = value;
        else {
          const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(target), "value")?.set;
          if (setter) setter.call(target, value); else target.value = value;
        }
        target.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
        target.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()`);
    }

    if (visibility === "private") await this.#choosePrivate(page);
    const clicked = await this.#evaluate(page, `(() => {
      const visible = ${visibleElementExpression()};
      const items = [...document.querySelectorAll("button,[role=button]")].filter(visible).filter((el) => !el.disabled);
      const matches = items.filter((el) => /^(发布|发布作品|发布图文)$/u.test((el.innerText || el.getAttribute("aria-label") || "").trim()));
      const target = matches.at(-1) || items.filter((el) => /发布/u.test((el.innerText || "").trim())).at(-1);
      if (!target) return false;
      target.click();
      return true;
    })()`);
    if (!clicked) throw new Error("没有找到发布按钮，请先在“检查页面”中确认当前页面状态。");
    await new Promise((resolve) => setTimeout(resolve, 2500));
    const result = await this.inspect();
    const failed = /登录|重新登录|验证码|失败|错误/iu.test(result.text || "") && !/发布成功|作品管理/iu.test(result.text || "");
    if (failed) throw new Error("抖音页面返回了登录或发布异常，请查看浏览器窗口中的提示。");
    this.#setState({ action: "发布完成", detail: "已提交发布，请在浏览器中核对作品状态。", lastPublishAt: new Date().toISOString() });
    return result;
  }

  async #choosePrivate(page) {
    const opened = await this.#evaluate(page, `(() => {
      const visible = ${visibleElementExpression()};
      const items = [...document.querySelectorAll("button,[role=button],div")].filter(visible);
      const target = items.find((el) => /谁可以看|公开|仅自己可见|私密/u.test((el.innerText || "").trim()) && (el.innerText || "").trim().length < 80);
      if (!target) return false;
      target.click();
      return true;
    })()`);
    if (!opened) return;
    await new Promise((resolve) => setTimeout(resolve, 400));
    await this.#evaluate(page, `(() => {
      const visible = ${visibleElementExpression()};
      const items = [...document.querySelectorAll("button,[role=button],li,div")].filter(visible);
      const target = items.find((el) => /仅自己可见|私密/u.test((el.innerText || "").trim()) && (el.innerText || "").trim().length < 30);
      if (!target) return false;
      target.click();
      return true;
    })()`);
  }

  async #evaluate(page, expression) {
    const result = await page.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || "页面脚本执行失败");
    return result.result?.value;
  }

  async #cookies(page) {
    try {
      const result = await page.send("Network.getAllCookies");
      return result.cookies || [];
    } catch {
      return [];
    }
  }

  async #refreshState(page = this.page, inspection = null) {
    if (!page) return this.getState();
    let data = inspection;
    if (!data) {
      try {
        data = await this.#evaluate(page, "({ url: location.href, title: document.title, text: (document.body?.innerText || '').slice(0, 1200) })");
      } catch {
        return this.getState();
      }
    }
    const cookies = await this.#cookies(page);
    const loggedIn = cookies.some((cookie) => LOGIN_COOKIE_NAMES.has(cookie.name) && /douyin\.com$/iu.test(cookie.domain || ""));
    const loginPage = /login|passport/iu.test(data?.url || "") || /扫码登录|登录后发布/iu.test(data?.text || "");
    this.#setState({
      browser: "open",
      pageUrl: data?.url || "",
      title: data?.title || "",
      loggedIn: loggedIn && !loginPage,
      action: loginPage ? "等待登录" : "已连接",
      detail: loginPage ? "请在独立 Edge 窗口扫码或使用页面提供的登录方式。" : "创作者中心页面已连接。"
    });
    return this.getState();
  }

  async deleteLatestTest() {
    throw new Error("为避免页面改版造成误删，测试作品请在创作者中心“内容管理”页面人工删除。");
  }
}

export { CONTENT_MANAGE_URL, CREATOR_URL };


