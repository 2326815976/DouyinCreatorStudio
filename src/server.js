import express from "express";
import { fileURLToPath } from "node:url";

const publicDir = fileURLToPath(new URL("../public/", import.meta.url));
const lucideDir = fileURLToPath(new URL("../node_modules/lucide/dist/umd/", import.meta.url));
const app = express();

app.disable("x-powered-by");
app.use((_req, res, next) => {
  res.setHeader("Content-Security-Policy", "default-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  next();
});
app.get("/api/health", (_req, res) => res.json({ ok: true, service: "douyin-publish-studio" }));
app.use("/vendor/lucide", express.static(lucideDir, { fallthrough: false, index: false, maxAge: "7d" }));
app.use(express.static(publicDir));

const port = Number(process.env.PORT || 5178);
app.listen(port, "127.0.0.1", () => {
  console.log(`抖音发布工作台已启动：http://127.0.0.1:${port}`);
});
