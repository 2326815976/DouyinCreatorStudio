const { randomBytes } = require("node:crypto");
const { basename } = require("node:path");

const origin = "https://open.douyin.com";
const scope = "video.create.bind";
const visibilityCodes = new Map([["private", 1], ["friends", 2], ["public", 0]]);
const imageTypes = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const permissionCodes = [28001014, 28001018, 28001019];
const authCodes = [28001003, 28001008];
const uncertainCodes = [2100004, 28001005, 28001006];

class PlatformError extends Error {
  constructor(message, { uncertain = false, reauthorize = false } = {}) {
    super(message);
    this.uncertain = uncertain;
    this.reauthorize = reauthorize;
  }
}

function startAuthorization({ clientKey, clientSecret, redirectUri }) {
  if (![clientKey, clientSecret, redirectUri].every((value) => typeof value === "string" && value.trim())) {
    throw new Error("请填写开放平台应用的 Client Key、Client Secret 和 HTTPS 回调地址。");
  }
  let callback;
  try { callback = new URL(redirectUri.trim()); } catch { throw new Error("请填写有效的 HTTPS 回调地址。"); }
  if (callback.protocol !== "https:" || callback.username || callback.password || callback.search || callback.hash) {
    throw new Error("回调地址必须使用 HTTPS，且不能带凭据、查询参数或片段。");
  }
  const state = randomBytes(24).toString("base64url");
  const url = new URL("/platform/oauth/connect/", origin);
  url.search = new URLSearchParams({
    client_key: clientKey.trim(), redirect_uri: redirectUri.trim(), response_type: "code", scope, state
  });
  return { url, callback, state, clientKey: clientKey.trim(), clientSecret: clientSecret.trim(), expiresAt: Date.now() + 10 * 60 * 1000 };
}

function matchesCallback(authorization, url) {
  return url.origin === authorization.callback.origin && url.pathname === authorization.callback.pathname && !url.username && !url.password;
}

function callbackCode(authorization, url) {
  if (!matchesCallback(authorization, url) || url.searchParams.getAll("state").length !== 1 || url.searchParams.get("state") !== authorization.state || Date.now() >= authorization.expiresAt) {
    throw new Error("扫码授权已过期或回调校验失败，请重新发起授权。");
  }
  const codes = url.searchParams.getAll("code");
  if (url.searchParams.has("error") || (url.searchParams.has("error_code") && url.searchParams.get("error_code") !== "0") || codes.length !== 1 || !codes[0]) {
    throw new Error("没有获得发布授权，请在抖音 App 中确认授权并重试。");
  }
  return codes[0];
}

function codeMessage(code, operation) {
  if (authCodes.includes(code)) return "发布授权已失效，请在工作台重新扫码授权。";
  if (permissionCodes.includes(code)) return "应用没有图文直发权限，请在开放平台确认「代替用户发布内容到抖音」已获批。";
  if ([10003, 10013, 10014].includes(code)) return "应用凭据与授权请求不匹配，请核对 Client Key 和 Client Secret。";
  if (code === 10007) return "授权码已过期或已使用，请重新扫码授权。";
  return `抖音开放平台${operation}失败（错误码 ${code}）。`;
}

function unknownResult() {
  return new PlatformError("抖音没有返回可核对的作品 ID。请先在创作者中心核对该作品，再决定是否重试。", { uncertain: true });
}

async function post(fetcher, pathname, { account, body, json = false, operation, createsPost = false }) {
  const url = new URL(pathname, origin);
  const headers = {};
  if (account) {
    url.searchParams.set("open_id", account.openId);
    headers["access-token"] = account.accessToken;
  }
  if (json) headers["Content-Type"] = "application/json";
  let response, payload;
  try {
    response = await fetcher(url, {
      method: "POST", headers, body: json ? JSON.stringify(body) : body,
      redirect: "error", signal: AbortSignal.timeout(30_000)
    });
    payload = await response.json();
  } catch {
    if (createsPost) throw unknownResult();
    throw new PlatformError(`${operation}时无法取得抖音官方响应，请检查网络后重试。`);
  }
  if (createsPost && response.status >= 500) throw unknownResult();
  const codes = [payload?.data?.error_code, payload?.extra?.error_code, payload?.error_code];
  const code = codes.map(Number).find((value) => Number.isInteger(value) && value !== 0);
  if (code !== undefined && createsPost && uncertainCodes.includes(code)) throw unknownResult();
  if (code !== undefined) {
    const logId = payload?.extra?.logid || payload?.data?.log_id;
    const reference = typeof logId === "string" && /^[a-z0-9_-]{1,100}$/i.test(logId) ? ` 请求编号 ${logId}。` : "";
    throw new PlatformError(codeMessage(code, operation) + reference, { reauthorize: authCodes.includes(code) });
  }
  if (!response.ok || !payload?.data || (payload.data.error_code !== 0 && payload.data.error_code !== "0")) {
    if (createsPost) throw unknownResult();
    throw new PlatformError(`抖音开放平台${operation}失败（HTTP ${response.status}）。`);
  }
  return payload.data;
}

