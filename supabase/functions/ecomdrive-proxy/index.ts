import { createClient } from "npm:@supabase/supabase-js@2";
import { requireWorkerSecret } from "../_shared/workerAuth.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ECOMDRIVE_API_KEY_ENV = Deno.env.get("ECOMDRIVE_API_KEY") ?? "";

const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});

type Settings = {
  enabled: boolean;
  business_id: string;
  api_key: string;
  api_base_url: string;
  default_courier_method_id: string | null;
  default_delivery_charge: number;
  auto_push: boolean;
  auto_sync_tracking: boolean;
  retry_failed: boolean;
  sandbox_mode: boolean;
  enable_logs: boolean;
  api_timeout_ms: number;
};

async function getSettings(): Promise<Settings> {
  const { data } = await admin.from("ecomdrive_settings").select("*").eq("id", "default").maybeSingle();
  if (!data) throw new Error("EcomDrive settings not initialized");
  return data as Settings;
}

function resolveApiKey(settings: Settings): string {
  const fromDb = (settings.api_key || "").trim();
  return fromDb || ECOMDRIVE_API_KEY_ENV;
}

async function logCall(row: {
  order_id?: string | null;
  invoice_number?: string | null;
  endpoint: string;
  method?: string;
  request_payload?: unknown;
  response_body?: unknown;
  http_status?: number | null;
  success: boolean;
  error?: string | null;
  retry_attempt?: number;
}, settings: Settings) {
  if (!settings.enable_logs) return;
  try {
    await admin.from("ecomdrive_logs").insert({
      order_id: row.order_id ?? null,
      invoice_number: row.invoice_number ?? null,
      endpoint: row.endpoint,
      method: row.method ?? "POST",
      request_payload: row.request_payload ?? null,
      response_body: row.response_body ?? null,
      http_status: row.http_status ?? null,
      success: row.success,
      error: row.error ?? null,
      retry_attempt: row.retry_attempt ?? 0,
    });
  } catch (_) { /* swallow */ }
}

async function ecomFetch(
  settings: Settings,
  path: string,
  init: RequestInit & { query?: Record<string, string | number | undefined> } = {},
) {
  const base = settings.api_base_url.replace(/\/$/, "");
  const url = new URL(`${base}${path}`);
  url.searchParams.set("businessId", settings.business_id);
  for (const [k, v] of Object.entries(init.query ?? {})) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  const headers = new Headers(init.headers ?? {});
  const apiKey = resolveApiKey(settings);
  headers.set("X-API-Key", apiKey);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");

  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), settings.api_timeout_ms || 15000);
  try {
    const res = await fetch(url.toString(), { ...init, headers, signal: ctrl.signal });
    const text = await res.text();
    let parsed: any = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { raw: text }; }
    return { status: res.status, ok: res.ok, body: parsed };
  } finally {
    clearTimeout(t);
  }
}

function apiSuccess(result: { ok: boolean; body: any }) {
  return result.ok && result.body?.success !== false && !result.body?.error;
}

function apiError(result: { status?: number; body: any }) {
  return result.body?.error || result.body?.message || result.body?.raw || `HTTP ${result.status ?? 500}`;
}

function normalizeProductId(value: unknown) {
  return String(value || "").split("::")[0];
}

async function getProductLookup(items: any[]) {
  const ids = Array.from(new Set(items.map((i) => normalizeProductId(i.product_id ?? i.productId ?? i.id)).filter(Boolean)));
  if (!ids.length) return {} as Record<string, { sku?: string | null; name?: string | null }>;
  const { data } = await admin.from("products").select("id, sku, name").in("id", ids);
  return Object.fromEntries((data ?? []).map((p: any) => [p.id, { sku: p.sku, name: p.name }]));
}

const variantText = (v: any) =>
  !v ? "" : typeof v === "string" ? v : typeof v === "object" ? (v.name || v.label || Object.values(v).filter((x) => typeof x === "string").join(" / ")) : String(v);

// EcomDrive's advancePaymentSource accepts only these.
const advanceSource = (method: string) =>
  /bkash/i.test(method) ? "BKASH" : /nagad/i.test(method) ? "NAGAD" : /bank/i.test(method) ? "BANK" : "OTHER";

