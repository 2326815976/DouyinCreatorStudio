const assert = require("node:assert/strict");
const { mkdtemp, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { chooseImageFiles } = require("../desktop/image-picker.cjs");

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z1ZkAAAAASUVORK5CYII=", "base64");

(async () => {
  const directory = await mkdtemp(join(tmpdir(), "douyin-picker-test-"));
  try {
    const imagePath = join(directory, "sample.png");
    await writeFile(imagePath, png);
    const selected = await chooseImageFiles({
      dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [imagePath] }) },
      parent: {}
    });
    assert.equal(selected.length, 1);
    assert.equal(selected[0].name, "sample.png");
    assert.equal(selected[0].type, "image/png");
    assert.ok(selected[0].bytes.length > 0);

    const canceled = await chooseImageFiles({
      dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
      parent: {}
    });
    assert.deepEqual(canceled, []);

    await assert.rejects(chooseImageFiles({
      dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: Array.from({ length: 10 }, (_value, index) => `image-${index}.png`) }) },
      parent: {}
    }), /最多选择 9 张/u);
    console.log(JSON.stringify({ ok: true, pickerReturnsImages: true, cancelHandled: true, limitHandled: true }));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
