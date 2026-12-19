require('dotenv').config();
const http = require('http');
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const path = require('path');
const cookieParser = require('cookie-parser');
const fs = require('fs');
const { createClient } = require('redis');
const rateLimit = require('express-rate-limit');
const { RedisStore } = require('rate-limit-redis');

// Models & Utils for Daily Order Slots
const City = require('./models/City');
const CityDailySlot = require('./models/CityDailySlot');
const { toISTDateString } = require('./utils/slotManager');

// Admin auth middleware (used to protect admin-only routes defined in this file)
const { auth } = require('./middleware/auth');

// Route Imports
const shoppingCartRoutes = require('./routes/shoppingcart');
const personalizationRoutes = require('./routes/personalization');
const shopRoutes = require('./routes/shop');
const productRoutes = require('./routes/products');
const orderRoutes = require('./routes/orders');
const authRoutes = require('./routes/auth');
const adminAuthRoutes = require('./routes/adminAuth');
const lovedRoutes = require('./routes/loved');
const wishlistRoutes = require('./routes/wishlist');
const categoryRoutes = require('./routes/category');
const featuredProductRoutes = require('./routes/featuredProduct');
const bestSellerRoutes = require('./routes/bestSeller');
const bookingRoutes = require('./routes/bookingRoutes');
const cartRoutes = require('./routes/cart');
const heroCarouselRoutes = require('./routes/heroCarousel');
const sellerRoutes = require('./routes/seller');
const couponRoutes = require('./routes/coupon');
const subCategoryRoutes = require('./routes/subCategoryRoutes');
const blogRoutes = require('./routes/blog');
const videoRoutes = require('./routes/video');
const adminBookingRoutes = require('./routes/adminBookingRoutes');
const voiceRoutes = require('./routes/voiceRoutes');
const chatRoutes = require('./routes/chatRoutes');
const bannerRoutes = require('./routes/bannerRoutes');
const addonRoutes = require('./routes/addon');
// VENDOR: vendor portal + admin vendor operations
const vendorPortalRoutes = require('./routes/vendorPortalRoutes');
const adminVendorOpsRoutes = require('./routes/adminVendorOpsRoutes');
// SALESMAN: salesman portal, admin salesman ops, vendor view of salesman bookings
const salesmanPortalRoutes = require('./routes/salesmanPortalRoutes');
const adminSalesmanRoutes = require('./routes/adminSalesmanRoutes');
const vendorSalesBookingRoutes = require('./routes/vendorSalesBookingRoutes');
// SUPPORT: Botpress support chat (logged-in customers only)
const supportRoutes = require('./routes/supportRoutes');

// Controllers & Global Services
const settingsController = require('./controllers/settingsController');
const { initSocket } = require('./socket/socketSetup');
const { startMatchmakingSweep } = require('./controllers/Matchmakingsweep');
const abandonedReminders = require('./workers/abandonedReminders');

const app = express();
app.set('trust proxy', 1);

// ─── Redis Setup (v5 compatible) ─────────────────────────────────────────────
const redisClient = createClient({
  url: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
  RESP: 2,
  socket: {
    connectTimeout: 5000,
    reconnectStrategy: (retries) => Math.min(retries * 500, 5000),
  },
});

redisClient.on('error', (err) => {
  console.error('[REDIS ERROR]', err.message);
});

redisClient.on('connect', () => {
  console.log('Redis connected successfully');
});

app.set('redisClient', redisClient);

// ─── Redis Cache Middleware ──────────────────────────────────────────────────
const cacheMiddleware = (durationInSeconds = 300) => {
  return async (req, res, next) => {
    if (req.method !== 'GET' || !redisClient.isReady) {
      return next();
    }

    const cacheKey = `cache:${req.originalUrl || req.url}`;

    try {
      const cachedData = await redisClient.get(cacheKey);

      if (cachedData) {
        console.log(`[REDIS CACHE HIT] Key: "${cacheKey}"`);
        return res.status(200).json(JSON.parse(cachedData));
      }

      console.log(`[REDIS CACHE MISS] Key: "${cacheKey}"`);

      const sendJsonResponse = res.json.bind(res);
      res.json = (body) => {
        if (res.statusCode >= 200 && res.statusCode < 300 && redisClient.isReady) {
          const stringified = JSON.stringify(body);

          redisClient.setEx(cacheKey, durationInSeconds, stringified)
            .then(() => {
              console.log(`[REDIS STORED] Key: "${cacheKey}" | TTL: ${durationInSeconds}s | Size: ${stringified.length} bytes`);
            })
            .catch((err) => {
              console.error('[REDIS SET ERROR]', err.message);
            });
        }
        return sendJsonResponse(body);
      };

      next();
    } catch (err) {
      console.error('[REDIS GET ERROR]', err.message);
      next();
    }
  };
};

