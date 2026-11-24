const mongoose = require("mongoose");
const { Schema } = mongoose;

const addonSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    description: { type: String, default: "", trim: true },
    price: { type: Number, required: true, min: 0 },
    image: { type: String, default: "" },
    isActive: { type: Boolean, default: true },

    // Which add-on group this belongs to (Sauces, Toppings, ...)
    addonCategory: { type: Schema.Types.ObjectId, ref: "AddonCategory", required: true },

    // ---------- Scope ----------
    appliesToAll: { type: Boolean, default: false },
    products: [{ type: Schema.Types.ObjectId, ref: "Product" }],
    categories: [{ type: Schema.Types.ObjectId, ref: "Category" }],
    subcategories: [{ type: Schema.Types.ObjectId, ref: "SubCategory" }],

    // Exceptions: apply to a whole category but skip these products
    excludedProducts: [{ type: Schema.Types.ObjectId, ref: "Product" }],

    maxQuantity: { type: Number, default: 5, min: 1 },
    sortOrder: { type: Number, default: 0 }
  },
  { timestamps: true }
);

addonSchema.index({ isActive: 1, addonCategory: 1, sortOrder: 1 });
addonSchema.index({ appliesToAll: 1 });
addonSchema.index({ products: 1 });
addonSchema.index({ categories: 1 });
addonSchema.index({ subcategories: 1 });
addonSchema.index({ excludedProducts: 1 });

module.exports = mongoose.model("Addon", addonSchema);