const mongoose = require('mongoose');
const { Schema } = mongoose;

const VariableSchema = new Schema({
  // Maps to {{1}}, {{2}}, {{3}} by array position
  source: {
    type: String,
    enum: ['static', 'user.name', 'order.customOrderId', 'order.eventDateTime', 'order.totalAmount'],
    required: true,
  },
  value: String,                              // used when source === 'static'
  fallback: { type: String, default: '' },    // used if the value can't be resolved
}, { _id: false });

const counter = () => ({
  sent: { type: Number, default: 0 },
  failed: { type: Number, default: 0 },
  skipped: { type: Number, default: 0 },
});

const CampaignSchema = new Schema({
  name: { type: String, required: true, trim: true },
  channels: {
    whatsapp: { type: Boolean, default: false },
    webPush: { type: Boolean, default: false },
  },
  audience: {
    target: { type: String, enum: ['user', 'seller'], default: 'user' },
    kind: { type: String, enum: ['all', 'users', 'group', 'orders'], required: true },
    ids: [Schema.Types.ObjectId],             // userIds / sellerIds / orderIds
    groupId: { type: Schema.Types.ObjectId, ref: 'UserGroup' },
  },
  whatsapp: {
    templateName: String,
    language: { type: String, default: 'en' },
    variables: [VariableSchema],
  },
  webPush: {
    title: String,
    body: String,
    url: { type: String, default: '/' },
    icon: String,
    badge: String,
    image: String,
    tag: String,
    requireInteraction: { type: Boolean, default: false },
   actions: [{ _id: false, action: String, title: String, url: String }],
  },
  status: {
    type: String,
    enum: ['draft', 'scheduled', 'queued', 'sending', 'completed', 'cancelled', 'failed'],
    default: 'draft',
    index: true,
  },
  scheduledAt: Date,
  startedAt: Date,
  completedAt: Date,
  expansionDone: { type: Boolean, default: false },
  stats: {
    total: { type: Number, default: 0 },
    whatsapp: counter(),
    webPush: counter(),
  },
  createdBy: { type: Schema.Types.ObjectId, ref: 'Admin' },
}, { timestamps: true });

module.exports = mongoose.model('Campaign', CampaignSchema);