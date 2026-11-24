// controllers/addonController.js
const mongoose = require('mongoose');
const Addon = require('../models/Addon');
const AddonCategory = require('../models/AddonCategory');
const Product = require('../models/Product');

const GROUP_FIELDS = 'name description selectionType isRequired minSelect maxSelect sortOrder isActive';

// Shown when an add-on has no group (old data) so nothing breaks
const FALLBACK_GROUP = {
  _id: 'extras',
  name: 'Extras',
  selectionType: 'multiple',
  isRequired: false,
  minSelect: 0,
  maxSelect: 0,
  sortOrder: 9999,
  isActive: true
};

// ---------------------------------------------------------------- helpers
const isId = (v) => mongoose.Types.ObjectId.isValid(v);
const toIds = (arr) => (Array.isArray(arr) ? [...new Set(arr.map(String).filter(isId))] : []);
const asArr = (v) => (Array.isArray(v) ? v : v ? [v] : []);
const idStr = (v) => String(v && v._id ? v._id : v);
const fail = (res, code, message, error) =>
  res.status(code).json({ success: false, message, ...(error ? { error: error.message } : {}) });

async function getDefaultGroupId() {
  let g = await AddonCategory.findOne({ name: 'General' }).select('_id');
  if (!g) g = await AddonCategory.create({ name: 'General' });
  return g._id;
}

// Builds a clean payload. On update only the fields that were actually sent are touched.
function buildPayload(body, { isCreate }) {
  const p = {};
  ['name', 'description', 'price', 'image', 'maxQuantity', 'sortOrder', 'isActive', 'isBestSeller'].forEach((k) => {
    if (body[k] !== undefined) p[k] = body[k];
  });
  if (body.price !== undefined) p.price = Number(body.price);

  if (body.addonCategory !== undefined) p.addonCategory = isId(body.addonCategory) ? body.addonCategory : null;

  if (body.appliesToAll !== undefined || isCreate) {
    p.appliesToAll = body.appliesToAll === undefined ? false : Boolean(body.appliesToAll);
  }

  if (p.appliesToAll === true) {
    // Global add-on: scope lists are irrelevant
    p.products = [];
    p.categories = [];
    p.subCategories = [];
  } else {
    if (body.products !== undefined || isCreate) p.products = toIds(body.products);
    if (body.categories !== undefined || isCreate) p.categories = toIds(body.categories);
    if (body.subCategories !== undefined || isCreate) p.subCategories = toIds(body.subCategories);
  }
  if (body.excludedProducts !== undefined || isCreate) p.excludedProducts = toIds(body.excludedProducts);
  return p;
}

// Does this add-on apply to this product?  (single source of truth for the storefront)
function appliesTo(addon, product) {
  const pid = idStr(product._id);
  if ((addon.excludedProducts || []).some((x) => idStr(x) === pid)) return false;
  if (addon.appliesToAll) return true;
  if ((addon.products || []).some((x) => idStr(x) === pid)) return true;

  const cats = asArr(product.category).map(idStr);
  const subs = asArr(product.subCategory).map(idStr);
  if ((addon.categories || []).some((x) => cats.includes(idStr(x)))) return true;
  if ((addon.subCategories || []).some((x) => subs.includes(idStr(x)))) return true;
  return false;
}

// Returns add-ons that apply to AT LEAST ONE of the given products, sorted + grouped.
async function resolveStorefrontAddons(products) {
  const productIds = products.map((p) => p._id);
  const catIds = [...new Set(products.flatMap((p) => asArr(p.category).map(idStr)))];
  const subIds = [...new Set(products.flatMap((p) => asArr(p.subCategory).map(idStr)))];

  const scope = [{ appliesToAll: true }, { products: { $in: productIds } }];
  if (catIds.length) scope.push({ categories: { $in: catIds } });
  if (subIds.length) scope.push({ subCategories: { $in: subIds } });

  const candidates = await Addon.find({ isActive: true, $or: scope })
    .populate('addonCategory', GROUP_FIELDS)
    .sort({ sortOrder: 1, createdAt: -1 })
    .lean();

  const flat = [];
  for (const a of candidates) {
    if (!products.some((p) => appliesTo(a, p))) continue;

    const group = a.addonCategory && typeof a.addonCategory === 'object' ? a.addonCategory : FALLBACK_GROUP;
    if (group.isActive === false) continue; // whole group switched off

    // Don't ship the big scope lists to the storefront
    const { products: _p, categories: _c, subCategories: _s, excludedProducts: _e, ...rest } = a;
    flat.push({ ...rest, addonCategory: group });
  }

  flat.sort(
    (x, y) =>
      (x.addonCategory.sortOrder || 0) - (y.addonCategory.sortOrder || 0) ||
      (x.sortOrder || 0) - (y.sortOrder || 0)
  );

  const groupMap = new Map();
  for (const a of flat) {
    const key = String(a.addonCategory._id);
    if (!groupMap.has(key)) groupMap.set(key, { ...a.addonCategory, addons: [] });
    groupMap.get(key).addons.push(a);
  }

  return { addons: flat, groups: [...groupMap.values()] };
}

