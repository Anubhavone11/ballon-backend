const mongoose = require("mongoose");

const addonCategorySchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    slug: { type: String, trim: true, lowercase: true, unique: true, sparse: true },
    description: { type: String, default: "", trim: true },
    isActive: { type: Boolean, default: true },
    sortOrder: { type: Number, default: 0 },

    // Storefront behaviour for this group
    selectionType: { type: String, enum: ["single", "multiple"], default: "multiple" },
    isRequired: { type: Boolean, default: false },
    minSelect: { type: Number, default: 0, min: 0 },
    maxSelect: { type: Number, default: 0, min: 0 } // 0 = no limit
  },
  { timestamps: true }
);

addonCategorySchema.index({ isActive: 1, sortOrder: 1 });

module.exports = mongoose.model("AddonCategory", addonCategorySchema);