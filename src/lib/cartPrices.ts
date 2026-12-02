// Brings prices saved in the cart up to date (the cart is kept between visits).
import type { CartItem } from "@/data/cartStore";
import { getSupabase } from "@/lib/supabaseLazy";
import { applyOfferDiscount, getActiveOffers, type ActiveOffer } from "@/lib/offers";

interface PriceRow { id: string; price: number; sale_price: number | null; category_id?: string | null; brand_id?: string | null }

const effective = (r: PriceRow) => {
  const price = Number(r.price) || 0;
  const sale = Number(r.sale_price) || 0;
  return sale > 0 && sale < price ? sale : price;
};

/** Cart lines whose price is no longer right: line id → current price. */
export function changedPrices(
  items: CartItem[], products: PriceRow[], variants: PriceRow[], offers: ActiveOffer[],
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const i of items) {
    const p = products.find((x) => x.id === (i.productId ?? i.id));
    const row = i.variantId ? variants.find((v) => v.id === i.variantId) : p;
    if (!p || !row) continue;
    const full = effective(row);
    if (full <= 0) continue;
    const lowest = applyOfferDiscount(full, p.id, p.category_id ?? null, p.brand_id ?? null, offers).finalPrice;
    // Lower than any running offer allows, or above the normal price.
    if (i.price < lowest) out[i.id] = lowest;
    else if (i.price > full) out[i.id] = full;
  }
  return out;
}

export async function fetchChangedPrices(items: CartItem[]): Promise<Record<string, number>> {
  if (!items.length) return {};
  const supabase = await getSupabase();
  const productIds = [...new Set(items.map((i) => i.productId ?? i.id))];
  const variantIds = [...new Set(items.map((i) => i.variantId).filter((v): v is string => !!v))];
  const [prod, vars, offers] = await Promise.all([
    supabase.from("products").select("id, price, sale_price, category_id, brand_id").in("id", productIds),
    variantIds.length
      ? supabase.from("product_variants").select("id, price, sale_price").in("id", variantIds)
      : Promise.resolve({ data: [], error: null }),
    getActiveOffers(),
  ]);
  if (prod.error || vars.error) return {};
  return changedPrices(items, (prod.data ?? []) as PriceRow[], (vars.data ?? []) as PriceRow[], offers);
}
