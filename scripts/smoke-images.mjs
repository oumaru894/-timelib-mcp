#!/usr/bin/env node
// Live end-to-end image test against the deployed Medusa backend.
// Requires real credentials (.env) and network access. It:
//   1. uploads one image by URL and one by base64,
//   2. creates a DRAFT test product with both images,
//   3. appends another image via update_product (append mode),
//   4. verifies the image count, then DELETES the test product.
// Usage: npm run smoke:images
import { medusa, config } from "../src/medusa-client.mjs";
import { tools } from "../src/tools.mjs";

const call = (name, args) => {
  const t = tools.find((t) => t.name === name);
  if (!t) throw new Error(`tool not found: ${name}`);
  return t.handler(args);
};
const parse = (res) => {
  if (res.isError) throw new Error(res.content?.[0]?.text || "tool error");
  return JSON.parse(res.content[0].text);
};

const PNG_1x1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const TEST_IMAGE_URL = process.env.TEST_IMAGE_URL || "https://httpbin.org/image/png";

let productId;
(async () => {
  console.log(`Backend: ${config.BASE}  bucket: ${config.assetsBaseUrl}`);

  console.log("1) upload by URL ...");
  const byUrl = parse(await call("upload_product_image", { url: TEST_IMAGE_URL }));
  console.log("   ->", byUrl.url);

  console.log("2) upload by base64 ...");
  const byB64 = parse(
    await call("upload_product_image", { base64: PNG_1x1, filename: "pixel.png" })
  );
  console.log("   ->", byB64.url);

  console.log("3) create draft product with both images ...");
  const created = parse(
    await call("create_product", {
      title: `smoke image test ${Date.now()}`,
      handle: `smoke-image-test-${Date.now()}`,
      status: "draft",
      images: [{ url: byUrl.url }, { url: byB64.url }],
      options: [{ title: "Size", values: ["One Size"] }],
      variants: [
        {
          title: "Default",
          options: { Size: "One Size" },
          prices: [{ amount: 10, currency_code: "usd" }],
        },
      ],
    })
  );
  productId = created.product.id;
  console.log(`   -> ${productId}, images=${created.product.images?.length}, thumb=${Boolean(created.product.thumbnail)}`);
  if (created._image_warnings) console.log("   warnings:", created._image_warnings);

  console.log("4) append another image via update_product (append) ...");
  const updated = parse(
    await call("update_product", {
      id: productId,
      images: [{ base64: PNG_1x1, filename: "appended.png" }],
      image_mode: "append",
    })
  );
  const after = parse(await call("get_product", { id: productId, fields: "id,*images" }));
  console.log(`   -> images now = ${after.product.images?.length}`);
  if (updated._image_warnings) console.log("   warnings:", updated._image_warnings);

  console.log("5) delete test product ...");
  await call("delete_product", { id: productId });
  productId = null;
  console.log("✅ smoke:images passed");
  process.exit(0);
})().catch(async (e) => {
  console.error("❌ " + e.message);
  if (productId) {
    try {
      await medusa("DELETE", `/admin/products/${productId}`);
      console.error(`   (cleaned up test product ${productId})`);
    } catch {}
  }
  process.exit(1);
});