// ---------------------------------------------------------------- admin / public list
// GET /addons?addonCategory=&isActive=&search=&page=&limit=
exports.getAllAddons = async (req, res) => {
  try {
    const { addonCategory, isActive, search, page = 1, limit = 500 } = req.query;
    const filter = {};
    if (addonCategory && isId(addonCategory)) filter.addonCategory = addonCategory;
    if (isActive !== undefined) filter.isActive = isActive === 'true';
    if (search) filter.name = { $regex: String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };

    const lim = Math.min(Math.max(parseInt(limit, 10) || 500, 1), 1000);
    const pg = Math.max(parseInt(page, 10) || 1, 1);

    const [addons, total, active] = await Promise.all([
      Addon.find(filter)
        .populate('addonCategory', GROUP_FIELDS)
        .sort({ sortOrder: 1, createdAt: -1 })
        .skip((pg - 1) * lim)
        .limit(lim)
        .lean(),
      Addon.countDocuments(filter),
      Addon.countDocuments({ ...filter, isActive: true })
    ]);

    res.json({
      success: true,
      data: addons,
      stats: { total, active, inactive: total - active },
      pagination: { total, page: pg, limit: lim }
    });
  } catch (e) {
    console.error('Error fetching add-ons:', e);
    fail(res, 500, 'Failed to fetch add-ons', e);
  }
};

exports.getAddonById = async (req, res) => {
  try {
    if (!isId(req.params.id)) return fail(res, 400, 'Invalid id');
    const addon = await Addon.findById(req.params.id)
      .populate('addonCategory', GROUP_FIELDS)
      .populate('products', 'name')
      .populate('categories', 'name')
      .populate('subCategories', 'name')
      .populate('excludedProducts', 'name');
    if (!addon) return fail(res, 404, 'Add-on not found');
    res.json({ success: true, data: addon });
  } catch (e) {
    console.error('Error fetching add-on:', e);
    fail(res, 500, 'Failed to fetch add-on', e);
  }
};

// ---------------------------------------------------------------- admin CRUD
exports.createAddon = async (req, res) => {
  try {
    const { name, price } = req.body;
    if (!name || !String(name).trim() || price === undefined || price === '' || isNaN(Number(price))) {
      return fail(res, 400, 'Name and price are required');
    }

    const payload = buildPayload(req.body, { isCreate: true });

    if (payload.addonCategory) {
      if (!(await AddonCategory.exists({ _id: payload.addonCategory }))) {
        return fail(res, 404, 'Add-on category not found');
      }
    } else {
      payload.addonCategory = await getDefaultGroupId();
    }

    const addon = await Addon.create(payload);
    res.status(201).json({ success: true, data: addon, message: 'Add-on created successfully' });
  } catch (e) {
    console.error('Error creating add-on:', e);
    fail(res, 500, 'Failed to create add-on', e);
  }
};

exports.updateAddon = async (req, res) => {
  try {
    if (!isId(req.params.id)) return fail(res, 400, 'Invalid id');
    const payload = buildPayload(req.body, { isCreate: false });

    if (payload.addonCategory && !(await AddonCategory.exists({ _id: payload.addonCategory }))) {
      return fail(res, 404, 'Add-on category not found');
    }
    if (payload.addonCategory === null) delete payload.addonCategory; // never un-group an add-on

    const addon = await Addon.findByIdAndUpdate(req.params.id, { $set: payload }, { new: true, runValidators: true });
    if (!addon) return fail(res, 404, 'Add-on not found');
    res.json({ success: true, data: addon, message: 'Add-on updated successfully' });
  } catch (e) {
    console.error('Error updating add-on:', e);
    fail(res, 500, 'Failed to update add-on', e);
  }
};

