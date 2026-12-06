const express = require('express');
const { BetaAnalyticsDataClient } = require('@google-analytics/data');
const { GoogleAuth } = require('google-auth-library');
const { authenticateToken, isAdmin } = require('../middleware/auth');

const router = express.Router();

const { GA_PROPERTY_ID, GA_CLIENT_EMAIL, GA_PRIVATE_KEY } = process.env;
const configured = !!(GA_PROPERTY_ID && GA_CLIENT_EMAIL && GA_PRIVATE_KEY);

const client = configured
  ? new BetaAnalyticsDataClient({
      auth: new GoogleAuth({
        credentials: {
          client_email: GA_CLIENT_EMAIL,
          private_key: GA_PRIVATE_KEY.replace(/\\n/g, '\n'),
        },
        scopes: ['https://www.googleapis.com/auth/analytics.readonly'],
      }),
    })
  : null;

const property = `properties/${GA_PROPERTY_ID}`;
const num = (v) => Number(v || 0);

router.get('/overview', authenticateToken, isAdmin, async (req, res) => {
  if (!configured) {
    return res.status(503).json({ success: false, message: 'Analytics is not configured on the server' });
  }

  const days = [7, 14, 28, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 7;
  const redis = req.app.get('redisClient');
  const cacheKey = `ga:overview:v2:${days}`;

  try {
    if (redis?.isReady) {
      const hit = await redis.get(cacheKey).catch(() => null);
      if (hit) return res.json(JSON.parse(hit));
    }

    const current = { startDate: `${days - 1}daysAgo`, endDate: 'today' };
    const previous = { startDate: `${days * 2 - 1}daysAgo`, endDate: `${days}daysAgo` };

    const [
      [totalsRes],
      [dailyRes],
      [countryRes],
      [platformRes],
      [screensRes],
      [rtTotalRes],
      [rtMinutesRes],
    ] = await Promise.all([
      client.runReport({
        property,
        dateRanges: [current, previous],
        metrics: [
          { name: 'activeUsers' },
          { name: 'newUsers' },
          { name: 'sessions' },
          { name: 'screenPageViews' },
        ],
      }),
      client.runReport({
        property,
        dateRanges: [current],
        dimensions: [{ name: 'date' }],
        metrics: [
          { name: 'activeUsers' },
          { name: 'newUsers' },
          { name: 'sessions' },
          { name: 'screenPageViews' },
        ],
        orderBys: [{ dimension: { dimensionName: 'date' } }],
      }),
      client.runReport({
        property,
        dateRanges: [current],
        dimensions: [{ name: 'country' }],
        metrics: [{ name: 'activeUsers' }],
        orderBys: [{ metric: { metricName: 'activeUsers' }, desc: true }],
        limit: 6,
      }),
      client.runReport({
        property,
        dateRanges: [current],
        dimensions: [{ name: 'platform' }],
        metrics: [{ name: 'activeUsers' }],
        orderBys: [{ metric: { metricName: 'activeUsers' }, desc: true }],
        limit: 5,
      }),
      client.runReport({
        property,
        dateRanges: [current],
        dimensions: [{ name: 'unifiedScreenName' }],
        metrics: [{ name: 'screenPageViews' }],
        orderBys: [{ metric: { metricName: 'screenPageViews' }, desc: true }],
        limit: 10,
      }),
      client.runRealtimeReport({ property, metrics: [{ name: 'activeUsers' }] }),
      client.runRealtimeReport({
        property,
        dimensions: [{ name: 'minutesAgo' }],
        metrics: [{ name: 'activeUsers' }],
      }),
    ]);

    // Totals: with 2 date ranges, each row is tagged date_range_0 / date_range_1
    const pick = (tag) => {
      const row = (totalsRes.rows || []).find((r) => r.dimensionValues?.[0]?.value === tag);
      const m = (i) => num(row?.metricValues?.[i]?.value);
      return { activeUsers: m(0), newUsers: m(1), sessions: m(2), views: m(3) };
    };

    // Per-minute realtime: fill all 30 minutes (29 = oldest, 0 = now)
    const minuteMap = {};
    (rtMinutesRes.rows || []).forEach((r) => {
      minuteMap[num(r.dimensionValues[0].value)] = num(r.metricValues[0].value);
    });
    const realtimeMinutes = Array.from({ length: 30 }, (_, i) => ({
      minute: 29 - i,
      users: minuteMap[29 - i] || 0,
    }));

    const list = (rep, key) =>
      (rep.rows || []).map((r) => ({
        name: r.dimensionValues[0].value || '(not set)',
        [key]: num(r.metricValues[0].value),
      }));

    const payload = {
      success: true,
      days,
      totals: pick('date_range_0'),
      previous: pick('date_range_1'),
      realtime: {
        total: num(rtTotalRes.rows?.[0]?.metricValues?.[0]?.value),
        minutes: realtimeMinutes,
      },
      daily: (dailyRes.rows || []).map((r) => ({
        date: r.dimensionValues[0].value, // YYYYMMDD
        users: num(r.metricValues?.[0]?.value),
        newUsers: num(r.metricValues?.[1]?.value),
        sessions: num(r.metricValues?.[2]?.value),
        views: num(r.metricValues?.[3]?.value),
      })),
      countries: list(countryRes, 'users'),
      platforms: list(platformRes, 'users'),
      screens: list(screensRes, 'views'),
      fetchedAt: new Date().toISOString(),
    };

    if (redis?.isReady) {
      redis.setEx(cacheKey, 60, JSON.stringify(payload)).catch(() => {});
    }

    return res.json(payload);
  } catch (err) {
    console.error('[GA ERROR]', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch analytics. Check the service account access and the Property ID.',
    });
  }
});

module.exports = router;