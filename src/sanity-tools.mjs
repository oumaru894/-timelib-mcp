// Sanity content-management tools: let the agent edit the storefront's
// hero carousel, blog posts, and site settings.
import crypto from "node:crypto";
import { ok, fail } from "./tools.mjs";
import { sanityQuery, sanityMutate, sanityUploadImageFromUrl, sanityConfig } from "./sanity-client.mjs";

const SETTINGS_ID = "siteSettings";
const randomKey = () => crypto.randomBytes(6).toString("hex");
const slugify = (s) =>
  String(s || "")
    .toLowerCase()
    .trim()
    .replace(/['"]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 96);

// Convert plain text (paragraphs separated by blank lines) into Portable Text blocks.
// If an array is passed, assume it's already Portable Text and return as-is.
function toPortableText(input) {
  if (Array.isArray(input)) return input;
  if (!input || typeof input !== "string") return [];
  return input
    .split(/\n\s*\n/)
    .map((para) => para.trim())
    .filter(Boolean)
    .map((para) => ({
      _type: "block",
      _key: randomKey(),
      style: "normal",
      markDefs: [],
      children: [{ _type: "span", _key: randomKey(), text: para, marks: [] }],
    }));
}

function normalizeSlide(slide = {}) {
  return {
    _type: "heroSlide",
    _key: slide._key || randomKey(),
    imageUrl: slide.imageUrl ?? slide.image_url ?? undefined,
    alt: slide.alt ?? slide.heading ?? "Hero image",
    heading: slide.heading ?? "",
    accent: slide.accent ?? "",
    subtext: slide.subtext ?? slide.sub ?? "",
    ctaLabel: slide.ctaLabel ?? slide.cta_label ?? "Shop Now",
    ctaLink: slide.ctaLink ?? slide.cta_link ?? "/store",
  };
}

async function ensureSettingsDoc() {
  await sanityMutate(
    [{ createIfNotExists: { _id: SETTINGS_ID, _type: "siteSettings" } }],
    { returnDocuments: false }
  );
}

async function getSettings() {
  return sanityQuery(`*[_id == $id][0]`, { id: SETTINGS_ID });
}

async function makeCoverImage(url) {
  const asset = await sanityUploadImageFromUrl(url, "cover");
  return { _type: "image", asset: { _type: "reference", _ref: asset._id } };
}

// The storefront uses Next.js <Image>, which only optimizes images from the
// site's own origin or whitelisted remote hosts (cdn.sanity.io is whitelisted).
// So if a slide points at an arbitrary EXTERNAL http(s) URL, upload it to Sanity
// and reference the asset (renders reliably). Relative paths (/images/...) and
// already-hosted Sanity CDN urls are left as-is.
async function prepareSlideImage(slide) {
  const url = slide.imageUrl;
  const isExternal = typeof url === "string" && /^https?:\/\//i.test(url);
  const isSanityCdn = typeof url === "string" && /(^|\/\/)cdn\.sanity\.io\//i.test(url);
  if (isExternal && !isSanityCdn) {
    try {
      const asset = await sanityUploadImageFromUrl(url, "hero-slide");
      // Use the uploaded Sanity asset and drop the raw imageUrl so the Studio's
      // URL field isn't left holding a value (and the frontend uses the asset).
      return { ...slide, imageUrl: undefined, image: { _type: "image", asset: { _type: "reference", _ref: asset._id } } };
    } catch {
      // Fall back to the raw URL if upload fails; better than dropping the slide.
      return slide;
    }
  }
  return slide;
}

export const sanityTools = [
  {
    name: "get_site_content",
    description:
      "Get the current storefront content managed in Sanity: site settings (announcement, social links, featured collections, SEO) AND the homepage hero carousel slides. Call this first before editing frontend content.",
    inputSchema: { type: "object", properties: {} },
    handler: async () => {
      const s = (await getSettings()) || {};
      return ok({
        configured: sanityConfig,
        siteSettings: {
          announcement: s.announcement ?? null,
          featuredCollections: s.featuredCollections ?? [],
          socialLinks: s.socialLinks ?? {},
          footerTagline: s.footerTagline ?? null,
          seoTitle: s.seoTitle ?? null,
          seoDescription: s.seoDescription ?? null,
        },
        heroCarousel: (s.heroSlides || []).map((sl, i) => ({ index: i, ...sl })),
        note: "Hero slides render as the rotating homepage carousel. imageUrl is a public image URL.",
      });
    },
  },
  {
    name: "update_site_settings",
    description:
      "Update storefront site settings in Sanity. Only include fields you want to change. socialLinks is an object with instagram/facebook/twitter/tiktok/whatsapp URLs. featuredCollections is an array of Medusa collection handles shown on the homepage.",
    inputSchema: {
      type: "object",
      additionalProperties: true,
      properties: {
        announcement: { type: "string", description: "Top announcement banner text. Empty string hides it." },
        featuredCollections: { type: "array", items: { type: "string" } },
        socialLinks: { type: "object" },
        footerTagline: { type: "string" },
        seoTitle: { type: "string" },
        seoDescription: { type: "string" },
      },
    },
    handler: async (args) => {
      await ensureSettingsDoc();
      const set = {};
      for (const k of ["announcement", "featuredCollections", "socialLinks", "footerTagline", "seoTitle", "seoDescription"]) {
        if (args[k] !== undefined) set[k] = args[k];
      }
      if (!Object.keys(set).length) return fail("No settings fields provided.");
      const res = await sanityMutate([{ patch: { id: SETTINGS_ID, set } }]);
      return ok({ updated: Object.keys(set), result: res.results || res });
    },
  },

  // ---- Hero carousel ------------------------------------------------------
  {
    name: "set_hero_carousel",
    description:
      "Replace the ENTIRE homepage hero carousel with the provided slides (in order). Each slide: { imageUrl, heading, accent?, subtext?, ctaLabel?, ctaLink?, alt? }. imageUrl should be a public image URL. Use this to rebuild the carousel; use add/update/remove tools for single-slide edits.",
    inputSchema: {
      type: "object",
      properties: {
        slides: {
          type: "array",
          description: "Ordered list of slides.",
          items: {
            type: "object",
            properties: {
              imageUrl: { type: "string" },
              heading: { type: "string" },
              accent: { type: "string", description: "Highlighted second line of the heading." },
              subtext: { type: "string" },
              ctaLabel: { type: "string" },
              ctaLink: { type: "string" },
              alt: { type: "string" },
            },
          },
        },
      },
      required: ["slides"],
    },
    handler: async ({ slides }) => {
      await ensureSettingsDoc();
      const heroSlides = await Promise.all((slides || []).map((s) => prepareSlideImage(normalizeSlide(s))));
      const res = await sanityMutate([{ patch: { id: SETTINGS_ID, set: { heroSlides } } }]);
      return ok({ slideCount: heroSlides.length, result: res.results || res });
    },
  },
  {
    name: "add_hero_slide",
    description: "Append one slide to the homepage hero carousel.",
    inputSchema: {
      type: "object",
      properties: {
        imageUrl: { type: "string" },
        heading: { type: "string" },
        accent: { type: "string" },
        subtext: { type: "string" },
        ctaLabel: { type: "string" },
        ctaLink: { type: "string" },
        alt: { type: "string" },
      },
      required: ["imageUrl", "heading"],
    },
    handler: async (args) => {
      await ensureSettingsDoc();
      const slide = await prepareSlideImage(normalizeSlide(args));
      // setIfMissing makes the first append safe when heroSlides doesn't exist yet.
      const res = await sanityMutate([
        { patch: { id: SETTINGS_ID, setIfMissing: { heroSlides: [] }, insert: { after: "heroSlides[-1]", items: [slide] } } },
      ]);
      return ok({ added: slide, result: res.results || res });
    },
  },
  {
    name: "update_hero_slide",
    description: "Update one hero slide by its index (0-based) or _key. Only include the fields you want to change.",
    inputSchema: {
      type: "object",
      properties: {
        index: { type: "number", description: "0-based position of the slide." },
        key: { type: "string", description: "The slide's _key (alternative to index)." },
        imageUrl: { type: "string" },
        heading: { type: "string" },
        accent: { type: "string" },
        subtext: { type: "string" },
        ctaLabel: { type: "string" },
        ctaLink: { type: "string" },
        alt: { type: "string" },
      },
    },
    handler: async ({ index, key, ...fields }) => {
      const s = (await getSettings()) || {};
      const slides = s.heroSlides || [];
      let i = typeof index === "number" ? index : slides.findIndex((sl) => sl._key === key);
      if (i < 0 || i >= slides.length) return fail(`No hero slide at index/key (have ${slides.length} slides).`);
      const set = {};
      // If a new external image URL is given, host it on Sanity so it renders.
      if (fields.imageUrl !== undefined) {
        const prepared = await prepareSlideImage({ imageUrl: fields.imageUrl });
        if (prepared.image) {
          set[`heroSlides[${i}].image`] = prepared.image;
        } else {
          set[`heroSlides[${i}].imageUrl`] = fields.imageUrl;
        }
        delete fields.imageUrl;
      }
      for (const k of ["heading", "accent", "subtext", "ctaLabel", "ctaLink", "alt"]) {
        if (fields[k] !== undefined) set[`heroSlides[${i}].${k}`] = fields[k];
      }
      if (!Object.keys(set).length) return fail("No fields to update.");
      const res = await sanityMutate([{ patch: { id: SETTINGS_ID, set } }]);
      return ok({ updatedIndex: i, fields: Object.keys(fields), result: res.results || res });
    },
  },
  {
    name: "remove_hero_slide",
    description: "Remove one hero slide by index (0-based) or _key.",
    inputSchema: {
      type: "object",
      properties: {
        index: { type: "number" },
        key: { type: "string" },
      },
    },
    handler: async ({ index, key }) => {
      const s = (await getSettings()) || {};
      const slides = s.heroSlides || [];
      let selector;
      if (typeof index === "number") {
        if (index < 0 || index >= slides.length) return fail(`No slide at index ${index}.`);
        selector = `heroSlides[${index}]`;
      } else if (key) {
        selector = `heroSlides[_key=="${key}"]`;
      } else {
        return fail("Provide index or key.");
      }
      const res = await sanityMutate([{ patch: { id: SETTINGS_ID, unset: [selector] } }]);
      return ok({ removed: selector, result: res.results || res });
    },
  },

  // ---- Blog ---------------------------------------------------------------
  {
    name: "list_blog_posts",
    description: "List blog posts (newest first). Includes drafts (no publishedAt) too.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number" },
        offset: { type: "number" },
      },
    },
    handler: async ({ limit = 20, offset = 0 }) => {
      const posts = await sanityQuery(
        `*[_type == "blogPost"] | order(coalesce(publishedAt, _createdAt) desc)[$from...$to]{
          _id, title, "slug": slug.current, excerpt, author, tags, publishedAt, readingTime
        }`,
        { from: offset, to: offset + limit }
      );
      return ok({ count: posts.length, posts });
    },
  },
  {
    name: "get_blog_post",
    description: "Get one blog post by _id or slug, including full body content.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, slug: { type: "string" } },
    },
    handler: async ({ id, slug }) => {
      if (!id && !slug) return fail("Provide id or slug.");
      const post = await sanityQuery(
        `*[_type == "blogPost" && (_id == $id || slug.current == $slug)][0]{
          ..., "coverImageUrl": coverImage.asset->url
        }`,
        { id: id || "", slug: slug || "" }
      );
      return post ? ok(post) : fail("Blog post not found.");
    },
  },
  {
    name: "create_blog_post",
    description:
      "Create a blog post. 'body' can be plain text (paragraphs separated by blank lines) — it's converted to rich text. Provide cover_image_url to set a cover image (uploaded to Sanity). Set publish=true to publish immediately (sets publishedAt to now); otherwise it's a draft.",
    inputSchema: {
      type: "object",
      additionalProperties: true,
      properties: {
        title: { type: "string" },
        slug: { type: "string", description: "URL slug; generated from title if omitted." },
        excerpt: { type: "string" },
        body: { type: "string", description: "Article text (plain text ok) or Portable Text array." },
        cover_image_url: { type: "string" },
        author: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        readingTime: { type: "number" },
        seoTitle: { type: "string" },
        seoDescription: { type: "string" },
        relatedProductIds: { type: "array", items: { type: "string" } },
        publish: { type: "boolean" },
      },
      required: ["title"],
    },
    handler: async (args) => {
      const slug = slugify(args.slug || args.title);
      const doc = {
        _id: `blog.${slug || randomKey()}`,
        _type: "blogPost",
        title: args.title,
        slug: { _type: "slug", current: slug },
        excerpt: args.excerpt ?? undefined,
        content: toPortableText(args.body),
        author: args.author ?? "TimeLib Editorial Team",
        tags: args.tags ?? [],
        readingTime: args.readingTime ?? 5,
        seoTitle: args.seoTitle ?? undefined,
        seoDescription: args.seoDescription ?? undefined,
        relatedProductIds: args.relatedProductIds ?? undefined,
        publishedAt: args.publish ? new Date().toISOString() : undefined,
      };
      if (args.cover_image_url) doc.coverImage = await makeCoverImage(args.cover_image_url);
      const res = await sanityMutate([{ createOrReplace: doc }]);
      return ok({ created: doc._id, slug, published: Boolean(args.publish), result: res.results || res });
    },
  },
  {
    name: "update_blog_post",
    description:
      "Update a blog post by _id or slug. Only include fields to change. Pass publish=true to publish a draft (or publish=false to unpublish). Provide cover_image_url to replace the cover image.",
    inputSchema: {
      type: "object",
      additionalProperties: true,
      properties: {
        id: { type: "string" },
        slug: { type: "string" },
        title: { type: "string" },
        excerpt: { type: "string" },
        body: { type: "string" },
        cover_image_url: { type: "string" },
        author: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        readingTime: { type: "number" },
        seoTitle: { type: "string" },
        seoDescription: { type: "string" },
        relatedProductIds: { type: "array", items: { type: "string" } },
        publish: { type: "boolean" },
      },
    },
    handler: async (args) => {
      const existing = await sanityQuery(
        `*[_type == "blogPost" && (_id == $id || slug.current == $slug)][0]{ _id }`,
        { id: args.id || "", slug: args.slug || "" }
      );
      if (!existing?._id) return fail("Blog post not found.");
      const set = {};
      if (args.title !== undefined) set.title = args.title;
      if (args.excerpt !== undefined) set.excerpt = args.excerpt;
      if (args.body !== undefined) set.content = toPortableText(args.body);
      if (args.author !== undefined) set.author = args.author;
      if (args.tags !== undefined) set.tags = args.tags;
      if (args.readingTime !== undefined) set.readingTime = args.readingTime;
      if (args.seoTitle !== undefined) set.seoTitle = args.seoTitle;
      if (args.seoDescription !== undefined) set.seoDescription = args.seoDescription;
      if (args.relatedProductIds !== undefined) set.relatedProductIds = args.relatedProductIds;
      if (args.publish === true) set.publishedAt = new Date().toISOString();
      if (args.cover_image_url) set.coverImage = await makeCoverImage(args.cover_image_url);

      const mutations = [];
      const unset = args.publish === false ? ["publishedAt"] : [];
      if (Object.keys(set).length) mutations.push({ patch: { id: existing._id, set } });
      if (unset.length) mutations.push({ patch: { id: existing._id, unset } });
      if (!mutations.length) return fail("No fields to update.");
      const res = await sanityMutate(mutations);
      return ok({ updated: existing._id, fields: Object.keys(set), result: res.results || res });
    },
  },
  {
    name: "delete_blog_post",
    description: "Delete a blog post by _id or slug. Permanent — confirm with the user first.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, slug: { type: "string" } },
    },
    handler: async ({ id, slug }) => {
      const existing = await sanityQuery(
        `*[_type == "blogPost" && (_id == $id || slug.current == $slug)][0]{ _id }`,
        { id: id || "", slug: slug || "" }
      );
      if (!existing?._id) return fail("Blog post not found.");
      const res = await sanityMutate([{ delete: { id: existing._id } }]);
      return ok({ deleted: existing._id, result: res.results || res });
    },
  },

  // ---- Assets -------------------------------------------------------------
  {
    name: "sanity_upload_image",
    description:
      "Upload an image to Sanity from a public URL and get back its CDN URL + asset id. Useful to host an image on Sanity for use in slides or blog posts.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string" },
        filename: { type: "string" },
      },
      required: ["url"],
    },
    handler: async ({ url, filename }) => {
      const asset = await sanityUploadImageFromUrl(url, filename);
      return ok({ assetId: asset._id, url: asset.url });
    },
  },
];
