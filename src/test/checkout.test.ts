import { describe, expect, it } from "vitest";
import { calculateAppliedOffers, type ProductOffer } from "@/lib/productOffers";
import { checkoutTotals } from "@/lib/checkoutTotals";
import { changedPrices } from "@/lib/cartPrices";
import { fromLocalInput, toLocalInput } from "@/lib/localDateTime";
import { stripJpeg, stripPng, stripWebp } from "@/lib/stripPhotoMetadata";

const item = (over = {}) => ({ id: "a", productId: "a", name: "Bag", price: 1000, image: "", quantity: 2, ...over });
const offer = (over: Partial<ProductOffer>): ProductOffer => ({
  id: "o", product_id: "a", offer_type: "buy_x_get_y_same", buy_quantity: 2, get_quantity: 1, discount_value: null,
  free_product_id: null, free_variant_id: null, target_variant_ids: [], display_text: "", enabled: true,
  min_cart_total: null, sort_order: 0, ...over,
});
const zone = { delivery_charge: 60, free_delivery_minimum: 3000 };

describe("offers", () => {
  it("gives one gift per full set, and nothing below it", () => {
    expect(calculateAppliedOffers([item({ quantity: 5 })], [offer({})], {})[0].freeItems[0].quantity).toBe(2);
    expect(calculateAppliedOffers([item({ quantity: 1 })], [offer({})], {})).toEqual([]);
  });
  it("does not also discount a gift that is another product", () => {
    const [o] = calculateAppliedOffers([item()], [offer({ offer_type: "buy_x_get_y_diff", free_product_id: "b" })], {}, { b: 500 });
    expect(o.freeItems[0].productId).toBe("b");
    expect(o.discountAmount).toBe(0);
  });
  it("takes a percentage off matching lines only", () => {
    const items = [item(), item({ id: "b", productId: "b" })];
    expect(calculateAppliedOffers(items, [offer({ offer_type: "flat_percent", buy_quantity: null, discount_value: 10 })], {})[0].discountAmount).toBe(200);
  });
});

describe("checkoutTotals", () => {
  it("applies the coupon after offers, then adds delivery", () => {
    const offers = calculateAppliedOffers([item()], [offer({ offer_type: "flat_percent", buy_quantity: null, discount_value: 10 })], {});
    expect(checkoutTotals({ subtotal: 2000, offers, coupon: { discount_type: "percentage", discount_value: 50 }, zone }))
      .toMatchObject({ offerDiscount: 200, couponDiscount: 900, shippingCost: 60, total: 960 });
  });
  it("never goes below the delivery charge", () => {
    expect(checkoutTotals({ subtotal: 500, offers: [], coupon: { discount_type: "fixed", discount_value: 900 }, zone }).total).toBe(60);
  });
  it("delivers free from the zone's minimum", () => {
    expect(checkoutTotals({ subtotal: 3000, offers: [], coupon: null, zone }).shippingCost).toBe(0);
    expect(checkoutTotals({ subtotal: 2999, offers: [], coupon: null, zone }).shippingCost).toBe(60);
  });
});

describe("changedPrices", () => {
  const products = [{ id: "a", price: 1200, sale_price: null }];
  const sale = [{ id: "s", name: "", discount_type: "percentage", discount_value: 20, apply_to: "entire_store", target_ids: null }];
  it("raises a price from an offer that ended and lowers one that dropped", () => {
    expect(changedPrices([item()], products, [], [])).toEqual({ a: 1200 });
    expect(changedPrices([item({ price: 1500 })], products, [], [])).toEqual({ a: 1200 });
  });
  it("leaves a price a running offer allows", () => {
    expect(changedPrices([item({ price: 960 })], products, [], sale)).toEqual({});
  });
});

it("a datetime input round-trips to the same moment", () => {
  expect(fromLocalInput(toLocalInput("2026-12-10T17:59:00.000Z"))).toBe("2026-12-10T17:59:00.000Z");
  expect(fromLocalInput("")).toBeNull();
  expect(toLocalInput(null)).toBe("");
});

describe("photo metadata", () => {
  const s = (t: string) => [...t].map((c) => c.charCodeAt(0));
  it("removes Exif, trailing images and XMP but keeps rotation and colour profile", () => {
    const tiff = [...s("II"), 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 1, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0, ...s("SECRETGPS")];
    const seg = (m: number, body: number[]) => [0xff, m, 0, body.length + 2, ...body];
    const jpg = new Uint8Array([0xff, 0xd8, ...seg(0xe1, [...s("Exif"), 0, 0, ...tiff]), ...seg(0xe1, s("XMPSECRET")),
      ...seg(0xe2, s("ICC_PROFILE")), ...seg(0xe2, s("MPF")), ...seg(0xdb, [1, 2]), 0xff, 0xda, 0, 2, 9, 9, 0xff, 0xd9, ...s("TAILSECRET")]);
    const out = stripJpeg(jpg)!;
    const text = String.fromCharCode(...out);
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("MPF");
    expect(text).toContain("ICC_PROFILE");
    expect(out[31]).toBe(6); // rotation, in the small Exif block put back
    expect(stripJpeg(out)).toEqual(out);
  });
  it("removes PNG text and WebP Exif", () => {
    const chunk = (t: string, d: number[]) => [0, 0, 0, d.length, ...s(t), ...d, 0, 0, 0, 0];
    const png = new Uint8Array([0x89, ...s("PNG"), 13, 10, 26, 10, ...chunk("IHDR", [1]), ...chunk("eXIf", s("SECRET")), ...chunk("IEND", [])]);
    expect(String.fromCharCode(...stripPng(png)!)).not.toContain("SECRET");
    const webp = new Uint8Array([...s("RIFF"), 0, 0, 0, 0, ...s("WEBP"), ...s("VP8X"), 2, 0, 0, 0, 0x2c, 0, ...s("EXIF"), 6, 0, 0, 0, ...s("SECRET")]);
    const w = stripWebp(webp)!;
    expect(String.fromCharCode(...w)).not.toContain("SECRET");
    expect(w[20]).toBe(0x20);
    expect(w[4]).toBe(w.length - 8);
  });
  it("leaves damaged files alone", () => {
    expect(stripJpeg(new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff, 1]))).toBeNull();
  });
});
