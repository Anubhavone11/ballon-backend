const mongoose = require('mongoose');

const supportTicketSchema = new mongoose.Schema({
  user:      { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  bookingId: { type: String, default: null },
  type:      { type: String, enum: ['complaint', 'refund', 'cancellation', 'payment', 'other'], default: 'other' },
  issue:     { type: String, required: true, maxlength: 1000 },
  status:    { type: String, enum: ['open', 'in_progress', 'resolved'], default: 'open' },
  source:    { type: String, default: 'botpress' },
}, { timestamps: true });

module.exports = mongoose.models.SupportTicket || mongoose.model('SupportTicket', supportTicketSchema);