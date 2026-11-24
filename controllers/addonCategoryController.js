const AddonCategory = require("../models/AddonCategory");
const Addon = require("../models/Addon");

const slugify = (s) => s.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");

exports.getAll = async (req, res) => {
  const data = await AddonCategory.find().sort({ sortOrder: 1, createdAt: -1 });
  res.json({ success: true, data });
};

exports.create = async (req, res) => {
  try {
    const { name } = req.body;
    if (!name) return res.status(400).json({ success: false, message: "Name is required" });
    const data = await AddonCategory.create({ ...req.body, slug: slugify(name) });
    res.status(201).json({ success: true, data });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
};

exports.update = async (req, res) => {
  try {
    const body = { ...req.body };
    if (body.name) body.slug = slugify(body.name);
    const data = await AddonCategory.findByIdAndUpdate(req.params.id, { $set: body }, { new: true, runValidators: true });
    if (!data) return res.status(404).json({ success: false, message: "Not found" });
    res.json({ success: true, data });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
};

exports.remove = async (req, res) => {
  try {
    const inUse = await Addon.countDocuments({ addonCategory: req.params.id });
    if (inUse) {
      return res.status(400).json({ success: false, message: `Cannot delete: ${inUse} add-on(s) use this category` });
    }
    await AddonCategory.findByIdAndDelete(req.params.id);
    res.json({ success: true, message: "Deleted" });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
};