exports.deleteAddon = async (req, res) => {
  try {
    const addon = await Addon.findByIdAndDelete(req.params.id);
    if (!addon) return fail(res, 404, 'Add-on not found');
    res.json({ success: true, message: 'Add-on deleted successfully' });
  } catch (e) {
    console.error('Error deleting add-on:', e);
    fail(res, 500, 'Failed to delete add-on', e);
  }
};

exports.toggleAddonStatus = async (req, res) => {
  try {
    const current = await Addon.findById(req.params.id).select('isActive');
    if (!current) return fail(res, 404, 'Add-on not found');
    // updateOne, not save(): old documents may not pass full validation
    const addon = await Addon.findByIdAndUpdate(req.params.id, { $set: { isActive: !current.isActive } }, { new: true });
    res.json({
      success: true,
      data: addon,
      message: `Add-on ${addon.isActive ? 'enabled' : 'disabled'} successfully`
    });
  } catch (e) {
    console.error('Error toggling status:', e);
    fail(res, 500, 'Failed to toggle status', e);
  }
};

// POST /addons/bulk-assign
// { addonIds: [], categories: [], subCategories: [], products: [], excludedProducts: [], mode: "add" | "remove" }
exports.bulkAssign = async (req, res) => {
  try {
    const { addonIds, mode = 'add' } = req.body;
    const ids = toIds(addonIds);
    if (!ids.length) return fail(res, 400, 'addonIds required');

    const update = {};
    for (const key of ['products', 'categories', 'subCategories', 'excludedProducts']) {
      const arr = toIds(req.body[key]);
      if (arr.length) update[key] = mode === 'remove' ? { $in: arr } : { $each: arr };
    }
    const { addonCategory } = req.body;
    const hasGroup = addonCategory && isId(addonCategory);
    if (hasGroup && !(await AddonCategory.exists({ _id: addonCategory }))) {
      return fail(res, 404, 'Add-on category not found');
    }

    const finalUpdate = {};
    if (Object.keys(update).length) {
      finalUpdate[mode === 'remove' ? '$pull' : '$addToSet'] = update;
      if (mode === 'add' && !(Object.keys(update).length === 1 && update.excludedProducts)) {
        finalUpdate.$set = { appliesToAll: false }; // narrowing scope
      }
    }
    if (hasGroup) finalUpdate.$set = { ...(finalUpdate.$set || {}), addonCategory };
    if (!Object.keys(finalUpdate).length) return fail(res, 400, 'Nothing to assign');

    const result = await Addon.updateMany({ _id: { $in: ids } }, finalUpdate);
    res.json({ success: true, message: 'Assignment updated', modified: result.modifiedCount });
  } catch (e) {
    console.error('Bulk assign failed:', e);
    fail(res, 500, 'Bulk assign failed', e);
  }
};

// ---------------------------------------------------------------- storefront
// GET /addons/for-product/:productId
exports.getAddonsForProduct = async (req, res) => {
  try {
    const { productId } = req.params;
    if (!isId(productId)) return fail(res, 400, 'Invalid product id');

    const product = await Product.findById(productId).select('category subCategory').lean();
    if (!product) return fail(res, 404, 'Product not found');

    const { addons, groups } = await resolveStorefrontAddons([product]);
    res.json({ success: true, data: addons, groups });
  } catch (e) {
    console.error('Error fetching add-ons for product:', e);
    fail(res, 500, 'Failed to fetch add-ons', e);
  }
};

// POST /addons/for-products   { productIds: [] }   (checkout / cart)
exports.getAddonsForProducts = async (req, res) => {
  try {
    const ids = toIds(req.body.productIds).slice(0, 50);
    if (!ids.length) return res.json({ success: true, data: [], groups: [] });

    const products = await Product.find({ _id: { $in: ids } }).select('category subCategory').lean();
    if (!products.length) return res.json({ success: true, data: [], groups: [] });

    const { addons, groups } = await resolveStorefrontAddons(products);
    res.json({ success: true, data: addons, groups });
  } catch (e) {
    console.error('Error fetching add-ons for products:', e);
    fail(res, 500, 'Failed to fetch add-ons', e);
  }
};

// Exported so the ORDER controller can re-validate what the customer picked
exports._resolveStorefrontAddons = resolveStorefrontAddons;