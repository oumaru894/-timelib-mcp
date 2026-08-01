#!/usr/bin/env node
// Seed the storefront's Sanity content: hero carousel + site settings.
// Idempotent — safe to run more than once (it replaces the carousel and
// patches settings). Requires an *Editor* SANITY_API_TOKEN.
//
// Usage:  npm run seed:sanity
import { sanityTools } from "../src/sanity-tools.mjs";
import { sanityConfig } from "../src/sanity-client.mjs";

const T = Object.fromEntries(sanityTools.map((t) => [t.name, t]));
const call = async (name, args = {}) => {
  const r = await T[name].handler(args);
  const text = r.content[0].text;
  if (r.isError) throw new Error(`${name}: ${text}`);
  return JSON.parse(text);
};

// Absolute (valid) URLs to the storefront's public images. The seed uploads
// these into Sanity as image assets (served from cdn.sanity.io, which IS in the
// Next.js image allowlist), so slides render and the Studio URL field stays clean.
const IMG = "https://www.timelib.com/images/TimeLib-Contents";
const CTA = { ctaLabel: "Shop Now", ctaLink: "/store" };

const slides = [
  { imageUrl: `${IMG}/BlackCurrenHumanHero.jpg`, heading: "Affordable Style,", accent: "Timeless Quality", subtext: "Authentic watches delivered safely to your door — free across Montserrado.", alt: "Man wearing a black Curren watch", ...CTA },
  { imageUrl: `${IMG}/CurrenSilverHumanHero.jpg`, heading: "Water Resistant,", accent: "Built to Last", subtext: "Our watches are water resistant — wear them rain or shine, every day.", alt: "Man wearing a silver Curren watch", ...CTA },
  { imageUrl: `${IMG}/blueHeroBanner.jpg`, heading: "Shop Risk-Free —", accent: "We've Got You Covered", subtext: "30-day free returns · 100% money-back guarantee · 1-year warranty.", alt: "Blue luxury watch hero banner", ...CTA },
  { imageUrl: `${IMG}/wearing8066.jpg`, heading: "Free Delivery", accent: "in Montserrado", subtext: "Order today, delivered to your door. Pay securely. No hidden fees.", alt: "Model wearing a TimeLib watch", ...CTA },
];

(async () => {
  if (!sanityConfig.configured) {
    console.error("❌ Sanity not configured. Set SANITY_PROJECT_ID and SANITY_API_TOKEN.");
    process.exit(1);
  }
  console.log(`Seeding Sanity (${sanityConfig.projectId}/${sanityConfig.dataset}) ...`);
  try {
    console.log("• hero carousel:", (await call("set_hero_carousel", { slides })).slideCount, "slides");
    await call("update_site_settings", {
      announcement: "Free delivery across Montserrado · Pay on delivery available",
      socialLinks: {
        instagram: "https://instagram.com/timelib1/",
        facebook: "https://facebook.com/timelib/",
      },
      footerTagline: "Quality watches, safe & simple.",
    });
    console.log("• site settings: announcement + social links + tagline set");
    const content = await call("get_site_content");
    console.log("\n✅ Seeded. Carousel:", content.heroCarousel.map((s) => s.heading).join(" | "));
  } catch (e) {
    if (/permission/i.test(e.message)) {
      console.error("\n❌ Write blocked — the SANITY_API_TOKEN is read-only. Create an Editor token.");
      console.error("   ", e.message);
    } else {
      console.error("\n❌ " + e.message);
    }
    process.exit(1);
  }
})();
