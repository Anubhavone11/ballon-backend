const mongoose = require('mongoose');
const { Schema } = mongoose;

const channel = () => ({
  status: { type: String, enum: ['off', 'pending', 'sent', 'failed', 'skipped'], default: 'off' },
  error: String,
  wamid: String,          // WhatsApp message id (for delivery webhooks)
  at: Date,
});

const RecipientSchema = new Schema({
  campaignId: { type: Schema.Types.ObjectId, ref: 'Campaign', required: true },
  target: { type: String, enum: ['user', 'seller'] },
  recipientId: { type: Schema.Types.ObjectId, required: true },
  name: String,
  phone: String,
  ctx: { orderId: Schema.Types.ObjectId },
  whatsapp: channel(),
  webPush: channel(),
}, { timestamps: true });

// One row per recipient (per order) per campaign: makes expansion re-runnable
RecipientSchema.index({ campaignId: 1, recipientId: 1, 'ctx.orderId': 1 }, { unique: true });
RecipientSchema.index({ campaignId: 1, 'whatsapp.status': 1 });
RecipientSchema.index({ campaignId: 1, 'webPush.status': 1 });
RecipientSchema.index({ 'whatsapp.wamid': 1 }, { sparse: true });

module.exports = mongoose.model('CampaignRecipient', RecipientSchema);