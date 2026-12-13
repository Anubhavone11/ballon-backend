const mongoose = require('mongoose');
const Product = require('../models/Product');
const City = require('../models/City');
const CityDailySlot = require('../models/CityDailySlot');
const Order = require('../models/Order');
const Booking = require('../models/Booking');
const SupportTicket = require('../models/SupportTicket');
const { toISTDateString } = require('../utils/slotManager');

const loadOptional = (name, path) => {
  if (mongoose.models[name]) return mongoose.models[name];
  try {
    return require(path);
  } catch {
    return null;
  }
};

const User = loadOptional('User', '../models/User');
const Category = loadOptional('Category', '../models/Category');
const Addon = loadOptional('Addon', '../models/Addon');
const Coupon = loadOptional('Coupon', '../models/coupon') || loadOptional('Coupon', '../models/Coupon');
const PinCodeServiceFee = loadOptional('PinCodeServiceFee', '../models/PinCodeServiceFee');
const Settings = loadOptional('Settings', '../models/Settings');
const Review = loadOptional('Review', '../models/Review');
const Usercart = loadOptional('Usercart', '../models/Usercart') || loadOptional('Cart', '../models/Cart');
const Wishlist = loadOptional('Wishlist', '../models/Wishlist');
const Seller = loadOptional('Seller', '../models/Seller');
const DataPage = loadOptional('DataPage', '../models/DataPage');

const cleanDigits = (v) => {
  const d = String(v || '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) return d.slice(2);
  if (d.length === 11 && d.startsWith('0')) return d.slice(1);
  return d;
};

const formatDateIST = (d) => {
  if (!d) return 'Not scheduled';
  try {
    return new Date(d).toLocaleDateString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      timeZone: 'Asia/Kolkata',
    });
  } catch {
    return String(d);
  }
};

const humanizeStatus = (s) =>
  String(s || 'pending')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());

function getISTDateWithOffset(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 24 * 60 * 60 * 1000);
  try {
    return toISTDateString(d);
  } catch {
    const ist = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
    return ist.toISOString().slice(0, 10);
  }
}

