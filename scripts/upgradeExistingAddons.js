// scripts/upgradeExistingAddons.js
// One-time upgrade of your CURRENT add-ons to the new structure. Safe to re-run.
//
//   node scripts/upgradeExistingAddons.js --dry    (preview, writes nothing)
//   node scripts/upgradeExistingAddons.js          (apply)
//
// - Creates these add-on categories if they do not exist.
// - Puts each existing add-on in the right one (by its _id, else by keywords in its name).
// - Never overrides a category an admin already chose.
// - Moves any sub-category ids stored in `categories` into `subCategories`.
// - Fills the new fields. Price, image, scope (appliesToAll / categories) and isActive are kept as they are.
require('dotenv').config();
const mongoose = require('mongoose');
const AddonCategory = require('../models/AddonCategory');

let SubCategory = null;
let Category = null;
try { SubCategory = require('../models/SubCategory'); } catch (_) { /* optional */ }
try { Category = require('../models/Category'); } catch (_) { /* optional */ }

const DRY = process.argv.includes('--dry');

// ---------- the groups customers will see (in this order) ----------
const GROUPS = [
  { name: 'Entrance Setup',  description: 'Entry gates and welcome boards', sortOrder: 1 },
  { name: 'Balloon Add-ons', description: 'Extra arches and ceiling balloons', sortOrder: 2 },
  { name: 'Flowers & Gifts', description: 'Roses, bouquets and gifts', sortOrder: 3 },
  { name: 'General',         description: 'Everything else', sortOrder: 99 }
];

// ---------- your current add-ons, by _id ----------
const PLAN = {
  '6ab170c6307da41d2a2a525d': 'Entrance Setup',   // Entry Gate Based On Decoration Themes
  '6ab1730a307da41d2a2a75ca': 'Entrance Setup',   // Welcome Board Customise Based On Themes
  '6ab1748f307da41d2a2a7718': 'Balloon Add-ons',  // L Shaped Arch Based On Theme
  '6ab17629307da41d2a2a77af': 'Balloon Add-ons',  // 50 Ceiling Balloons with ribbons
  '6afdff1c3c6f6fb60f4c013e': 'Flowers & Gifts'   // 15 Red Rose
};

// ---------- fallback for any other / future add-on without an entry above ----------
const RULES = [
  { re: /gate|board|banner|signage|welcome|entry|entrance/i, group: 'Entrance Setup' },
  { re: /balloon|arch|ceiling|garland|backdrop|foil/i,       group: 'Balloon Add-ons' },
  { re: /rose|flower|bouquet|gift|cake|chocolate|teddy/i,    group: 'Flowers & Gifts' }
];
const pickGroupName = (d) =>
  PLAN[String(d._id)] || (RULES.find((r) => r.re.test(d.name || '')) || {}).group || 'General';

(async () => {
  await mongoose.connect(process.env.MONGODB_URI || process.env.MONGO_URI);
  console.log(DRY ? 'DRY RUN: nothing will be written\n' : 'APPLYING changes\n');

  // 1. make sure the groups exist
  const groupIds = {};
  for (const g of GROUPS) {
    let doc = await AddonCategory.findOne({ name: g.name }).select('_id');
    if (!doc && !DRY) doc = await AddonCategory.create({ ...g, selectionType: 'multiple' });
    groupIds[g.name] = doc ? doc._id : `(new: ${g.name})`;
    console.log(`${doc ? 'group ok' : 'group to create'}: ${g.name}`);
  }
  console.log('');

  // 2. upgrade each add-on (raw collection, so nothing is stripped by the schema)
  const col = mongoose.connection.collection('addons');
  const docs = await col.find({}).toArray();
  const perGroup = {};
  let changed = 0;

  for (const d of docs) {
    const set = {};

    if (!d.addonCategory) {
      const gName = pickGroupName(d);
      set.addonCategory = groupIds[gName];
      perGroup[gName] = (perGroup[gName] || 0) + 1;
    }

    // sub-category ids that were saved inside `categories`
    let cats = Array.isArray(d.categories) ? d.categories : [];
    let subs = Array.isArray(d.subCategories) ? d.subCategories : [];
    if (cats.length) {
      const subDocs = SubCategory ? await SubCategory.find({ _id: { $in: cats } }).select('_id name').lean() : [];
      const subIds = new Set(subDocs.map((s) => String(s._id)));
      const catDocs = Category ? await Category.find({ _id: { $in: cats } }).select('_id name').lean() : [];

      if (subIds.size) {
        set.categories = cats.filter((c) => !subIds.has(String(c)));
        set.subCategories = [...subs, ...cats.filter((c) => subIds.has(String(c)))];
      }
      console.log(
        `  scope of "${d.name}": categories = [${catDocs.map((c) => c.name).join(', ') || '-'}]` +
        `, sub-categories = [${subDocs.map((s) => s.name).join(', ') || '-'}]`
      );
    }

    if (!Array.isArray(d.subCategories) && set.subCategories === undefined) set.subCategories = [];
    if (!Array.isArray(d.excludedProducts)) set.excludedProducts = [];
    if (typeof d.isBestSeller !== 'boolean') set.isBestSeller = false;
    if (typeof d.appliesToAll !== 'boolean') set.appliesToAll = true;

    if (Object.keys(set).length) {
      changed++;
      const label = set.addonCategory
        ? ` -> ${Object.keys(groupIds).find((k) => groupIds[k] === set.addonCategory)}`
        : '';
      console.log(`- ${d.name}${label}`);
      if (!DRY) await col.updateOne({ _id: d._id }, { $set: set });
    }
  }

  console.log('\nPer group:', perGroup);
  console.log(`${docs.length} add-ons checked, ${changed} ${DRY ? 'would be ' : ''}updated.`);
  await mongoose.disconnect();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});