// ─── Secret Checks ───────────────────────────────────────────────────────────
const requireSecret = (name) => {
  if (!process.env[name]) {
    console.error(`[FATAL] ${name} is not set in .env`);
    console.error('Generate one with: node -e "console.log(require(\'crypto\').randomBytes(64).toString(\'hex\'))"');
    process.exit(1);
  }
};
requireSecret('JWT_SECRET');          // customer + admin login tokens
requireSecret('JWT_SECRET_SELLER');
requireSecret('VENDOR_JWT_SECRET');   // must differ from JWT_SECRET_SELLER
requireSecret('SALESMAN_JWT_SECRET'); // must differ from the other two
requireSecret('SUPPORT_JWT_SECRET');  // SUPPORT: must differ from all of the above

// ─── CORS Configuration ──────────────────────────────────────────────────────
const allowedOrigins = [
  'http://localhost:5173',
  'http://localhost:5174',
  'http://localhost:5175',
  'http://localhost:8081',
  'https://decoryy.com',
  'https://www.decoryy.com',
  'https://admin.decoryy.com',
  'https://ballon-frontend.vercel.app',
  'https://ballon-frontend-psi.vercel.app',
  'https://ballon-admin-beta.vercel.app',
];

const isAllowedOrigin = (origin) =>
  !origin ||
  allowedOrigins.includes(origin) ||
  /^https:\/\/ballon-frontend-[a-z0-9-]+\.vercel\.app$/.test(origin);

app.use(cors({
  origin: function (origin, callback) {
    if (isAllowedOrigin(origin)) {
      return callback(null, true);
    }
    console.log('CORS blocked origin:', origin);
    const err = new Error('Not allowed by CORS');
    err.status = 403;
    callback(err);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin', 'Content-Length'],
  exposedHeaders: ['Content-Length', 'X-Requested-With'],
  preflightContinue: false,
  optionsSuccessStatus: 204
}));

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));
app.use(cookieParser());

// Payload size error handler
app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') {
    return res.status(413).json({
      success: false,
      message: 'Payload too large. Please reduce the size of your request.'
    });
  }
  next(err);
});

// Ensure data directories exist
const dataDir = path.join(__dirname, 'data');
const userProductDir = path.join(dataDir, 'userproduct');
const productUploadsDir = path.join(dataDir, 'products');
const sellerProfilesDir = path.join(dataDir, 'seller-profiles');
const salesmanBookingsDir = path.join(dataDir, 'salesman-bookings');

[dataDir, userProductDir, productUploadsDir, sellerProfilesDir, salesmanBookingsDir].forEach(dir => {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    console.log('Created directory:', dir);
  }
});

// Static Media Delivery
app.use('/decoryy/data/products', express.static(productUploadsDir, { maxAge: '1h' }));
app.use('/data/seller-profiles', express.static(sellerProfilesDir, { maxAge: '1h' }));

app.use('/decoryy/data', (req, res, next) => {
  const filePath = path.join(__dirname, 'data', req.path);
  const ext = path.extname(filePath).toLowerCase();

  if (ext === '.mp4') {
    res.setHeader('Content-Type', 'video/mp4');
  } else if (ext === '.png') {
    res.setHeader('Content-Type', 'image/png');
  } else if (ext === '.jpg' || ext === '.jpeg') {
    res.setHeader('Content-Type', 'image/jpeg');
  } else if (ext === '.gif') {
    res.setHeader('Content-Type', 'image/gif');
  }
  next();
}, express.static(path.join(__dirname, 'data'), {
  fallthrough: true,
  maxAge: '1h'
}));

const MONGODB_URI = process.env.MONGODB_URI;
if (!MONGODB_URI) {
  console.error('[ERROR] MONGODB_URI is not set. Refusing to start without a database connection string.');
  process.exit(1);
}