const toolDefinitions = [
  {
    type: 'function',
    function: {
      name: 'checkSlotAndAreaAvailability',
      description:
        'Check exact checkout slot availability for today and upcoming days in a city, plus pincode serviceability and active decorator availability.',
      parameters: {
        type: 'object',
        properties: {
          city: { type: 'string', description: 'City name e.g. Patna, Arrah' },
          pincode: { type: 'string', description: 'Optional 6-digit pincode e.g. 800001' },
          date: { type: 'string', description: 'Optional specific date in YYYY-MM-DD format' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'searchCatalog',
      description:
        'Search Decoryy decoration packages by keyword, occasion, budget, or city. Returns top 3 best matches with product links, and supports offset for "show more" requests.',
      parameters: {
        type: 'object',
        properties: {
          keyword: { type: 'string', description: 'e.g., birthday, anniversary, annaprashan, haldi, baby welcome' },
          maxPrice: { type: 'number', description: 'Maximum price in INR' },
          minPrice: { type: 'number', description: 'Minimum price in INR' },
          city: { type: 'string', description: 'City name e.g. Patna' },
          offset: {
            type: 'number',
            description: 'Number of packages to skip when user asks to show more (default 0, next page 3, then 6)',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getPackageFullInfo',
      description:
        'Get complete details, inclusions, pricing, reviews, and matching add-ons for a specific decoration package',
      parameters: {
        type: 'object',
        properties: {
          packageName: { type: 'string', description: 'Name or keyword of the package' },
        },
        required: ['packageName'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getMyAccountContext',
      description:
        'Get the logged-in customer own profile, saved cart items, wishlist items, and all recent orders & bookings (including paymentMethod, upfrontPaid, and COD status).',
      parameters: {
        type: 'object',
        properties: {
          section: {
            type: 'string',
            enum: ['all', 'orders', 'profile', 'cart', 'wishlist'],
            description: 'Which section of the logged-in user account to inspect',
          },
          referenceId: {
            type: 'string',
            description: 'Optional order/booking code like DEC-1024 or BKG-10C277',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getOffersAndStorePolicies',
      description:
        'Get active public coupon codes, COD upfront rules, served cities list, and official store policies from database',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'createSupportTicket',
      description:
        'Create an official customer support ticket in Decoryy admin panel for cancellations, refunds, complaints, or payment issues. Always check getMyAccountContext first before cancelling so paymentMethod (COD vs Online) and upfrontPaid are verified.',
      parameters: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            enum: ['complaint', 'refund', 'cancellation', 'payment', 'other'],
          },
          bookingId: { type: 'string', description: 'Order or booking reference code' },
          issue: { type: 'string', description: 'Clear description of the issue including payment method & upfront paid' },
        },
        required: ['type', 'issue'],
      },
    },
  },
];

async function resolveVerifiedUser(customerId) {
  if (!customerId || !User || !mongoose.Types.ObjectId.isValid(customerId)) return null;
  return User.findById(customerId)
    .select('name email phone mobile city address')
    .lean();
}

async function executeSupportTool(name, args = {}, { customerId }) {
  try {
    switch (name) {
      case 'checkSlotAndAreaAvailability': {
        const todayStr = getISTDateWithOffset(0);
        const upcomingDates = [0, 1, 2, 3, 4].map((offset) => getISTDateWithOffset(offset));
        if (args.date && /^\d{4}-\d{2}-\d{2}$/.test(args.date) && !upcomingDates.includes(args.date)) {
          upcomingDates.unshift(args.date);
        }

        const missingDetailsNeeded = [];
        if (!args.city) missingDetailsNeeded.push('city');
        if (!args.pincode) missingDetailsNeeded.push('6-digit pincode');

        let pincodeResult = null;
        if (args.pincode && PinCodeServiceFee) {
          const cleanPin = String(args.pincode).replace(/\D/g, '').slice(0, 6);
          const pinDoc = await PinCodeServiceFee.findOne({
            pinCode: cleanPin,
            isActive: { $ne: false },
          }).lean();

          pincodeResult = pinDoc
            ? {
                pincode: cleanPin,
                serviceable: true,
                extraServiceFee: `₹${pinDoc.fee ?? pinDoc.serviceFee ?? 0}`,
              }
            : {
                pincode: cleanPin,
                serviceable: false,
                note: 'Not in special pincode fee table; standard city coverage still applies if city is active.',
              };
        }

        if (!args.city) {
          const activeCities = await City.find({ isActive: { $ne: false } })
            .select('name isBookingOpen -_id')
            .lean();
          return {
            todayIST: todayStr,
            pincodeResult,
            activeCities: activeCities.map((c) => c.name),
            missingDetailsNeeded,
          };
        }

        const safeCity = String(args.city).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const cityDoc = await City.findOne({ name: new RegExp(`^${safeCity}$`, 'i') }).lean();

        if (!cityDoc) {
          const allCities = await City.find({ isActive: { $ne: false } }).select('name -_id').lean();
          return {
            city: args.city,
            isCityServed: false,
            availableCities: allCities.map((c) => c.name),
            pincodeResult,
          };
        }

        const isBookingOpen = cityDoc.isBookingOpen !== false;
        const defaultLimit = cityDoc.dailyOrderLimit ?? 10;

        const slotDocs = await CityDailySlot.find({
          city: new RegExp(`^${safeCity}$`, 'i'),
          date: { $gte: todayStr },
        }).lean();

        const slotMap = {};
        for (const s of slotDocs) {
          const key =
            typeof s.date === 'string'
              ? s.date.slice(0, 10)
              : getISTDateWithOffset(Math.round((new Date(s.date) - Date.now()) / 86400000));
          slotMap[key] = s;
        }

        const schedule = upcomingDates.map((dateStr) => {
          const record = slotMap[dateStr];
          const maxSlots = record?.maxSlots ?? defaultLimit;
          const bookedCount = record?.bookedCount ?? 0;
          const isClosed = record?.isClosed === true || !isBookingOpen;
          const remaining = isClosed ? 0 : Math.max(0, maxSlots - bookedCount);

          return {
            date: dateStr,
            label: dateStr === todayStr ? 'Today' : dateStr === getISTDateWithOffset(1) ? 'Tomorrow' : dateStr,
            slotsAvailable: !isClosed && remaining > 0,
            remainingSlots: remaining,
            status: isClosed ? 'Closed' : remaining > 0 ? `Open (${remaining} slots left)` : 'Full',
          };
        });

        let activeDecoratorsCount = null;
        if (Seller) {
          activeDecoratorsCount = await Seller.countDocuments({
            city: new RegExp(`^${safeCity}$`, 'i'),
            isActive: { $ne: false },
          }).catch(() => null);
        }

        return {
          todayIST: todayStr,
          city: cityDoc.name,
          isBookingOpen,
          activeDecoratorsInCity: activeDecoratorsCount,
          schedule,
          pincodeResult,
          missingDetailsNeeded,
        };
      }

      // 2. SCHEMA-SAFE PAGINATED TOP-3 CATALOG SEARCH (Handles ObjectId[] cities cleanly)
      case 'searchCatalog': {
        const limit = 3;
        const offset = Math.max(0, Number(args.offset) || 0);
        const andConditions = [{ isActive: { $ne: false } }];

        if (args.keyword) {
          const safe = String(args.keyword).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          andConditions.push({
            $or: [
              { name: new RegExp(safe, 'i') },
              { title: new RegExp(safe, 'i') },
              { description: new RegExp(safe, 'i') },
            ],
          });
        }

        if (args.maxPrice || args.minPrice) {
          const priceCond = {};
          if (args.minPrice) priceCond.$gte = Number(args.minPrice);
          if (args.maxPrice) priceCond.$lte = Number(args.maxPrice);
          andConditions.push({
            $or: [{ price: priceCond }, { discountPrice: { ...priceCond, $gt: 0 } }],
          });
        }

        // Resolve City ObjectId first so Mongoose never throws CastError on Product.cities
        if (args.city && Product.schema.path('cities')) {
          const safeCity = String(args.city).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const cityDoc = await City.findOne({ name: new RegExp(`^${safeCity}$`, 'i') })
            .select('_id name')
            .lean();

          const citiesPath = Product.schema.path('cities');
          const casterType = citiesPath?.caster?.instance || citiesPath?.instance;

          if (casterType === 'ObjectId' || casterType === 'ObjectID') {
            if (cityDoc?._id) {
              andConditions.push({
                $or: [
                  { cities: { $exists: false } },
                  { cities: { $size: 0 } },
                  { cities: cityDoc._id },
                ],
              });
            }
          } else if (casterType === 'String') {
            andConditions.push({
              $or: [
                { cities: { $exists: false } },
                { cities: { $size: 0 } },
                { cities: new RegExp(safeCity, 'i') },
              ],
            });
          }
        }

        const filter = andConditions.length > 1 ? { $and: andConditions } : andConditions[0];

        const [totalMatching, products, categories] = await Promise.all([
          Product.countDocuments(filter),
          Product.find(filter)
            .select('name title price discountPrice regularPrice _id')
            .sort({ isFeatured: -1, createdAt: -1 })
            .skip(offset)
            .limit(limit)
            .lean(),
          Category
            ? Category.find({ isActive: { $ne: false } }).select('name -_id').limit(10).lean().catch(() => [])
            : [],
        ]);

        const hasMore = offset + products.length < totalMatching;

        return {
          showingRange: products.length
            ? `${offset + 1} to ${offset + products.length} of ${totalMatching}`
            : '0',
          totalMatching,
          hasMore,
          nextOffset: hasMore ? offset + limit : null,
          packages: products.map((p) => ({
            name: p.name || p.title,
            price: `₹${p.discountPrice && p.discountPrice < p.price ? p.discountPrice : p.price}`,
            link: `/product/${p._id}`,
          })),
          allCategories: categories.map((c) => c.name),
        };
      }

      case 'getPackageFullInfo': {
        const safe = String(args.packageName || '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const item = await Product.findOne({
          isActive: { $ne: false },
          $or: [{ name: new RegExp(safe, 'i') }, { title: new RegExp(safe, 'i') }],
        })
          .select('name title price discountPrice regularPrice description inclusions highlights _id')
          .lean();

        if (!item) {
          return {
            found: false,
            message: `No package found matching "${args.packageName}". Ask the user for their occasion or budget.`,
          };
        }

        const [addons, reviews] = await Promise.all([
          Addon ? Addon.find({ isActive: true }).select('name price -_id').limit(5).lean().catch(() => []) : [],
          Review
            ? Review.find({ $or: [{ productId: item._id }, { product: item._id }] })
                .select('rating comment userName -_id')
                .limit(3)
                .lean()
                .catch(() => [])
            : [],
        ]);

        return {
          found: true,
          name: item.name || item.title,
          price: `₹${item.discountPrice && item.discountPrice < item.price ? item.discountPrice : item.price}`,
          regularPrice: item.regularPrice ? `₹${item.regularPrice}` : null,
          description: item.description,
          inclusions: item.inclusions || item.highlights || [],
          availableAddons: addons.map((a) => `${a.name} (₹${a.price})`),
          recentReviews: reviews,
          link: `/product/${item._id}`,
        };
      }

      case 'getMyAccountContext': {
        if (!customerId) {
          return {
            authRequired: true,
            message: 'User is not logged in. Politely ask them to log in to view orders, cart, wishlist, or account details.',
          };
        }

        const userDoc = await resolveVerifiedUser(customerId);
        const userObjId = mongoose.Types.ObjectId.isValid(customerId)
          ? new mongoose.Types.ObjectId(customerId)
          : null;
        const userIdStr = String(customerId);
        const userEmail = userDoc?.email ? String(userDoc.email).toLowerCase().trim() : null;
        const userPhone = cleanDigits(userDoc?.phone || userDoc?.mobile || '');
        const section = args.section || 'all';

        const response = {
          accountHolderName: userDoc?.name || 'Customer',
        };

        if (section === 'all' || section === 'profile') {
          response.profile = {
            name: userDoc?.name,
            email: userDoc?.email || 'Not set',
            phone: userDoc?.phone || userDoc?.mobile || 'Not set',
            city: userDoc?.city || userDoc?.address?.city || 'Not set',
          };
        }

        if (section === 'all' || section === 'orders') {
          const records = [];

          // 1. Web / Salesman Orders
          const orderClauses = [];
          if (userEmail) orderClauses.push({ email: userEmail });
          if (userPhone.length >= 10) orderClauses.push({ phone: userPhone }, { whatsappPhone: userPhone });

          if (orderClauses.length > 0) {
            const orderQuery = { $or: orderClauses };
            if (args.referenceId) {
              const safeRef = String(args.referenceId).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              orderQuery.$and = [{ customOrderId: new RegExp(safeRef, 'i') }];
            }

            const orders = await Order.find(orderQuery)
              .select(
                'customOrderId orderStatus paymentStatus paymentMethod finalTotal totalAmount upfrontAmount remainingAmount scheduledDelivery timeSlot address.city items cancelReason createdAt'
              )
              .sort({ createdAt: -1 })
              .limit(5)
              .lean();

            for (const o of orders) {
              const isCOD =
                String(o.paymentMethod || '').toLowerCase() === 'cod' ||
                String(o.paymentMethod || '').toLowerCase() === 'cash';
              const upfrontPaid = Number(o.upfrontAmount || 0);
              const total = Number(o.finalTotal || o.totalAmount || 0);

              records.push({
                type: 'Order',
                reference: o.customOrderId || `ORD-${String(o._id).slice(-6).toUpperCase()}`,
                status: humanizeStatus(o.orderStatus),
                paymentMethod: isCOD ? 'COD (Cash on Delivery)' : humanizeStatus(o.paymentMethod),
                paymentStatus: humanizeStatus(o.paymentStatus),
                totalAmount: `₹${total}`,
                amountActuallyPaidOnline: isCOD
                  ? `₹${upfrontPaid} (COD upfront paid; ₹${o.remainingAmount ?? Math.max(0, total - upfrontPaid)} payable on delivery)`
                  : o.paymentStatus === 'completed'
                  ? `₹${total} (Paid in full)`
                  : `₹${upfrontPaid}`,
                refundEligibilityNote: isCOD
                  ? upfrontPaid > 0
                    ? `COD order: refund policy applies ONLY to the ₹${upfrontPaid} upfront paid (not the unpaid ₹${o.remainingAmount} cash balance).`
                    : 'COD order with ₹0 paid upfront: no online payment was collected, so cancellation incurs ₹0 refund deduction.'
                  : 'Prepaid online order: standard 100% (48h+) / 50% (24–48h) / 0% (<24h) refund policy applies to amount paid.',
                date: formatDateIST(o.scheduledDelivery || o.createdAt),
                timeSlot: o.timeSlot || 'Standard slot',
                city: o.address?.city || '',
                items: (o.items || []).map((i) => `${i.name} (x${i.quantity})`),
              });
            }
          }

          // 2. Instant & Scheduled Bookings
          const bookingClauses = [];
          if (userObjId) bookingClauses.push({ userId: userObjId });
          if (userPhone.length >= 10) bookingClauses.push({ customerPhone: new RegExp(`${userPhone}$`) });

          if (bookingClauses.length > 0) {
            const bookings = await Booking.find({ $or: bookingClauses })
              .select(
                'bookingType status paymentStatus paymentMethod estimatedPrice finalPrice scheduledTime serviceDetails.decorType serviceDetails.eventType pickupLocation.city createdAt'
              )
              .sort({ createdAt: -1 })
              .limit(5)
              .lean();

            for (const b of bookings) {
              const shortCode = `BKG-${String(b._id).slice(-6).toUpperCase()}`;
              if (args.referenceId && !shortCode.toLowerCase().includes(String(args.referenceId).toLowerCase())) {
                continue;
              }
              const isCOD =
                String(b.paymentMethod || '').toLowerCase() === 'cod' ||
                String(b.paymentMethod || '').toLowerCase() === 'cash';
              const total = Number(b.finalPrice || b.estimatedPrice || 0);
              const isPaid = b.paymentStatus === 'paid';

              records.push({
                type: b.bookingType === 'instant' ? 'Instant Decor' : 'Scheduled Decor',
                reference: shortCode,
                status: humanizeStatus(b.status),
                paymentMethod: isCOD ? 'COD' : humanizeStatus(b.paymentMethod || 'Pending'),
                paymentStatus: humanizeStatus(b.paymentStatus),
                totalAmount: `₹${total}`,
                amountActuallyPaidOnline: isPaid ? `₹${total}` : '₹0 (Unpaid / Pending)',
                refundEligibilityNote: !isPaid
                  ? 'Payment status is Pending/Unpaid (₹0 paid so far), so no amount was deducted to refund.'
                  : 'Paid booking: standard 100% (48h+) / 50% (24–48h) / 0% (<24h) refund policy applies.',
                date: formatDateIST(b.scheduledTime || b.createdAt),
                decorType: b.serviceDetails?.decorType || b.serviceDetails?.eventType || 'Custom Decor',
                city: b.pickupLocation?.city || '',
              });
            }
          }

          response.ordersAndBookings = records.length ? records : 'No orders or bookings found on this account.';
        }

        // 3. Cart
        if ((section === 'all' || section === 'cart') && Usercart && userObjId) {
          const cartQuery = {
            $or: [{ userId: userObjId }, { userId: userIdStr }, { user: userObjId }, { user: userIdStr }],
          };
          const cartDocs = await Usercart.find(cartQuery).lean();
          let cartCount = 0;
          for (const doc of cartDocs) {
            if (Array.isArray(doc.items)) {
              cartCount += doc.items.reduce((sum, item) => sum + (Number(item.quantity) || 1), 0);
            } else {
              cartCount += Number(doc.quantity) || 1;
            }
          }
          response.cartItemCount = cartCount;
          response.cartLink = '/cart';
        }

        // 4. Wishlist
        if ((section === 'all' || section === 'wishlist') && Wishlist && userObjId) {
          const wishQuery = {
            $or: [{ userId: userObjId }, { userId: userIdStr }, { user: userObjId }, { user: userIdStr }],
          };
          const wishDocs = await Wishlist.find(wishQuery).lean();
          let wishCount = 0;
          for (const doc of wishDocs) {
            if (Array.isArray(doc.products)) wishCount += doc.products.length;
            else if (Array.isArray(doc.items)) wishCount += doc.items.length;
            else if (Array.isArray(doc.wishlist)) wishCount += doc.wishlist.length;
            else if (doc.productId || doc.product) wishCount += 1;
          }
          response.wishlistItemCount = wishCount;
          response.wishlistLink = '/wishlist';
        }

        return response;
      }

      case 'getOffersAndStorePolicies': {
        const now = new Date();
        const [coupons, cities, settingsDoc, policyPages] = await Promise.all([
          Coupon
            ? Coupon.find({
                isActive: true,
                isPublic: { $ne: false },
                $or: [{ expiryDate: { $gte: now } }, { expiryDate: null }],
              })
                .select('code discountType discountValue minOrderAmount -_id')
                .limit(5)
                .lean()
                .catch(() => [])
            : [],
          City.find({ isActive: { $ne: false } }).select('name isBookingOpen dailyOrderLimit -_id').lean(),
          Settings ? Settings.findOne().select('codUpfrontAmount -_id').lean().catch(() => null) : null,
          DataPage ? DataPage.find().select('title slug -_id').limit(6).lean().catch(() => []) : [],
        ]);

        return {
          activeCoupons: coupons.length ? coupons : 'No public promo codes active right now.',
          servedCities: cities.map((c) => `${c.name} (${c.isBookingOpen === false ? 'Paused' : 'Open'})`),
          codUpfrontAmount: settingsDoc?.codUpfrontAmount ? `₹${settingsDoc.codUpfrontAmount}` : 'Standard advance applies',
          policyPages,
        };
      }

      case 'createSupportTicket': {
        if (!customerId || !mongoose.Types.ObjectId.isValid(customerId)) {
          return {
            authRequired: true,
            message: 'Ask the customer to log in first so an official ticket can be linked to their account.',
          };
        }

        const tenMinsAgo = new Date(Date.now() - 10 * 60 * 1000);
        const existing = await SupportTicket.findOne({
          user: new mongoose.Types.ObjectId(customerId),
          type: args.type || 'other',
          status: 'open',
          createdAt: { $gte: tenMinsAgo },
        }).lean();

        if (existing) {
          return {
            alreadyExists: true,
            ticketCode: `TKT-${String(existing._id).slice(-6).toUpperCase()}`,
            message: 'An open support ticket already exists for this request.',
          };
        }

        const ticket = await SupportTicket.create({
          user: new mongoose.Types.ObjectId(customerId),
          bookingId: args.bookingId ? String(args.bookingId).trim() : null,
          type: args.type || 'other',
          issue: String(args.issue || '').slice(0, 950),
          status: 'open',
          source: 'ai_assistant',
        });

        return {
          created: true,
          ticketCode: `TKT-${String(ticket._id).slice(-6).toUpperCase()}`,
          status: 'Open',
          message: 'Official support ticket logged in Decoryy admin panel.',
        };
      }

      default:
        return { error: 'Unknown tool' };
    }
  } catch (toolErr) {
    console.error(`[SUPPORT TOOL ERROR] ${name}:`, toolErr.message);
    return { error: 'Database lookup briefly unavailable.' };
  }
}

module.exports = { toolDefinitions, executeSupportTool, getISTDateWithOffset };