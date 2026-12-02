// What an order costs. The database works out the same numbers and refuses an
// order that does not match (orders_check_storefront_order), so change both.
import type { AppliedProductOffer } from "@/lib/productOffers";

export interface CheckoutTotalsInput {
  subtotal: number;
  offers: AppliedProductOffer[];
  coupon: { discount_type: string; discount_value: number } | null;
  zone: { delivery_charge: number; free_delivery_minimum?: number | null } | null;
}

export function checkoutTotals({ subtotal, offers, coupon, zone }: CheckoutTotalsInput) {
  const offerDiscount = Math.min(subtotal, offers.reduce((s, o) => s + o.discountAmount, 0));
  const afterOffers = subtotal - offerDiscount;
  const couponDiscount = !coupon ? 0 : Math.min(
    afterOffers,
    coupon.discount_type === "percentage"
      ? Math.round(afterOffers * (coupon.discount_value / 100))
      : coupon.discount_value,
  );
  const freeByOffer = offers.some((o) => o.offerType === "free_shipping" || o.offerType === "buy_x_get_y_free_delivery");
  const freeMin = Number(zone?.free_delivery_minimum) || 0;
  const charge = zone ? Number(zone.delivery_charge) || 0 : 120;
  const shippingCost = freeByOffer || (freeMin > 0 && subtotal >= freeMin) ? 0 : charge;
  const totalDiscount = offerDiscount + couponDiscount;
  return { offerDiscount, afterOffers, couponDiscount, totalDiscount, shippingCost, total: subtotal - totalDiscount + shippingCost };
}
