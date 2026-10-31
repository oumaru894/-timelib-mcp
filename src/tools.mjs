// Tool definitions shared by the stdio (local) and HTTP (hosted) servers.
import { medusa } from "./medusa-client.mjs";
import { rehostEntries, uploadEntry, dedupeUrls, describeEntry } from "./image-utils.mjs";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
export const ok = (data) => ({
  content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
});
export const fail = (message) => ({
  content: [{ type: "text", text: `ERROR: ${message}` }],
  isError: true,
});

// Shared, strict-JSON-Schema-safe shape for an image input. No oneOf/anyOf;
// every field has a concrete type so strict clients (e.g. Gemini) accept it.
// A plain URL string is also accepted at runtime and coerced to { url }.
const imageItemSchema = {
  type: "object",
  description:
    "An image. Use { url } for a public image URL, or { base64, filename? } " +
    "for raw image bytes when you have a photo but no URL. External URLs are " +
    "re-hosted to the store bucket automatically. A plain URL string also works.",
  properties: {
    url: { type: "string", description: "Public image URL (http/https)." },
    base64: {
      type: "string",
      description:
        "Base64-encoded image data; a 'data:image/...;base64,' prefix is optional. " +
        "Use this when you were given a photo/attachment instead of a URL.",
    },
    filename: { type: "string", description: "Optional filename, e.g. 'front.jpg'." },
  },
};

const imagesArraySchema = {
  type: "array",
  description:
    "Images to attach. Each item is { url } or { base64, filename? } (plain URL " +
    "strings also accepted). External URLs and base64 are uploaded to the store bucket.",
  items: imageItemSchema,
};

// Lift any `_image_warnings` collected during rehosting into the tool result so
// failures are reported to the user instead of silently dropped.
const withWarnings = (result, warnings) =>
  warnings.length ? { ...result, _image_warnings: warnings } : result;

const paging = {
  limit: { type: "number", description: "Max results (default 20)." },
  offset: { type: "number", description: "Results to skip (pagination)." },
  fields: {
    type: "string",
    description:
      "Comma-separated field selection, e.g. 'id,title,status,*variants'. Use to keep responses small.",
  },
};