/** Body for POST /web-orders: the order waits in EcomDrive's Web Orders list until staff approve it. */
function buildOrderPayload(order: any, settings: Settings, productLookup: Record<string, { sku?: string | null; name?: string | null }>, courierMethodId?: string | null) {
  const items: any[] = Array.isArray(order.items) ? order.items : [];
  const products = items.map((i: any) => {
    const productId = normalizeProductId(i.product_id ?? i.productId ?? i.id);
    const product = productLookup[productId] ?? {};
    const variant = variantText(i.variant);
    return {
      sku: String(i.sku || i.product_sku || product.sku || productId || "ITEM"),
      name: [i.name || product.name || "Item", variant && `(${variant})`, i.is_free_gift && "[free gift]"].filter(Boolean).join(" "),
      quantity: Number(i.quantity ?? 1),
      price: i.is_free_gift ? 0 : Number(i.price ?? 0),
    };
  }).filter((p) => p.quantity > 0);

  const ship = order.shipping_address || {};
  const address = Array.from(new Set([ship.line1, ship.address, ship.full_address, ship.landmark, ship.area, ship.thana, ship.city, ship.district, ship.delivery_zone]
    .filter(Boolean))).join(", ") || order.customer_address;
  const phone = String(order.customer_phone || "").replace(/\D/g, "").slice(-11);
  const deliveryCharge = Number(order.shipping_cost ?? 0);
  const discount = Number(order.discount_amount ?? 0);
  const total = Number(order.total);
  const paid = order.payment_status === "paid";

  // An unpaid online payment is neither cash to collect nor an advance yet.
  if (!paid && order.payment_method !== "cod") throw new Error("Online payment is not confirmed yet. Mark the order as paid first.");
  if (!/^01\d{9}$/.test(phone)) throw new Error("Invalid customer phone number");
  if (!address) throw new Error("This order has no delivery address");
  if (!products.length) throw new Error("This order has no products");
  // EcomDrive works out the cash to collect from these numbers, so they must add up to the order total.
  const sum = products.reduce((t, p) => t + p.price * p.quantity, 0) + deliveryCharge - discount;
  if (!(Math.abs(sum - total) <= 1)) {
    throw new Error(`Order total is ${order.total} but its items, delivery and discount add up to ${sum}. Correct the order before sending it.`);
  }

  const orderNo = Number(order.order_number);
  return {
    ...(Number.isSafeInteger(orderNo) && orderNo > 0 ? { orderId: orderNo } : {}),
    customer: {
      name: String(order.customer_name || "Customer").slice(0, 100),
      phone,
      address: String(address).slice(0, 500),
      district: ship.district || ship.city || undefined,
      area: ship.thana || ship.area || undefined,
      email: order.customer_email || undefined,
    },
    products,
    paymentMethod: order.payment_method || "cod",
    courierId: courierMethodId || undefined,
    source: "WEB",
    deliveryCharge,
    discount,
    ...(paid ? { advance: Math.min(total, sum), advancePaymentSource: advanceSource(String(order.payment_method || "")) } : {}),
    note: [`Website order #${order.order_number}`, order.notes].filter(Boolean).join("\n").slice(0, 1000),
  };
}

async function markFailed(order: any, message: string, extra: Record<string, unknown> = {}) {
  const newCount = (order.ecomdrive_retry_count ?? 0) + 1;
  const backoff = [1, 5, 15, 60, 360][Math.min(newCount - 1, 4)] * 60_000;
  await admin.from("orders").update({
    ecomdrive_status: "failed",
    ecomdrive_error: message,
    ecomdrive_retry_count: newCount,
    ecomdrive_next_retry_at: new Date(Date.now() + backoff).toISOString(),
    ...extra,
  }).eq("id", order.id);
}

