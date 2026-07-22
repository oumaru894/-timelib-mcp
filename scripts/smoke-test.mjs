#!/usr/bin/env node
// Quick connectivity + auth check against the deployed Medusa backend.
// Usage: npm run smoke
import { medusa, config } from "../src/medusa-client.mjs";

(async () => {
  console.log(`Connecting to ${config.BASE} using ${config.usingApiKey ? "API key" : "email/password"}...`);
  try {
    const { count, products } = await medusa("GET", "/admin/products", {
      query: { limit: 3, fields: "id,title,status" },
    });
    console.log(`✅ Auth OK. Store has ${count} products. First few:`);
    for (const p of products) console.log(`   - ${p.title} [${p.status}] (${p.id})`);
    process.exit(0);
  } catch (e) {
    console.error("❌ " + e.message);
    process.exit(1);
  }
})();