// ─── Health & Test Endpoints ─────────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'OK',
    message: 'Server is running',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    redis: redisClient.isReady ? 'connected' : 'disconnected',
    mongodb: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected'
  });
});

app.get('/test-cors', (req, res) => {
  res.status(200).json({
    message: 'CORS is working correctly',
    origin: req.headers.origin,
    timestamp: new Date().toISOString()
  });
});

// Server clock for checkout slot validation (never cached, never rate limited)
app.get('/api/time', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ now: Date.now() });
});

const PORT = process.env.PORT || 5175;
const httpServer = http.createServer(app);
const io = initSocket(httpServer);
app.set('io', io);

mongoose.set('autoIndex', true);

// ─── Mount Routes & Start Server ─────────────────────────────────────────────
async function startServer() {
  try {
    // 1. Connect Redis (optional: cache skipped and rate limiting falls back to memory)
    console.log('Connecting to Redis...');
    try {
      await redisClient.connect();
    } catch (e) {
      console.error('Redis unavailable, continuing without cache:', e.message);
    }

    const makeStore = (prefix) =>
      redisClient.isReady
        ? new RedisStore({
            sendCommand: (...args) => redisClient.sendCommand(args),
            prefix,
          })
        : undefined;

    // 2. Rate Limiters
    const globalLimiter = rateLimit({
      windowMs: 15 * 60 * 1000,
      max: 1500,
      standardHeaders: true,
      legacyHeaders: false,
      passOnStoreError: true,
      skip: (req) => req.method === 'OPTIONS',
      store: makeStore('rl:global:'),
      handler: (req, res) => {
        console.warn(`[RATE LIMIT EXCEEDED] IP: ${req.ip} exceeded general limit on ${req.originalUrl}`);
        res.status(429).json({
          success: false,
          message: 'Too many requests. Please try again in a few minutes.'
        });
      }
    });

    const authLimiter = rateLimit({
      windowMs: 15 * 60 * 1000,
      max: 50,
      skipSuccessfulRequests: true,
      standardHeaders: true,
      legacyHeaders: false,
      passOnStoreError: true,
      store: makeStore('rl:auth:'),
      handler: (req, res) => {
        console.warn(`[AUTH LIMIT EXCEEDED] IP: ${req.ip} exceeded auth attempts on ${req.originalUrl}`);
        res.status(429).json({
          success: false,
          message: 'Too many failed attempts. Please try again in a few minutes.'
        });
      }
    });

    // SUPPORT: Botpress tool calls come from Botpress servers (shared IPs),
    // so support gets its own more generous limiter and skips the global one.
    const supportLimiter = rateLimit({
      windowMs: 15 * 60 * 1000,
      max: 200,
      standardHeaders: true,
      legacyHeaders: false,
      passOnStoreError: true,
      skip: (req) => req.method === 'OPTIONS',
      store: makeStore('rl:support:'),
      handler: (req, res) =>
        res.status(429).json({ success: false, message: 'Too many requests. Please try again shortly.' }),
    });

    // 3. SUPPORT routes: mounted BEFORE the global limiter
    app.use('/api/support', supportLimiter, supportRoutes);

    // 4. Attach Global Rate Limiter
    app.use('/api/', globalLimiter);

    // 5. Attach Routes
    app.use('/api/auth', authLimiter, authRoutes);
    app.use('/api/admin/auth', authLimiter, adminAuthRoutes);
    app.use('/api/notifications', require('./routes/notifications'));

    // High-Read Cached Routes
    app.use('/api/categories', cacheMiddleware(300), categoryRoutes);
    app.use('/api/categories', subCategoryRoutes);
    app.use('/api/subcategories', cacheMiddleware(300), subCategoryRoutes);
    app.use('/api/banners', cacheMiddleware(300), bannerRoutes);
    app.use('/api/hero-carousel', cacheMiddleware(300), heroCarouselRoutes);
    app.use('/api/bestseller', cacheMiddleware(180), bestSellerRoutes);
    app.use('/api/featured-products', cacheMiddleware(180), featuredProductRoutes);
    app.use('/api/cities', cacheMiddleware(600), require('./routes/city'));
    app.use('/api/blog', cacheMiddleware(300), blogRoutes);
    app.use('/api/personalization', personalizationRoutes);

    // Dynamic & Non-cached Routes
    app.use('/api/activity-tracking', require('./routes/Activityroutes'));
    app.use('/api/shop', productRoutes);
    app.use('/api/shopping-cart', shoppingCartRoutes);
    app.use('/api/wishlist', wishlistRoutes);
    app.use('/api/products', productRoutes);
    app.use('/api/orders', orderRoutes);
    app.use('/api/admin/bookings', adminBookingRoutes);
    app.use('/api/loved', lovedRoutes);
    app.use('/api/cart', cartRoutes);
    app.use('/api/seller', sellerRoutes);
    app.use('/api/coupons', couponRoutes);
    app.use('/api/data-page', require('./routes/dataPage'));
    app.use('/api/payment', require('./routes/payment'));
    app.use('/api/withdrawal', require('./routes/withdrawal'));
    app.use('/api/commission', require('./routes/commission'));
    app.use('/api/reviews', require('./routes/reviews'));
    app.use('/api/settings', require('./routes/settings'));
    app.use('/api/msg91', require('./routes/msg91'));
    app.use('/api/pin-code-service-fees', require('./routes/pinCodeServiceFee'));
    app.use('/api/addons', addonRoutes);
    app.use('/api/videos', videoRoutes);
    app.use('/api/bookings', bookingRoutes);
    app.use('/api/voice-gateway', voiceRoutes);
    app.use('/api/chat', chatRoutes);

    // ─── Per-City, Per-Day Order Slot Routes (Public + Admin) ────────────────
    app.get('/api/slots/availability', async (req, res) => {
      res.set('Cache-Control', 'no-store');
      try {
        const cityName = String(req.query.city || '').trim();
        if (!cityName) {
          return res.status(400).json({ success: false, message: 'City is required' });
        }

        const safeCity = cityName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const cityDoc = await City.findOne({ name: new RegExp(`^${safeCity}$`, 'i') }).lean();
        if (!cityDoc) {
          return res.json({ success: true, isBookingOpen: true, defaultLimit: 10, dates: {} });
        }

        const todayStr = toISTDateString(new Date());
        const slots = await CityDailySlot.find({
          city: cityDoc.name,
          date: { $gte: todayStr },
        }).lean();

        const dates = {};
        for (const s of slots) {
          dates[s.date] = {
            maxSlots: s.maxSlots,
            bookedCount: s.bookedCount,
            remaining: Math.max(0, s.maxSlots - s.bookedCount),
            isClosed: s.isClosed,
          };
        }

        return res.json({
          success: true,
          city: cityDoc.name,
          isBookingOpen: cityDoc.isBookingOpen !== false,
          defaultLimit: cityDoc.dailyOrderLimit ?? 10,
          dates,
        });
      } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
      }
    });

    // ADMIN ONLY (auth added)
    app.put('/api/admin/slots', auth, async (req, res) => {
      try {
        const { city, date, maxSlots, isClosed } = req.body;
        if (!city || !date) {
          return res.status(400).json({ success: false, message: 'City and date (YYYY-MM-DD) are required' });
        }

        const safeCity = String(city).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const cityDoc = await City.findOne({ name: new RegExp(`^${safeCity}$`, 'i') });
        if (!cityDoc) {
          return res.status(404).json({ success: false, message: 'City not found' });
        }

        const update = {};
        if (typeof maxSlots === 'number' && maxSlots >= 0) update.maxSlots = maxSlots;
        if (typeof isClosed === 'boolean') update.isClosed = isClosed;

        const slot = await CityDailySlot.findOneAndUpdate(
          { city: cityDoc.name, date },
          {
            $set: update,
            $setOnInsert: {
              bookedCount: 0,
              ...(update.maxSlots === undefined ? { maxSlots: cityDoc.dailyOrderLimit ?? 10 } : {}),
              ...(update.isClosed === undefined ? { isClosed: false } : {}),
            },
          },
          { upsert: true, new: true }
        );

        return res.json({ success: true, slot });
      } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
      }
    });

    app.use('/api/admin/broadcast', require('./routes/adminCampaignRoutes'));

    // VENDOR: vendor portal + admin vendor tools
    // SALESMAN bookings for vendors: this MUST be mounted BEFORE '/api/vendor-portal'
    app.use('/api/vendor-portal/sales-bookings', vendorSalesBookingRoutes);
    app.use('/api/vendor-portal/auth/login', authLimiter);
    app.use('/api/vendor-portal', vendorPortalRoutes);
    app.use('/api/admin/vendor-ops', adminVendorOpsRoutes);

    // SALESMAN: portal (own login) + admin tools
    app.use('/api/salesman-portal/auth/login', authLimiter);
    app.use('/api/salesman-portal', salesmanPortalRoutes);
    app.use('/api/admin/salesman-ops', adminSalesmanRoutes);

    // ADMIN ONLY (auth added)
    app.patch('/api/admin/cities/:id/slot-settings', auth, async (req, res) => {
      try {
        const { dailyOrderLimit, isBookingOpen } = req.body;
        const update = {};
        if (typeof dailyOrderLimit === 'number' && dailyOrderLimit >= 0) update.dailyOrderLimit = dailyOrderLimit;
        if (typeof isBookingOpen === 'boolean') update.isBookingOpen = isBookingOpen;

        const city = await City.findByIdAndUpdate(req.params.id, { $set: update }, { new: true });
        if (!city) {
          return res.status(404).json({ success: false, message: 'City not found' });
        }

        if (redisClient.isReady) {
          const keys = await redisClient.keys('cache:/api/cities*').catch(() => []);
          if (keys.length) await redisClient.del(keys).catch(() => {});
        }

        return res.json({ success: true, city });
      } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
      }
    });

    app.use('/api/admin/analytics', require('./routes/analytics'));
    app.use('/api/addon-categories', require('./routes/addonCategoryRoutes'));

    // Catch-all mount for subCategoryRoutes (must stay LAST among /api routes)
    app.use('/api', subCategoryRoutes);

    // Global error handler
    app.use((err, req, res, next) => {
      console.error('Error:', err.message);
      const status = err.status || err.statusCode || 500;
      res.status(status).json({
        success: false,
        message: status === 500 ? 'Something went wrong!' : err.message,
        error: process.env.NODE_ENV === 'development' ? err.message : undefined
      });
    });

    // 6. Connect MongoDB
    console.log('Connecting to MongoDB...');
    await mongoose.connect(MONGODB_URI, {
      serverSelectionTimeoutMS: 15000,
      socketTimeoutMS: 45000,
    });
    console.log('MongoDB connected successfully');

    try {
      await settingsController.initializeDefaultSettings();
      console.log('Default settings initialized successfully');
    } catch (error) {
      console.error('Failed to initialize default settings:', error);
    }

    startMatchmakingSweep();
    console.log('Matchmaking sweep job started');

    // ─── Safe cleanup of abandoned online payments ───────────────────────────
    // Every 5 minutes: for unpaid PhonePe drafts older than 25 minutes, ask PhonePe
    // what happened. Paid -> confirm the order. Failed/never paid -> delete the draft
    // and free the city slot. PhonePe unreachable -> leave it for the next run.
    // Set RUN_PAYMENT_CLEANUP=false in .env on any extra instance so only one runs it.
    if (process.env.RUN_PAYMENT_CLEANUP !== 'false') {
      const { expireAbandonedOnlineOrders } = require('./controllers/phonepeController');
      let cleanupRunning = false;
      const runPaymentCleanup = async () => {
        if (cleanupRunning) return; // never overlap two runs
        cleanupRunning = true;
        try {
          await expireAbandonedOnlineOrders();
        } catch (e) {
          console.error('[Cleanup] run failed:', e.message);
        } finally {
          cleanupRunning = false;
        }
      };
      setTimeout(runPaymentCleanup, 30 * 1000);
      setInterval(runPaymentCleanup, 5 * 60 * 1000);
      console.log('Abandoned online payment cleanup job started');
    }

    if (process.env.RUN_CAMPAIGN_WORKER !== 'false') {
      require('./workers/campaignWorker')
        .startCampaignWorkers()
        .catch((e) => console.error('Campaign worker failed to start:', e.message));
    }

    // 7. Listen on HTTP Port
    httpServer.listen(PORT, () => {
      console.log(`Server is running on port ${PORT}`);
      console.log('Server is ready to accept requests');
    });
  } catch (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
}

startServer();