async function pushOrder(orderId: string, opts: { force?: boolean; courierMethodId?: string } = {}) {
  const settings = await getSettings();
  if (!settings.business_id) throw new Error("EcomDrive Business ID not configured");
  if (!resolveApiKey(settings)) throw new Error("EcomDrive API Key not set. Add it in Admin → Settings → Courier API.");

  const { data: order, error } = await admin.from("orders").select("*").eq("id", orderId).maybeSingle();
  if (error || !order) throw new Error("Order not found");
  // Never send twice, even when forced: EcomDrive would merge the items into the first order.
  if (order.ecomdrive_status === "pushed") {
    return { success: true, alreadyPushed: true, data: order.ecomdrive_response };
  }

  const methodId = opts.courierMethodId || order.ecomdrive_courier_method_id || settings.default_courier_method_id;
  const retryAttempt = order.ecomdrive_retry_count ?? 0;
  let payload: ReturnType<typeof buildOrderPayload>;
  let result: { status: number; ok: boolean; body: any };
  try {
    const productLookup = await getProductLookup(Array.isArray(order.items) ? order.items : []);
    payload = buildOrderPayload(order, settings, productLookup, methodId);
    result = await ecomFetch(settings, "/web-orders", { method: "POST", body: JSON.stringify(payload) });
  } catch (e: any) {
    const message = e?.name === "AbortError" ? "EcomDrive did not answer in time" : e?.message || String(e);
    await markFailed(order, message);
    return { success: false, error: message };
  }

  const ok = apiSuccess(result);
  await logCall({
    order_id: orderId,
    invoice_number: order.order_number,
    endpoint: "/web-orders",
    request_payload: payload,
    response_body: result.body,
    http_status: result.status,
    success: ok,
    error: ok ? null : apiError(result),
    retry_attempt: retryAttempt,
  }, settings);

  if (!ok) {
    const message = apiError(result);
    await markFailed(order, message, { ecomdrive_failed_payload: payload, ecomdrive_response: result.body });
    return { success: false, error: message, status: result.status };
  }

  const d = result.body?.data ?? {};
  const { error: saveError } = await admin.from("orders").update({
    ecomdrive_status: "pushed",
    ecomdrive_order_id: d.order?.id ?? null,
    ecomdrive_invoice_number: d.order?.invoiceNumber ?? null,
    ecomdrive_courier_name: d.order?.courier?.name ?? null,
    ecomdrive_courier_method_id: methodId ?? null,
    ecomdrive_pushed_at: new Date().toISOString(),
    ecomdrive_response: result.body,
    ecomdrive_error: null,
    ecomdrive_failed_payload: null,
    ecomdrive_next_retry_at: null,
    delivery_partner: "ecomdrive",
  }).eq("id", orderId);
  if (saveError) throw new Error(`Sent to EcomDrive, but saving that here failed: ${saveError.message}`);
  return { success: true, data: d };
}

// EcomDrive approved-order status -> Kovo order status. "Lost" is left out on purpose:
// cancelling puts the items back in stock, so staff decide about a lost parcel.
const STATUS_MAP: Record<string, string> = {
  Pending: "confirmed", Preorder: "confirmed", RTS: "shipped", Shipped: "shipped",
  Exchange: "shipped", Pending_Return: "shipped", Delivered: "delivered", Partial: "delivered",
  Returned: "cancelled", Cancelled: "cancelled", Pending_Cancel: "cancelled",
};

async function syncTracking(orderId: string) {
  const settings = await getSettings();
  const { data: order } = await admin.from("orders").select("*").eq("id", orderId).maybeSingle();
  if (!order) throw new Error("Order not found");
  if (!order.ecomdrive_order_id) throw new Error("This order has not been sent to EcomDrive");

  const result = await ecomFetch(settings, "/v1/web-orders/tracking", {
    method: "GET",
    query: { webOrderId: order.ecomdrive_order_id },
  });
  const ok = apiSuccess(result);
  // Successful checks repeat every half hour per order, so only failures are logged.
  if (!ok) {
    await logCall({
      order_id: orderId, invoice_number: order.order_number, endpoint: "/v1/web-orders/tracking", method: "GET",
      response_body: result.body, http_status: result.status, success: false, error: apiError(result),
    }, settings);
    await admin.from("orders").update({ ecomdrive_last_status_sync: new Date().toISOString() }).eq("id", orderId);
    return { success: false, error: apiError(result) };
  }

  const d = result.body?.data ?? {};
  const approved: any[] = Array.isArray(d.approvedOrders) ? d.approvedOrders : [];
  const update: Record<string, unknown> = { ecomdrive_last_status_sync: new Date().toISOString() };
  if (approved.length) {
    update.ecomdrive_invoice_number = approved.map((a) => a.invoiceNumber).filter(Boolean).join(", ");
    const courier = approved.map((a) => d.couriers?.[a.id]).find((c) => c?.uploaded);
    if (courier) {
      update.ecomdrive_courier_name = courier.courierName ?? null;
      update.ecomdrive_tracking_id = courier.trackingId ?? null;
      update.ecomdrive_rider_name = courier.riderName ?? null;
      update.ecomdrive_rider_phone = courier.riderPhone ?? null;
      update.tracking_number = courier.trackingId ?? order.tracking_number;
    }
    // One order can be split into several parcels: follow the status only when they all agree.
    const statuses = new Set(approved.map((a) => STATUS_MAP[a.statusCode]));
    const [status] = statuses;
    const backwards = status === "confirmed" && order.order_status !== "pending";
    if (statuses.size === 1 && status && !backwards && status !== order.order_status) update.order_status = status;
  }
  const { error } = await admin.from("orders").update(update).eq("id", orderId);
  if (error) throw new Error(error.message);
  return { success: true, data: d };
}