// ---------------------------------------------------------------------------
// Tool definitions: { name, description, inputSchema, handler }
// ---------------------------------------------------------------------------
export const tools = [
  // ---- Orientation -------------------------------------------------------
  {
    name: "get_store_context",
    description:
      "Return store defaults an agent needs BEFORE creating products: regions & their currency codes, sales channels, stock locations, and price preferences. Call this first when unsure about currency_code / sales_channel_id / location_id.",
    inputSchema: { type: "object", properties: {} },
    handler: async () => {
      const [regions, channels, locations, currencies] = await Promise.all([
        medusa("GET", "/admin/regions", {
          query: { fields: "id,name,currency_code,*countries", limit: 50 },
        }),
        medusa("GET", "/admin/sales-channels", {
          query: { fields: "id,name,is_disabled", limit: 50 },
        }),
        medusa("GET", "/admin/stock-locations", {
          query: { fields: "id,name", limit: 50 },
        }).catch(() => ({ stock_locations: [] })),
        medusa("GET", "/admin/store", { query: { fields: "id,name,*supported_currencies" } }).catch(
          () => ({})
        ),
      ]);
      return ok({
        regions: regions.regions,
        sales_channels: channels.sales_channels,
        stock_locations: locations.stock_locations,
        store: currencies.store,
        note: "In Medusa v2, price 'amount' is the major currency unit (e.g. 25 = $25.00, not cents).",
      });
    },
  },

  // ---- Products ----------------------------------------------------------
  {
    name: "list_products",
    description:
      "List/search products. Supports free-text 'q', status filter, and filtering by collection/category/tag/type id.",
    inputSchema: {
      type: "object",
      properties: {
        q: { type: "string", description: "Free-text search over title, handle, etc." },
        status: {
          type: "string",
          enum: ["draft", "proposed", "published", "rejected"],
          description: "Filter by product status.",
        },
        collection_id: { type: "string" },
        category_id: { type: "string" },
        tag_id: { type: "string" },
        type_id: { type: "string" },
        ...paging,
      },
    },
    handler: async (args) => {
      const { limit = 20, ...rest } = args;
      return ok(await medusa("GET", "/admin/products", { query: { limit, ...rest } }));
    },
  },
  {
    name: "get_product",
    description: "Get a single product by id, including variants, options, prices, images and tags.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Product id (prod_...)." },
        fields: paging.fields,
      },
      required: ["id"],
    },
    handler: async ({ id, fields }) =>
      ok(
        await medusa("GET", `/admin/products/${id}`, {
          query: {
            fields:
              fields ||
              "*variants,*variants.prices,*options,*options.values,*images,*tags,*categories,*collection,*sales_channels",
          },
        })
      ),
  },
  {
    name: "create_product",
    description:
      "Create a product. Provide options (e.g. Size/Color) and variants that reference those options. " +
      "Variant prices use major currency units (25 = $25.00). " +
      "IMAGES: pass `images` as an array of { url } or { base64, filename? } (plain URL strings also work). " +
      "If you were given photos/attachments and have no public URL, pass them as { base64 } — do NOT skip them. " +
      "External URLs are downloaded and re-hosted to the store bucket automatically; `thumbnail` defaults to the first image. " +
      "Set status 'published' to make it live, or 'draft' to stage it. " +
      "Example variant: { title:'Medium', sku:'TL-M', options:{ Size:'M' }, prices:[{ amount:25, currency_code:'usd' }], manage_inventory:true }.",
    inputSchema: {
      type: "object",
      additionalProperties: true,
      properties: {
        title: { type: "string" },
        subtitle: { type: "string" },
        description: { type: "string" },
        handle: { type: "string", description: "URL slug; auto-generated from title if omitted." },
        status: {
          type: "string",
          enum: ["draft", "proposed", "published", "rejected"],
          description: "Defaults to 'draft'.",
        },
        thumbnail: {
          type: "string",
          description:
            "Main thumbnail: a public image URL, or base64 image data. " +
            "Re-hosted to the bucket if external. Defaults to the first image when omitted.",
        },
        images: imagesArraySchema,
        options: {
          type: "array",
          description: "e.g. [{ title:'Size', values:['S','M','L'] }].",
          items: { type: "object" },
        },
        variants: {
          type: "array",
          description:
            "Each: { title, sku?, options:{OptionTitle:'value'}, prices:[{amount,currency_code}], manage_inventory? }.",
          items: { type: "object" },
        },
        collection_id: { type: "string" },
        category_ids: {
          type: "array",
          items: { type: "string" },
          description: "Category ids to attach.",
        },
        tags: {
          type: "array",
          description: "Array of { value } or { id } tag objects.",
          items: {},
        },
        type_id: { type: "string" },
        sales_channel_ids: {
          type: "array",
          items: { type: "string" },
          description: "Sales channel ids the product is available in.",
        },
        weight: { type: "number" },
        length: { type: "number" },
        height: { type: "number" },
        width: { type: "number" },
        material: { type: "string" },
        discountable: { type: "boolean" },
      },
      required: ["title"],
    },
    handler: async (args) => {
      const body = { status: "draft", ...args };
      const warnings = [];

      // Re-host images (URLs + base64) to the store bucket before create.
      if (body.images !== undefined) {
        const { urls, failed } = await rehostEntries(body.images);
        body.images = urls.map((url) => ({ url }));
        for (const f of failed) warnings.push(`image ${f.input}: ${f.error}`);
      }

      // Re-host an explicit thumbnail; drop (and warn) if it fails.
      if (body.thumbnail !== undefined && body.thumbnail !== null && body.thumbnail !== "") {
        const { urls, failed } = await rehostEntries([body.thumbnail]);
        if (urls[0]) body.thumbnail = urls[0];
        else {
          delete body.thumbnail;
          if (failed[0]) warnings.push(`thumbnail ${failed[0].input}: ${failed[0].error}`);
        }
      }

      // Default thumbnail to the first successfully hosted image.
      if (!body.thumbnail && Array.isArray(body.images) && body.images[0]?.url) {
        body.thumbnail = body.images[0].url;
      }

      if (Array.isArray(body.category_ids)) {
        body.categories = body.category_ids.map((id) => ({ id }));
        delete body.category_ids;
      }
      if (Array.isArray(body.sales_channel_ids)) {
        body.sales_channels = body.sales_channel_ids.map((id) => ({ id }));
        delete body.sales_channel_ids;
      }
      const result = await medusa("POST", "/admin/products", { body });
      return ok(withWarnings(result, warnings));
    },
  },
  {
    name: "update_product",
    description:
      "Update fields on an existing product (title, description, status, thumbnail, collection_id, etc.). " +
      "Only include fields you want to change. To publish: set status='published'. " +
      "IMAGES: pass `images` as { url } or { base64, filename? } items (plain URL strings also work); " +
      "external URLs and base64 are re-hosted to the store bucket. By default new images are APPENDED to the " +
      "product's existing images (image_mode='append'); set image_mode='replace' to overwrite the whole list. " +
      "To upload photos you were given, pass them as { base64 } here or use add_product_images.",
    inputSchema: {
      type: "object",
      additionalProperties: true,
      properties: {
        id: { type: "string" },
        title: { type: "string" },
        subtitle: { type: "string" },
        description: { type: "string" },
        handle: { type: "string" },
        status: { type: "string", enum: ["draft", "proposed", "published", "rejected"] },
        thumbnail: {
          type: "string",
          description: "Public image URL or base64 image data; re-hosted if external.",
        },
        images: imagesArraySchema,
        image_mode: {
          type: "string",
          enum: ["append", "replace"],
          description:
            "How `images` is applied. 'append' (default) keeps existing images and adds the new ones; " +
            "'replace' overwrites the entire image list.",
        },
        collection_id: { type: "string" },
      },
      required: ["id"],
    },
    handler: async ({ id, image_mode = "append", ...body }) => {
      const warnings = [];

      if (body.images !== undefined) {
        const { urls, failed } = await rehostEntries(body.images);
        for (const f of failed) warnings.push(`image ${f.input}: ${f.error}`);

        let finalUrls = urls;
        if (image_mode === "append") {
          // POST /admin/products/:id replaces the image list, so fetch the
          // current images and send old + new together.
          const existing = await medusa("GET", `/admin/products/${id}`, {
            query: { fields: "id,*images" },
          });
          const current = (existing.product?.images || [])
            .map((im) => im.url)
            .filter(Boolean);
          finalUrls = [...current, ...urls];
        }
        body.images = dedupeUrls(finalUrls).map((url) => ({ url }));
      }

      if (body.thumbnail !== undefined && body.thumbnail !== null && body.thumbnail !== "") {
        const { urls, failed } = await rehostEntries([body.thumbnail]);
        if (urls[0]) body.thumbnail = urls[0];
        else {
          delete body.thumbnail;
          if (failed[0]) warnings.push(`thumbnail ${failed[0].input}: ${failed[0].error}`);
        }
      }

      const result = await medusa("POST", `/admin/products/${id}`, { body });
      return ok(withWarnings(result, warnings));
    },
  },
  {
    name: "delete_product",
    description: "Delete a product by id. This is permanent — confirm with the user first.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
    handler: async ({ id }) => ok(await medusa("DELETE", `/admin/products/${id}`)),
  },

  // ---- Product images ----------------------------------------------------
  {
    name: "upload_product_image",
    description:
      "Upload one or more images into the store's file bucket and get back their { id, url }. " +
      "CALL THIS (or pass base64 to create_product/update_product) whenever you were given photos or " +
      "attachments and have no public URL — never skip images because you lack a URL. " +
      "Provide `url` (a public image URL to fetch), `base64` (raw image data, 'data:...;base64,' prefix optional), " +
      "or `images` (several of either at once). Accepts JPEG, PNG, WEBP up to the size limit. " +
      "Uploads go through Medusa's file module, so any watermark/file provider still applies. " +
      "The returned url is the one to put in a product's images/thumbnail.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        url: { type: "string", description: "Public image URL to download and upload." },
        base64: {
          type: "string",
          description: "Base64 image data (data: prefix optional). Use for attached photos.",
        },
        filename: { type: "string", description: "Optional filename for a single url/base64 upload." },
        images: imagesArraySchema,
      },
    },
    handler: async ({ url, base64, filename, images }) => {
      const entries = [];
      if (Array.isArray(images)) entries.push(...images);
      if (url) entries.push({ url, filename });
      if (base64) entries.push({ base64, filename });
      if (entries.length === 0) {
        return fail("Provide `url`, `base64`, or `images` to upload.");
      }

      const uploaded = [];
      const failed = [];
      for (const entry of entries) {
        try {
          uploaded.push(await uploadEntry(entry));
        } catch (e) {
          failed.push({ input: describeEntry(entry), error: e.message });
        }
      }

      if (uploaded.length === 0) {
        return fail(
          `All uploads failed: ${failed.map((f) => `${f.input} (${f.error})`).join("; ")}`
        );
      }
      // Single clean input, single success -> return the bare { id, url }.
      if (entries.length === 1 && failed.length === 0) return ok(uploaded[0]);
      return ok({ uploaded, failed });
    },
  },
  {
    name: "add_product_images",
    description:
      "Upload images (public URLs or base64) and APPEND them to an existing product. " +
      "Convenience wrapper over upload_product_image + update_product. " +
      "Existing images are preserved. Optionally set the first new image as the thumbnail.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        product_id: { type: "string", description: "Target product id (prod_...)." },
        images: imagesArraySchema,
        set_thumbnail: {
          type: "boolean",
          description: "If true, set the first newly uploaded image as the product thumbnail.",
        },
      },
      required: ["product_id", "images"],
    },
    handler: async ({ product_id, images, set_thumbnail = false }) => {
      const { urls, failed } = await rehostEntries(images);
      if (urls.length === 0) {
        return fail(
          `No images could be uploaded: ${failed
            .map((f) => `${f.input} (${f.error})`)
            .join("; ")}`
        );
      }

      const existing = await medusa("GET", `/admin/products/${product_id}`, {
        query: { fields: "id,*images" },
      });
      const current = (existing.product?.images || []).map((im) => im.url).filter(Boolean);
      const body = { images: dedupeUrls([...current, ...urls]).map((url) => ({ url })) };
      if (set_thumbnail && urls[0]) body.thumbnail = urls[0];

      const result = await medusa("POST", `/admin/products/${product_id}`, { body });
      const warnings = failed.map((f) => `image ${f.input}: ${f.error}`);
      return ok(withWarnings({ ...result, uploaded: urls }, warnings));
    },
  },

  // ---- Variants ----------------------------------------------------------
  {
    name: "create_variant",
    description:
      "Add a variant to an existing product. Provide options map + prices. e.g. options:{ Size:'XL' }, prices:[{amount:30,currency_code:'usd'}].",
    inputSchema: {
      type: "object",
      additionalProperties: true,
      properties: {
        product_id: { type: "string" },
        title: { type: "string" },
        sku: { type: "string" },
        options: { type: "object", description: "Map of option title -> value." },
        prices: { type: "array", items: { type: "object" } },
        manage_inventory: { type: "boolean" },
      },
      required: ["product_id", "title"],
    },
    handler: async ({ product_id, ...body }) =>
      ok(await medusa("POST", `/admin/products/${product_id}/variants`, { body })),
  },
  {
    name: "update_variant",
    description: "Update a variant (title, sku, prices, manage_inventory, options).",
    inputSchema: {
      type: "object",
      additionalProperties: true,
      properties: {
        product_id: { type: "string" },
        variant_id: { type: "string" },
        title: { type: "string" },
        sku: { type: "string" },
        prices: { type: "array", items: { type: "object" } },
        manage_inventory: { type: "boolean" },
      },
      required: ["product_id", "variant_id"],
    },
    handler: async ({ product_id, variant_id, ...body }) =>
      ok(await medusa("POST", `/admin/products/${product_id}/variants/${variant_id}`, { body })),
  },
  {
    name: "delete_variant",
    description: "Delete a variant from a product.",
    inputSchema: {
      type: "object",
      properties: {
        product_id: { type: "string" },
        variant_id: { type: "string" },
      },
      required: ["product_id", "variant_id"],
    },
    handler: async ({ product_id, variant_id }) =>
      ok(await medusa("DELETE", `/admin/products/${product_id}/variants/${variant_id}`)),
  },

  // ---- Inventory ---------------------------------------------------------
  {
    name: "list_inventory_items",
    description: "List inventory items (optionally search by sku/title with 'q').",
    inputSchema: {
      type: "object",
      properties: { q: { type: "string" }, ...paging },
    },
    handler: async (args) => {
      const { limit = 20, ...rest } = args;
      return ok(
        await medusa("GET", "/admin/inventory-items", {
          query: { limit, fields: "id,sku,title,*location_levels", ...rest },
        })
      );
    },
  },
  {
    name: "set_inventory_level",
    description:
      "Set the stocked quantity for an inventory item at a stock location. Use list_inventory_items to find inventory_item_id and get_store_context for location_id.",
    inputSchema: {
      type: "object",
      properties: {
        inventory_item_id: { type: "string" },
        location_id: { type: "string" },
        stocked_quantity: { type: "number" },
      },
      required: ["inventory_item_id", "location_id", "stocked_quantity"],
    },
    handler: async ({ inventory_item_id, location_id, stocked_quantity }) => {
      try {
        return ok(
          await medusa(
            "POST",
            `/admin/inventory-items/${inventory_item_id}/location-levels/${location_id}`,
            { body: { stocked_quantity } }
          )
        );
      } catch (e) {
        if (e.status === 404) {
          return ok(
            await medusa("POST", `/admin/inventory-items/${inventory_item_id}/location-levels`, {
              body: { location_id, stocked_quantity },
            })
          );
        }
        throw e;
      }
    },
  },

  // ---- Collections / Categories / Tags -----------------------------------
  {
    name: "list_collections",
    description: "List product collections.",
    inputSchema: { type: "object", properties: { q: { type: "string" }, ...paging } },
    handler: async (args) => {
      const { limit = 50, ...rest } = args;
      return ok(await medusa("GET", "/admin/collections", { query: { limit, ...rest } }));
    },
  },
  {
    name: "create_collection",
    description: "Create a product collection.",
    inputSchema: {
      type: "object",
      additionalProperties: true,
      properties: { title: { type: "string" }, handle: { type: "string" } },
      required: ["title"],
    },
    handler: async (body) => ok(await medusa("POST", "/admin/collections", { body })),
  },
  {
    name: "list_categories",
    description: "List product categories.",
    inputSchema: { type: "object", properties: { q: { type: "string" }, ...paging } },
    handler: async (args) => {
      const { limit = 50, ...rest } = args;
      return ok(await medusa("GET", "/admin/product-categories", { query: { limit, ...rest } }));
    },
  },
  {
    name: "create_category",
    description: "Create a product category.",
    inputSchema: {
      type: "object",
      additionalProperties: true,
      properties: {
        name: { type: "string" },
        handle: { type: "string" },
        parent_category_id: { type: "string" },
        is_active: { type: "boolean" },
      },
      required: ["name"],
    },
    handler: async (body) => ok(await medusa("POST", "/admin/product-categories", { body })),
  },
  {
    name: "list_product_tags",
    description: "List product tags.",
    inputSchema: { type: "object", properties: { q: { type: "string" }, ...paging } },
    handler: async (args) => {
      const { limit = 100, ...rest } = args;
      return ok(await medusa("GET", "/admin/product-tags", { query: { limit, ...rest } }));
    },
  },
  {
    name: "list_product_types",
    description: "List product types.",
    inputSchema: { type: "object", properties: { q: { type: "string" }, ...paging } },
    handler: async (args) => {
      const { limit = 100, ...rest } = args;
      return ok(await medusa("GET", "/admin/product-types", { query: { limit, ...rest } }));
    },
  },

  // ---- Orders / Customers ------------------------------------------------
  {
    name: "list_orders",
    description: "List recent orders. Supports 'q' free-text and paging.",
    inputSchema: { type: "object", properties: { q: { type: "string" }, ...paging } },
    handler: async (args) => {
      const { limit = 20, ...rest } = args;
      return ok(
        await medusa("GET", "/admin/orders", {
          query: {
            limit,
            fields: "id,display_id,status,email,total,currency_code,created_at",
            ...rest,
          },
        })
      );
    },
  },
  {
    name: "get_order",
    description: "Get full details of one order by id.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
    handler: async ({ id }) => ok(await medusa("GET", `/admin/orders/${id}`)),
  },
  {
    name: "list_customers",
    description: "List/search customers.",
    inputSchema: { type: "object", properties: { q: { type: "string" }, ...paging } },
    handler: async (args) => {
      const { limit = 20, ...rest } = args;
      return ok(await medusa("GET", "/admin/customers", { query: { limit, ...rest } }));
    },
  },

  // ---- Generic escape hatch ---------------------------------------------
  {
    name: "medusa_admin_request",
    description:
      "Low-level escape hatch: call ANY Medusa Admin API endpoint directly. Use for anything the curated tools don't cover (fulfillments, price lists, promotions, refunds, uploads, etc.). " +
      "path must start with /admin. Be careful with POST/DELETE — confirm destructive actions with the user first.",
    inputSchema: {
      type: "object",
      properties: {
        method: { type: "string", enum: ["GET", "POST", "PUT", "DELETE"] },
        path: { type: "string", description: "e.g. /admin/price-lists" },
        query: { type: "object", description: "Query params object." },
        body: { type: "object", description: "JSON request body." },
      },
      required: ["method", "path"],
    },
    handler: async ({ method, path, query, body }) => {
      if (!path.startsWith("/admin")) {
        return fail("path must start with /admin");
      }
      return ok(await medusa(method, path, { query, body }));
    },
  },
];
