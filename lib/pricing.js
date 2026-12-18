// Single source of truth for website-wide book pricing & delivery charges

export const BOOK_PRICE = 550;
export const REGULAR_BOOK_PRICE = 790;
export const DISCOUNT_BADGE_TEXT = "৩০% ছাড়!";
export const DELIVERY_CHARGE = 49;
export const TOTAL_SINGLE_BOOK = BOOK_PRICE + DELIVERY_CHARGE; // 599

export const CURRENCY = "BDT";
export const DEFAULT_SHIPPING_METHOD_BN = "সারাদেশে হোম ডেলিভারি";
export const DEFAULT_SHIPPING_METHOD_EN = "Nationwide Delivery";

export const PRODUCT_ID = "973";
export const PRODUCT_NAME = "Profit First for F-Commerce";
export const PRODUCT_CATEGORY = "Books";
export const POST_ID = 913;
export const POST_TYPE = "product";

/**
 * Calculates authoritative order pricing on the server/client from item quantities.
 * Never trusts arbitrary unit prices or delivery charges submitted by untrusted clients.
 */
export function calculateOrderPricing({ items, quantity } = {}) {
  let totalQuantity = 0;
  let normalizedItems = [];

  if (Array.isArray(items) && items.length > 0) {
    normalizedItems = items.map((item) => {
      const parsedQty = parseInt(item?.quantity, 10);
      const itemQty = Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : 1;
      totalQuantity += itemQty;
      return {
        ...item,
        item_id: String(item?.item_id || item?.postId || PRODUCT_ID),
        item_name: item?.item_name || PRODUCT_NAME,
        item_category: item?.item_category || PRODUCT_CATEGORY,
        price: BOOK_PRICE,
        quantity: itemQty,
      };
    });
  }

  if (totalQuantity <= 0) {
    const parsedQty = parseInt(quantity, 10);
    totalQuantity = Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : 1;
    normalizedItems = [
      {
        item_id: PRODUCT_ID,
        item_name: PRODUCT_NAME,
        price: BOOK_PRICE,
        item_category: PRODUCT_CATEGORY,
        quantity: totalQuantity,
      },
    ];
  }

  const bookSubtotal = totalQuantity * BOOK_PRICE;
  const shippingCost = DELIVERY_CHARGE;
  const totalValue = bookSubtotal + shippingCost;

  return {
    unitPrice: BOOK_PRICE,
    quantity: totalQuantity,
    bookSubtotal,
    shippingCost,
    totalValue,
    items: normalizedItems,
    currency: CURRENCY,
  };
}