/** Scheduled every 5 minutes: send new orders, retry failed ones, refresh the status of open ones. */
async function runScheduled() {
  const settings = await getSettings();
  const { data: partner } = await admin.from("delivery_partners").select("enabled, config").eq("slug", "ecomdrive").maybeSingle();
  if (!partner?.enabled || partner.config?.connected !== true) return { success: true, skipped: "not_connected" };

  const now = Date.now();
  const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
  const DAY = 86_400_000;
  const counts = { sent: 0, failed: 0, synced: 0 };

  if (settings.auto_push) {
    // Unconfirmed online payments wait here until they are marked as paid.
    const { data: fresh, error } = await admin.from("orders").select("id")
      .eq("ecomdrive_status", "not_pushed").in("order_status", ["pending", "confirmed", "processing"])
      .or("payment_method.eq.cod,payment_status.eq.paid")
      .gte("created_at", iso(7 * DAY)).order("created_at").limit(10);
    if (error) throw new Error(error.message);
    const { data: failed } = settings.retry_failed
      ? await admin.from("orders").select("id").eq("ecomdrive_status", "failed").lt("ecomdrive_retry_count", 5)
        .in("order_status", ["pending", "confirmed", "processing"]).lte("ecomdrive_next_retry_at", iso(0)).limit(5)
      : { data: [] };
    for (const o of [...(fresh ?? []), ...(failed ?? [])]) {
      const r = await pushOrder(o.id).catch((e) => ({ success: false, error: String(e) }));
      if (r.success) counts.sent++; else counts.failed++;
    }
  }

  if (settings.auto_sync_tracking) {
    const { data: open } = await admin.from("orders").select("id")
      .eq("ecomdrive_status", "pushed").not("ecomdrive_order_id", "is", null)
      .not("order_status", "in", "(delivered,cancelled,returned)").gte("created_at", iso(60 * DAY))
      .or(`ecomdrive_last_status_sync.is.null,ecomdrive_last_status_sync.lt.${iso(30 * 60_000)}`)
      .order("ecomdrive_last_status_sync", { nullsFirst: true }).limit(15);
    for (const o of open ?? []) {
      const r = await syncTracking(o.id).catch(() => ({ success: false }));
      if (r.success) counts.synced++;
    }
  }
  return { success: true, ...counts };
}

async function syncDeliveryMethods() {
  const settings = await getSettings();
  const result = await ecomFetch(settings, "/delivery-methods", { method: "GET" });
  await logCall({
    endpoint: "/delivery-methods", method: "GET",
    response_body: result.body, http_status: result.status, success: apiSuccess(result),
    error: apiSuccess(result) ? null : apiError(result),
  }, settings);
  if (!apiSuccess(result)) return { success: false, error: apiError(result) };

  const list: any[] = result.body?.data?.deliveryMethods ?? result.body?.data ?? [];
  if (Array.isArray(list)) {
    const rows = list.map((m, idx) => ({
      method_id: String(m.id ?? m.methodId),
      name: m.name ?? m.title ?? "Method",
      courier: m.type ?? m.courier ?? m.provider ?? "Unknown",
      requires_location_data: !!(m.requiresLocationData ?? m.requires_location_data),
      enabled: m.enabled !== false,
      sort_order: idx,
      raw: m,
      synced_at: new Date().toISOString(),
    }));
    if (rows.length) {
      await admin.from("ecomdrive_courier_methods").upsert(rows, { onConflict: "method_id" });
    }
  }
  if (!Array.isArray(list) || !list.length) {
    return { success: false, error: "The key works, but EcomDrive returned no delivery methods. Add a courier in EcomDrive, then connect again." };
  }
  await admin.from("ecomdrive_settings").update({ last_sync_at: new Date().toISOString(), last_error: null }).eq("id", "default");
  return { success: true, count: list.length };
}

