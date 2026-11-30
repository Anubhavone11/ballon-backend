const mongoose = require('mongoose');

const vendorAccountSchema = new mongoose.Schema(
  {
    seller: { type: mongoose.Schema.Types.ObjectId, ref: 'Seller', required: true, unique: true },
    username: { type: String, required: true, unique: true, trim: true, lowercase: true, minlength: 3, maxlength: 40 },
    password: { type: String, required: true }, // bcrypt hash
    isActive: { type: Boolean, default: true },
    tokenVersion: { type: Number, default: 0 }, // bump = logs vendor out everywhere
    lastLoginAt: { type: Date },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
  },
  { timestamps: true }
);

module.exports = mongoose.models.VendorAccount || mongoose.model('VendorAccount', vendorAccountSchema);