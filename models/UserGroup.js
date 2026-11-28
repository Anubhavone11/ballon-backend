const mongoose = require('mongoose');

const UserGroupSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  description: String,
  target: { type: String, enum: ['user', 'seller'], default: 'user' },
  memberIds: [{ type: mongoose.Schema.Types.ObjectId }],
}, { timestamps: true });

module.exports = mongoose.model('UserGroup', UserGroupSchema);