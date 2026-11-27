const assert = require("node:assert/strict");
const {
  createAi,
  testConnectionWithConfig,
  sanitizeTrendCopy,
  parseBaiduMobile,
  aggregateTrends,
  trendSimilarity
} = require("../desktop/studio-ai.cjs");

const endpoints = {
  text: "https://api.example.com/v1/chat/completions",
  image: "https://api.example.com/v1/images/generations"
};
const storage = {
  config: async (kind) => ({
    endpoint: endpoints[kind],
    model: kind === "text" ? "test-chat" : "test-image",
    key: "secret-key"
  }),
  references: async () => []
};
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z1ZkAAAAASUVORK5CYII=";
let textResponse = "{\"ok\":true,\"message\":\"连接成功\"}";
const textResponseQueue = [];
let lastTextBody = null;
let lastImageBody = null;
const searchHtml = `
  <h3 class="res-title"><a href="https://www.so.com/link?x" data-mdurl="https://roll.sohu.com/a/1">76人111-104击败热火，终结七连胜</a></h3>
  <p class="res-desc"><span class="gray">3小时前 - </span><span data-result-summary>北京时间11月26日，76人主场111比104战胜热火，詹姆斯得到25分10篮板12助攻，马克西得到30分。</span></p>
  <h3 class="res-title"><a href="https://www.so.com/link?y" data-mdurl="https://m.dongqiudi.com/xinwen/1">热火七连胜被76人终结</a></h3>
  <p class="res-desc"><span data-result-summary>恩比德因病缺阵，布朗中途伤退，热火未能延续连胜。</span></p>
  <h3 class="res-title"><a href="https://www.so.com/link?z" data-mdurl="https://news.163.com/2026/11/26/test.html">76人末节逆转热火</a></h3>
  <p class="res-desc"><span data-result-summary>末节关键回合中，76人连续命中三分完成反超，最终守住领先优势。</span></p>
`;

async function request(endpoint, options = {}) {
  if (endpoint === endpoints.text) {
    if (textResponseQueue.length) textResponse = textResponseQueue.shift();
    lastTextBody = options.body;
    return Buffer.from(JSON.stringify({
      id: "chat-test",
      model: "test-chat",
      choices: [{ message: { content: textResponse } }],
      usage: { prompt_tokens: 12, completion_tokens: 8 }
    }));
  }
  if (endpoint === endpoints.image) {
    lastImageBody = options.body;
    return Buffer.from(JSON.stringify({ data: [{ b64_json: png }] }));
  }
  if (endpoint.includes("top.baidu.com")) {
    const payload = {
      data: {
        cards: [{
          content: ["重复热点", "新能源汽车冬季测试", "社区食堂菜谱更新", "博物馆夜场开放", "小城咖啡店走红", "家常菜快手做法"].map((word, index) => ({
            word,
            desc: `百度摘要${index + 1}`,
            hotScore: String(8_000_000 - index * 200_000)
          }))
        }]
      }
    };
    return Buffer.from(`<!--s-data:${JSON.stringify(payload)}-->`);
  }
  if (endpoint.includes("weibo.com")) {
    return Buffer.from(JSON.stringify({
      data: {
        realtime: ["重复热点", "城市夜跑路线走红", "AI手机新品发布", "周末露营装备升温", "秋冬通勤穿搭趋势", "哈尔滨冰雪旅游开启"].map((word, index) => ({
          word,
          note: `微博摘要${index + 1}`,
          num: 6_000_000 - index * 180_000,
          realpos: index + 1
        }))
      }
    }));
  }
  if (endpoint.includes("douyin.com")) {
    return Buffer.from(JSON.stringify({
      data: {
        word_list: ["年轻人爱上公园二十分钟", "国产游戏新作公布", "非遗手作走进商场", "一场大雨后的城市晚霞", "大学生把旧衣改成新包", "菜市场里的早餐地图"].map((word, index) => ({
          word,
          hot_value: 7_000_000 - index * 160_000,
          position: index + 1
        }))
      }
    }));
  }
  if (endpoint.includes("bilibili.com")) {
    return Buffer.from(JSON.stringify({
      code: 0,
      data: {
        list: ["年度独立游戏新作公布", "开放世界更新实机演示", "电竞联赛总决赛结束", "像素游戏美术设计走红", "主机手柄新品体验", "经典游戏重制版上线"].map((title, index) => ({
          title,
          desc: `游戏摘要${index + 1}`,
          stat: { view: 5_000_000 - index * 120_000 }
        }))
      }
    }));
  }
  if (endpoint.includes("www.baidu.com/s?tn=news")) {
    return Buffer.from(`
      <h3 class="news-title_test"><a href="https://roll.sohu.com/a/1">76人111-104击败热火，终结七连胜</a></h3>
      <span class="c-color-text_text">北京时间11月26日，76人主场111比104战胜热火，詹姆斯得到25分10篮板12助攻，马克西得到30分。</span>
      <h3 class="news-title_test"><a href="https://m.dongqiudi.com/xinwen/1">热火七连胜被76人终结</a></h3>
      <span class="c-color-text_text">恩比德因病缺阵，布朗中途伤退，热火未能延续连胜。</span>
    `);
  }
  if (endpoint.includes("roll.sohu.com") || endpoint.includes("m.dongqiudi.com")) {
    return Buffer.from("<html><body><p>北京时间11月26日，NBA杯小组赛，76人主场111比104击败热火。</p><p>詹姆斯25分10篮板12助攻，马克西30分，热火七连胜被终结。</p></body></html>");
  }
  throw new Error("unexpected endpoint");
}