async function testConnection() {
  const settings = await getSettings();
  if (!settings.business_id) return { success: false, error: "Business ID not set" };
  if (!resolveApiKey(settings)) return { success: false, error: "API Key not set" };
  const result = await ecomFetch(settings, "/products", { method: "GET", query: { limit: 1 } });
  await logCall({
    endpoint: "/products", method: "GET",
    response_body: result.body, http_status: result.status, success: apiSuccess(result), error: apiSuccess(result) ? null : apiError(result),
  }, settings);
  await admin.from("ecomdrive_settings").update({
    last_test_at: new Date().toISOString(),
    last_error: apiSuccess(result) ? null : apiError(result),
  }).eq("id", "default");
  return { success: apiSuccess(result), status: result.status, error: apiSuccess(result) ? null : apiError(result) };
}

async function locationProxy(action: string, params: Record<string, string>) {
  const settings = await getSettings();
  const map: Record<string, string> = {
    pathao_cities: "/pathao/cities",
    pathao_zones: "/pathao/zones",
    pathao_areas: "/pathao/areas",
    redx_districts: "/redx/districts",
    redx_areas: "/redx/areas",
    carrybee_cities: "/carrybee/cities",
    carrybee_zones: "/carrybee/zones",
    paperfly_cities: "/paperfly/cities",
    paperfly_areas: "/paperfly/areas",
  };
  const path = map[action];
  if (!path) throw new Error("Unknown location action");
  const result = await ecomFetch(settings, path, { method: "GET", query: params });
  return { success: result.ok, data: result.body, status: result.status };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const body = await req.json().catch(() => ({}));
    const action = String(body.action || "");

    if (action === "run_scheduled") {
      const denied = await requireWorkerSecret(req, corsHeaders);
      return denied ?? json(200, await runScheduled());
    }

    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return json(401, { error: "Unauthorized" });
    const token = authHeader.replace("Bearer ", "");
    const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: claims, error: cErr } = await userClient.auth.getClaims(token);
    if (cErr || !claims?.claims) return json(401, { error: "Unauthorized" });
    const userId = claims.claims.sub;

    const { data: isAdminStaff } = await admin.rpc("is_admin_or_staff", { _user_id: userId });
    if (!isAdminStaff) return json(403, { error: "Forbidden" });

    switch (action) {
      case "test_connection":
        return json(200, await testConnection());
      case "sync_delivery_methods":
        return json(200, await syncDeliveryMethods());
      case "push_order":
        return json(200, await pushOrder(String(body.orderId), { force: !!body.force, courierMethodId: body.courierMethodId }));
      case "bulk_push": {
        const ids: string[] = Array.isArray(body.orderIds) ? body.orderIds : [];
        const results = [] as any[];
        for (const id of ids) {
          try { results.push({ id, ...(await pushOrder(id, { force: !!body.force })) }); }
          catch (e: any) { results.push({ id, success: false, error: e?.message || String(e) }); }
        }
        return json(200, { success: true, results });
      }
      case "sync_tracking":
        return json(200, await syncTracking(String(body.orderId)));
      case "bulk_sync_tracking": {
        const ids: string[] = Array.isArray(body.orderIds) ? body.orderIds : [];
        const results = [] as any[];
        for (const id of ids) {
          try { results.push({ id, ...(await syncTracking(id)) }); }
          catch (e: any) { results.push({ id, success: false, error: e?.message || String(e) }); }
        }
        return json(200, { success: true, results });
      }
      case "retry_failed": {
        const { data: failed } = await admin.from("orders").select("id, ecomdrive_retry_count")
          .eq("ecomdrive_status", "failed").limit(50);
        const results = [] as any[];
        for (const o of failed ?? []) {
          if ((o.ecomdrive_retry_count ?? 0) >= 5) continue;
          try { results.push({ id: o.id, ...(await pushOrder(o.id, { force: true })) }); }
          catch (e: any) { results.push({ id: o.id, success: false, error: e?.message || String(e) }); }
        }
        return json(200, { success: true, results });
      }
      case "location":
        return json(200, await locationProxy(String(body.locationAction), body.params || {}));
      default:
        return json(400, { error: `Unknown action: ${action}` });
    }
  } catch (e: any) {
    return json(500, { error: e?.message || String(e) });
  }
});