async function exchangeAuthorization(authorization, code, fetcher = fetch) {
  const body = new URLSearchParams({
    client_key: authorization.clientKey, client_secret: authorization.clientSecret, code, grant_type: "authorization_code"
  });
  const data = await post(fetcher, "/oauth/access_token/", { body, operation: "换取授权" });
  const expiresIn = Number(data.expires_in);
  if (typeof data.access_token !== "string" || !data.access_token || typeof data.open_id !== "string" || !data.open_id || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new Error("抖音返回的授权信息不完整，请重新扫码。");
  }
  if (typeof data.scope !== "string" || !data.scope.split(/[\s,]+/).includes(scope)) {
    throw new Error("本次授权没有获得图文直发权限，请核对开放平台应用权限。");
  }
  return { openId: data.open_id, accessToken: data.access_token, expiresAt: Date.now() + expiresIn * 1000 };
}

function buildDraft(content, images) {
  const { title, description, hashtags, visibility, allowSave, coverImageIndex, publishMode } = content || {};
  if (!visibilityCodes.has(visibility) || typeof allowSave !== "boolean" || publishMode !== "now") {
    throw new Error("请选择有效的可见范围和下载设置。官方图文接口支持立即提交。");
  }
  if (![title, description, hashtags].every((value) => typeof value === "string") || !title.trim() || title.length > 20) {
    throw new Error("请填写作品标题，最多 20 字。");
  }
  const text = [description.trim(), hashtags.trim()].filter(Boolean).join("\n");
  if (text.length > 1000) throw new Error("作品描述与话题合计不能超过 1000 字。");
  if (!Array.isArray(images) || images.length < 1 || images.length > 12 || !Number.isInteger(coverImageIndex) || coverImageIndex < 0 || coverImageIndex >= images.length) {
    throw new Error("请选择 1 至 12 张图片，并设置有效的首图。");
  }
  for (const image of images) {
    if (!image || typeof image.name !== "string" || !imageTypes.has(image.type) || !(image.data instanceof ArrayBuffer) || image.data.byteLength < 1 || image.data.byteLength > 20 * 1024 * 1024) {
      throw new Error("每张图片须为 PNG、JPEG、WebP 或 GIF，且不超过 20 MB。");
    }
  }
  return {
    images: [images[coverImageIndex], ...images.filter((_image, index) => index !== coverImageIndex)],
    body: { item_title: title.trim(), text, private_status: visibilityCodes.get(visibility), download_type: allowSave ? 0 : 1 }
  };
}

async function publishImagePost(account, { content, images }, fetcher = fetch) {
  if (!account || Date.now() >= account.expiresAt) throw new PlatformError("请先在工作台扫码授权图文发布。", { reauthorize: true });
  const draft = buildDraft(content, images);
  const imageIds = [];
  for (const image of draft.images) {
    const body = new FormData();
    body.append("image", new Blob([image.data], { type: image.type }), basename(image.name));
    const data = await post(fetcher, "/api/douyin/v1/video/upload_image/", { account, body, operation: "上传图片" });
    if (typeof data.image?.image_id !== "string" || !data.image.image_id) throw new Error("抖音未返回图片 ID，作品尚未提交。");
    imageIds.push(data.image.image_id);
  }
  const data = await post(fetcher, "/api/douyin/v1/video/create_image_text/", {
    account, body: { ...draft.body, image_list: imageIds }, json: true, operation: "创建图文", createsPost: true
  });
  if (typeof data.item_id !== "string" || !data.item_id.trim()) throw unknownResult();
  return { itemId: data.item_id };
}

module.exports = { startAuthorization, matchesCallback, callbackCode, exchangeAuthorization, publishImagePost };