async function searchRequest() {
  return searchHtml;
}

(async () => {
  const ai = createAi(storage, request, searchRequest);
  const text = await ai.test("text");
  assert.equal(text.ok, true);
  assert.equal(text.request.body.model, "test-chat");
  assert.match(text.response.content, /连接成功/u);
  assert.ok(Number.isFinite(text.durationMs) && text.durationMs >= 0);
  const directText = await testConnectionWithConfig("text", { endpoint: endpoints.text, model: "direct-chat", key: "direct-key" }, request);
  assert.equal(directText.ok, true);
  assert.equal(directText.request.body.model, "direct-chat");

  textResponse = JSON.stringify({
    brief: "北京时间11月26日，NBA杯小组赛，76人主场111比104击败热火，终结热火七连胜。詹姆斯得到25分10篮板12助攻，马克西得到30分；恩比德缺阵，布朗中途伤退。比赛外线效率成为胜负关键，76人的胜利也打断了热火近期的连胜走势。",
    imagePrompt: "NBA球馆内，球员突破与外线出手的关键瞬间，观众席灯光璀璨，新闻体育摄影，低机位抓拍，色彩统一，不出现文字和水印。"
  });
  const research = await ai.research({ title: "76人111-104热火", summary: "终场比分76人111比104热火" });
  assert.match(research.brief, /111比104/u);
  assert.match(research.brief, /詹姆斯/u);
  assert.doesNotMatch(research.brief, /热搜|热度|词条/u);
  assert.match(research.imagePrompt, /NBA球馆/u);
  assert.ok(research.brief.length <= 500);
  assert.ok(research.imagePrompt.length <= 500);
  assert.equal(research.verification, "verified");
  assert.match(research.sources.map(({ source }) => source).join(" "), /搜狐体育|懂球帝/u);

  const image = await ai.test("image");
  assert.equal(image.ok, true);
  assert.equal(image.type, "image/png");
  assert.equal(image.request.body.size, "1024x1024");
  assert.equal(image.response.source, "base64");
  assert.ok(image.bytes.length > 0);
  assert.ok(Number.isFinite(image.durationMs) && image.durationMs >= 0);
  await ai.generateImage({
    prompt: "第二张使用中景表现人物动作",
    continuityBrief: "同一人物、同一清晨街道、暖灰色调、纪实摄影",
    size: "1080x1920"
  });
  assert.match(lastImageBody.prompt, /同一人物、同一清晨街道、暖灰色调/u);
  assert.match(lastImageBody.prompt, /第二张使用中景/u);

  const serialized = JSON.stringify({ text, image });
  assert.equal(serialized.includes("secret-key"), false);
  const trendCopy = sanitizeTrendCopy("制作一组4-6页信息卡式图文，封面按16:9竖版构图，图片尺寸1080x1920。突出事件信息。", 500);
  assert.equal(/4-6页|16:9|1080x1920/u.test(trendCopy), false);
  assert.match(trendCopy, /突出事件信息/u);
  assert.equal(sanitizeTrendCopy("一张桌子旁的现场照片", 100), "一张桌子旁的现场照片");
  const mobileResults = parseBaiduMobile(`
    <div class="c-result result" data-log='{"mu":"https://example.com/news/1"}'>
      <article class="cosc-card card_test">
        <h3 class="cosc-title"><span>测试移动搜索结果</span></h3>
        <!--s-data:{"summaryData":{"generalLines":[{"data":[{"text":"这是移动搜索结果中的事实摘要。"}]}]}}-->
      </article>
    </div>
  `);
  assert.equal(mobileResults.length, 1);
  assert.equal(mobileResults[0].title, "测试移动搜索结果");
  assert.equal(mobileResults[0].url, "https://example.com/news/1");
  assert.match(mobileResults[0].snippet, /事实摘要/u);

  textResponse = JSON.stringify({
    title: "测试标题",
    description: "测试描述",
    hashtags: ["#一", "#二", "#三", "#四", "#五", "#六", "#七", "#八"],
    music: "测试音乐",
    musicCandidates: [
      { title: "测试音乐", artist: "测试歌手", reason: "情绪和节奏最贴合" },
      { title: "备选音乐", artist: "备选歌手", reason: "场景氛围接近" }
    ],
    imageBrief: "城市街景纪实摄影，统一暖灰色调",
    imagePrompts: ["测试生图提示"]
  });
  const plan = await ai.plan({ idea: "测试创作", imageBrief: "清晨光线与纪实街景", mode: "generate", count: 1, size: "1080x1920", libraryId: "", images: [] });
  assert.equal(plan.draft.hashtags.split(/\s+/u).length, 5);
  assert.equal(plan.prompts.length, 1);
  assert.equal(plan.musicCandidates.length, 2);
  assert.equal(plan.musicCandidates[0].artist, "测试歌手");
  assert.match(plan.imageBrief, /清晨光线/u);
  assert.match(lastTextBody.messages[0].content, /2 到 4 个自然段/u);
  assert.match(lastTextBody.messages[0].content, /视觉设定/u);

  textResponse = JSON.stringify({ value: "一条更有讨论感的新标题" });
  const rewritten = await ai.rewrite({
    field: "title",
    idea: "完整作者简报：事件已经确认，关键数据是 111 比 104。",
    imageBrief: "球馆内景，体育新闻摄影",
    direction: "强化冲突感",
    draft: {
      title: "旧标题",
      description: "面向观众的完整正文，讲述比赛结果、关键数据和后续影响。",
      hashtags: "#篮球 #比赛",
      music: "测试音乐 - 测试歌手"
    },
    imagePrompts: ["球员突破瞬间", "终场比分与观众反应"],
    imageContext: { count: 2, size: "1080x1920", names: ["01.png", "02.png"] },
    publishSettings: { visibility: "public", declaration: "ai", allowSave: "false", publishMode: "now" },
    libraryId: "",
    images: []
  });
  assert.equal(rewritten, "一条更有讨论感的新标题");
  const rewritePayload = JSON.parse(lastTextBody.messages[1].content);
  assert.equal(rewritePayload.fullWork.creationBrief.factsAndDiscussion.includes("111 比 104"), true);
  assert.equal(rewritePayload.fullWork.creationBrief.imageBrief, "球馆内景，体育新闻摄影");
  assert.equal(rewritePayload.fullWork.audienceDraft.description.includes("比赛结果"), true);
  assert.equal(rewritePayload.fullWork.imagePrompts.length, 2);
  assert.equal(rewritePayload.fullWork.publishSettings.visibility, "public");

  textResponseQueue.push(
    JSON.stringify({
      brief: "北京时间11月26日，76人主场111比104击败热火。詹姆斯得到25分10篮板12助攻，马克西得到30分。",
      imagePrompt: "NBA球馆，球员突破、外线出手和终场庆祝，纪实体育摄影，冷白灯光，统一色调。"
    }),
    JSON.stringify({ value: "补充事实：比赛于北京时间11月26日进行，76人以111比104获胜；讨论焦点是热火连胜为何被终结。" })
  );
  const rewrittenIdea = await ai.rewrite({
    field: "idea",
    idea: "原作者简报",
    imageBrief: "球馆内景，体育新闻摄影",
    direction: "补充可讨论的数据",
    draft: {
      title: "76人终结热火连胜",
      description: "76人主场以111比104击败热火，比赛结果改变了近期走势。",
      hashtags: "#篮球 #NBA",
      music: "测试音乐 - 测试歌手"
    },
    imagePrompts: ["比赛关键动作"],
    imageContext: { count: 1, size: "1080x1920", names: ["01.png"] },
    publishSettings: { visibility: "public" },
    libraryId: "",
    images: [],
    topic: {
      title: "76人111-104热火",
      summary: "终场比分76人111比104热火",
      source: "百度热搜"
    }
  });
  assert.match(rewrittenIdea, /111比104/u);
  assert.ok(rewrittenIdea.length <= 500);
  const ideaRewritePayload = JSON.parse(lastTextBody.messages[1].content);
  assert.match(lastTextBody.messages[0].content, /作者内部的事实与讨论点/u);
  assert.equal(ideaRewritePayload.fullWork.audienceDraft.title, "76人终结热火连胜");
  assert.match(ideaRewritePayload.fullWork.creationBrief.factsAndDiscussion, /原作者简报/u);
  assert.match(ideaRewritePayload.webResearch.brief, /76人/u);

  textResponse = JSON.stringify({ value: "篮球馆内，球员突破和终场庆祝的关键瞬间，体育新闻摄影，低机位，冷白灯光，画面统一。" });
  const rewrittenImageBrief = await ai.rewrite({
    field: "imageBrief",
    idea: "76人主场111比104击败热火。",
    imageBrief: "原画面方向",
    direction: "强化现场感",
    draft: {
      title: "76人终结热火连胜",
      description: "76人主场以111比104击败热火，比赛结果改变了近期走势。",
      hashtags: "#篮球 #NBA",
      music: "测试音乐 - 测试歌手"
    },
    imagePrompts: ["比赛关键动作"],
    imageContext: { count: 1, size: "1080x1920", names: ["01.png"] },
    publishSettings: { visibility: "public" },
    libraryId: "",
    images: []
  });
  assert.match(rewrittenImageBrief, /体育新闻摄影/u);
  assert.match(lastTextBody.messages[0].content, /仅用于画面生成的作者资料/u);

  textResponse = JSON.stringify({
    title: "航天任务时间线",
    description: "神舟飞船成功发射，乘组顺利进驻中国空间站，任务按公开节点稳步推进。该词条在抖音热搜热度1192.5万。需要说明的是：乘组姓名和实验项目以中国载人航天工程办公室等权威渠道的通报为准，本图文不作任何推测。一次成功背后是火箭、飞船、测控等多个岗位的接力。",
    hashtags: ["#航天", "#中国空间站"],
    music: "星辰大海 - 黄霄雲",
    musicCandidates: [{ title: "星辰大海", artist: "黄霄雲", reason: "宏大且积极" }],
    imagePrompts: ["中国空间站与地球同框的写实画面"]
  });
  const cleanPlan = await ai.plan({ idea: "航天任务完整简报", mode: "generate", count: 1, size: "1080x1920", libraryId: "", images: [] });
  assert.doesNotMatch(cleanPlan.draft.description, /以官方为准|以权威为准|本图文不作任何推测|未确认信息/u);
  assert.doesNotMatch(cleanPlan.draft.description, /热搜|词条|热度/u);
  assert.match(cleanPlan.draft.description, /神舟飞船成功发射/u);
  assert.match(cleanPlan.draft.description, /多个岗位的接力/u);

  textResponse = JSON.stringify({
    approved: false,
    issues: ["作品描述仍有免责声明"],
    optimized: {
      title: "航天任务关键节点",
      description: "神舟飞船完成发射并顺利进驻中国空间站，任务按关键节点稳步推进。具体进展以官方通报为准。一次成功背后是多个航天岗位的协作。",
      hashtags: ["#航天", "#中国空间站"],
      music: "星辰大海 - 黄霄雲"
    }
  });
  const review = await ai.review({
    idea: "航天任务完整简报",
    imageBrief: "中国空间站与地球同框，纪实航天摄影",
    draft: cleanPlan.draft,
    imagePrompts: ["中国空间站与地球同框的写实画面"],
    size: "1080x1920"
  });
  assert.equal(review.approved, false);
  assert.equal(review.issues.length, 1);
  assert.doesNotMatch(review.optimized.description, /以官方通报为准/u);

  textResponse = JSON.stringify({
    title: "别名提示词",
    description: "测试模型使用 prompts 字段。",
    hashtags: ["#测试"],
    music: "测试音乐",
    prompts: ["一个完整的别名生图提示"]
  });
  const aliasedPlan = await ai.plan({ idea: "测试字段兼容", mode: "generate", count: 1, size: "1080x1920", libraryId: "", images: [] });
  assert.equal(aliasedPlan.prompts[0], "一个完整的别名生图提示");

  textResponse = JSON.stringify({
    title: "缺失提示词",
    description: "模型遗漏内容时仍应完成整套图片规划。",
    hashtags: ["#兜底"],
    music: "测试音乐"
  });
  const fallbackPlan = await ai.plan({ idea: "测试兜底提示词", mode: "generate", count: 1, size: "1080x1920", libraryId: "", images: [] });
  assert.equal(fallbackPlan.prompts.length, 1);
  assert.match(fallbackPlan.prompts[0], /缺失提示词/u);

  textResponseQueue.length = 0;
  textResponse = JSON.stringify({
    title: "连续组图测试",
    description: "连续组图会自动补足不同景别，避免整组内容只是重复表达。",
    hashtags: ["#测试"],
    music: "测试音乐",
    imagePrompts: ["完全相同的画面", "完全相同的画面"]
  });
  const repairedPlan = await ai.plan({ idea: "测试连续组图", mode: "generate", count: 2, size: "1080x1920", libraryId: "", images: [] });
  assert.equal(repairedPlan.prompts.length, 2);
  assert.notEqual(repairedPlan.prompts[0], repairedPlan.prompts[1]);

  let imageAttempts = 0;
  let retriedPrompt = "";
  const policyAi = createAi(storage, async (endpoint, options) => {
    assert.equal(endpoint, endpoints.image);
    imageAttempts++;
    if (imageAttempts === 1) throw new Error("HTTP 400 生成内容可能违反内容政策");
    retriedPrompt = options.body.prompt;
    return Buffer.from(JSON.stringify({ data: [{ b64_json: png }] }));
  });
  const policyResult = await policyAi.generateImage({
    prompt: "天下第一财神庙香火旺盛，游客祈福求财，新闻文案不要编造。",
    size: "1080x1920"
  });
  assert.equal(policyResult.type, "image/png");
  assert.equal(imageAttempts, 2);
  assert.doesNotMatch(retriedPrompt, /财神|祈福|求财|香火/u);
  assert.match(retriedPrompt, /传统建筑|山间步道|山间公共景观/u);

  const sizeAttempts = [];
  const sizeFallbackAi = createAi(storage, async (endpoint, options) => {
    assert.equal(endpoint, endpoints.image);
    sizeAttempts.push(options.body.size);
    if (options.body.size !== "1024x1536") {
      throw new Error('HTTP 404 Model "gpt-image-2.6-sunburst" is not supported by any configured account in this group');
    }
    return Buffer.from(JSON.stringify({ data: [{ b64_json: png }] }));
  });
  const sizeFallback = await sizeFallbackAi.generateImage({
    prompt: "竖版新闻纪实画面",
    continuityBrief: "同一人物与同一场景，暖灰色调",
    size: "1080x1920"
  });
  assert.deepEqual(sizeAttempts, ["1080x1920", "1024x1536"]);
  assert.equal(sizeFallback.requestedSize, "1080x1920");
  assert.equal(sizeFallback.generatedSize, "1024x1536");
  assert.equal(sizeFallback.sizeFallback, true);

  textResponse = JSON.stringify({
    ideas: Array.from({ length: 10 }, (_value, index) => ({
      sourceIndex: index + 1,
      title: [
        "城市夜跑路线走红", "AI 手机新品发布", "周末露营装备升温", "国产游戏新作公布",
        "秋冬通勤穿搭趋势", "哈尔滨冰雪旅游开启", "社区食堂菜谱更新", "新能源车冬季测试",
        "博物馆夜场预约开放", "年轻人爱上公园二十分钟", "小城咖啡店走红", "家常菜快手做法"
      ][index],
      summary: `围绕综合热点第${index + 1}条整理的一段热点简介，交代事件主体、背景与讨论方向。`
    }))
  });
  const trends = await ai.trends({ direction: "生活方式", exclude: ["重复热点"] });
  assert.equal(trends.ideas.length, 10);
  assert.match(trends.source, /百度热搜/u);
  assert.match(trends.source, /微博热搜/u);
  assert.match(trends.source, /抖音热搜/u);
  assert.match(trends.source, /游戏热门榜/u);
  assert.match(trends.ideas.map(({ source }) => source).join("\n"), /百度热搜/u);
  assert.match(trends.ideas.map(({ source }) => source).join("\n"), /微博热搜/u);
  assert.match(trends.ideas.map(({ source }) => source).join("\n"), /抖音热搜/u);
  assert.match(trends.ideas.map(({ source }) => source).join("\n"), /游戏热门榜/u);
  assert.ok(new Set(trends.ideas.map(({ source }) => source)).size >= 4);
  assert.equal(trends.ideas.some(({ sourceTitle }) => sourceTitle.includes("重复热点")), false);
  assert.equal(trends.ideas.filter(({ sourceTitle }) => sourceTitle.includes("重复热点")).length, 0);
  assert.equal(trends.ideas.every(({ summary }) => summary.length > 10), true);
  assert.equal(trends.ideas.every(({ source }) => !source.includes("｜")), true);
  assert.deepEqual(
    trends.ideas.map(({ heatScore }) => heatScore),
    trends.ideas.map(({ heatScore }) => heatScore).sort((left, right) => right - left)
  );
  textResponse = "模型余额不足";
  const directTrends = await ai.trends({ direction: "游戏" });
  assert.equal(directTrends.ideas.length, 10);
  assert.equal(directTrends.aiEnhanced, false);
  assert.ok(directTrends.ideas[0].summary.length > 0);
  assert.equal(directTrends.ideas[0].sourceTitle.length > 0, true);

  const fallbackResearchAi = createAi(
    { config: async () => { throw new Error("no text model"); }, references: async () => [] },
    async () => Buffer.from("<html><body><p>这是一篇与热点关联较弱的公开报道正文。</p></body></html>"),
    async () => ` <h3 class="res-title"><a href="https://www.so.com/link?z" data-mdurl="https://news.163.com/2026/11/26/test.html">一个关联较弱的公开报道</a></h3>
      <p class="res-desc"><span data-result-summary>这是一篇关联较弱但仍可供核对的公开报道摘要。</span></p>`
  );
  const fallbackResearch = await fallbackResearchAi.research({ title: "全新热点事实核对", summary: "榜单提供了基础事件摘要" });
  assert.match(fallbackResearch.brief, /全新热点事实核对/u);
  assert.equal(fallbackResearch.sources.length, 0);
  assert.match(fallbackResearch.imagePrompt, /写实新闻纪实画面/u);
  assert.equal(fallbackResearch.verification, "summary");

  const similarity = trendSimilarity("中国男篮8082不敌沙特男篮", "中国男篮不敌沙特男篮");
  assert.ok(similarity >= 0.62);
  const deduplicated = aggregateTrends([{
    source: "微博热搜",
    items: [
      { title: "中国男篮80:82不敌沙特男篮", heat: 100, rank: 1 },
      { title: "中国男篮不敌沙特男篮", heat: 95, rank: 2 },
      { title: "U17国足迎战斐济争出线", heat: 90, rank: 3 },
      { title: "U17国足vs斐济U17", heat: 88, rank: 4 },
      { title: "城市轨道交通的万里版图", heat: 80, rank: 5 }
    ]
  }], 10, ["U17国足迎战斐济争出线"]);
  assert.equal(deduplicated.filter(({ title }) => title.includes("中国男篮")).length, 1);
  assert.equal(deduplicated.some(({ title }) => title.includes("U17国足")), false);
  assert.ok(deduplicated.some(({ title }) => title.includes("城市轨道交通")));
  console.log(JSON.stringify({
    ok: true,
    textDurationMs: text.durationMs,
    imageDurationMs: image.durationMs,
    directModelTest: true,
    webResearch: true,
    aiReviewOptimization: true,
    completeRewriteContext: true,
    briefRewriteFields: true,
    researchFallback: true,
    trendCleanup: true,
    hashtagLimit: 5,
    promptAliases: true,
    promptFallback: true,
    policyRetry: true,
    multiSourceTrends: true,
    directTrendFallback: true,
    favoriteExclusionDedup: true,
    trendLimit: 10,
    imageCompatibilityFallback: true
  }));
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
