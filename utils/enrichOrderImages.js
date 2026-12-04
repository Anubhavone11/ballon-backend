const Product = require('../models/Product');

// First usable image of a product. Adjust if your Product schema names the field differently.
const pickImage = (p = {}) => {
  const first = Array.isArray(p.images) && p.images.length ? p.images[0] : null;
  const img = first || p.image || p.imageUrl || p.thumbnail || '';
  return img && typeof img === 'object' ? img.url || img.secure_url || '' : img;
};

/**
 * Fills in `image` on order items that were saved without one, using the live Product.
 * Pass plain (lean) assignments whose `order.items` are populated.
 */
async function enrichAssignmentsWithImages(assignments) {
  const list = Array.isArray(assignments) ? assignments : [assignments];
  const ids = new Set();
  list.forEach((a) => (a?.order?.items || []).forEach((i) => {
    if (i && i.productId && !i.image) ids.add(String(i.productId));
  }));
  if (!ids.size) return assignments;

  const products = await Product.find({ _id: { $in: [...ids] } })
    .select('images image imageUrl thumbnail')
    .lean();
  const byId = new Map(products.map((p) => [String(p._id), p]));

  list.forEach((a) => (a?.order?.items || []).forEach((i) => {
    if (i && !i.image && i.productId) {
      const p = byId.get(String(i.productId));
      if (p) i.image = pickImage(p);
    }
  }));
  return assignments;
}

module.exports = { enrichAssignmentsWithImages, pickImage };