// Tool definitions shared by the stdio (local) and HTTP (hosted) servers.
import { medusa } from "./medusa-client.mjs";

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
      "Variant prices use major currency units (25 = $25.00). Images are passed as an array of public URLs. " +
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
        thumbnail: { type: "string", description: "Public image URL for the main thumbnail." },
        images: {
          type: "array",
          description: "Array of image objects: [{ url }] or array of URL strings.",
          items: {},
        },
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
      if (Array.isArray(body.images)) {
        body.images = body.images.map((im) => (typeof im === "string" ? { url: im } : im));
      }
      if (Array.isArray(body.category_ids)) {
        body.categories = body.category_ids.map((id) => ({ id }));
        delete body.category_ids;
      }
      if (Array.isArray(body.sales_channel_ids)) {
        body.sales_channels = body.sales_channel_ids.map((id) => ({ id }));
        delete body.sales_channel_ids;
      }
      return ok(await medusa("POST", "/admin/products", { body }));
    },
  },
  {
    name: "update_product",
    description:
      "Update fields on an existing product (title, description, status, thumbnail, collection_id, etc.). Only include fields you want to change. To publish: set status='published'.",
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
        thumbnail: { type: "string" },
        collection_id: { type: "string" },
      },
      required: ["id"],
    },
    handler: async ({ id, ...body }) =>
      ok(await medusa("POST", `/admin/products/${id}`, { body })),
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
