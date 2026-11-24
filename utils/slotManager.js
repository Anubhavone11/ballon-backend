const City = require('../models/City');
const CityDailySlot = require('../models/CityDailySlot');

const toISTDateString = (isoDate) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(isoDate));
  const g = (t) => parts.find((p) => p.type === t).value;
  return `${g('year')}-${g('month')}-${g('day')}`;
};

const reserveCitySlot = async (cityName, scheduledDelivery) => {
  if (!cityName || !scheduledDelivery) return null;
  const dateStr = toISTDateString(scheduledDelivery);

  const safeCity = String(cityName).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const cityDoc = await City.findOne({ name: new RegExp(`^${safeCity}$`, 'i') });

  if (!cityDoc || cityDoc.isBookingOpen === false) {
    const err = new Error(`Bookings are currently closed for ${cityName}.`);
    err.status = 400;
    err.code = 'CITY_CLOSED';
    throw err;
  }

  await CityDailySlot.updateOne(
    { city: cityDoc.name, date: dateStr },
    {
      $setOnInsert: {
        maxSlots: cityDoc.dailyOrderLimit ?? 10,
        bookedCount: 0,
        isClosed: false,
      },
    },
    { upsert: true }
  );

  const reserved = await CityDailySlot.findOneAndUpdate(
    {
      city: cityDoc.name,
      date: dateStr,
      isClosed: false,
      $expr: { $lt: ['$bookedCount', '$maxSlots'] },
    },
    { $inc: { bookedCount: 1 } },
    { new: true }
  );

  if (!reserved) {
    const err = new Error(
      `All decoration slots for ${cityDoc.name} on ${dateStr} are full. Please choose another date.`
    );
    err.status = 409;
    err.code = 'SLOTS_FULL';
    throw err;
  }

  return { city: cityDoc.name, date: dateStr };
};

const releaseCitySlot = async (cityName, scheduledDelivery) => {
  if (!cityName || !scheduledDelivery) return;
  const dateStr = toISTDateString(scheduledDelivery);
  const safeCity = String(cityName).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  await CityDailySlot.updateOne(
    { city: new RegExp(`^${safeCity}$`, 'i'), date: dateStr, bookedCount: { $gt: 0 } },
    { $inc: { bookedCount: -1 } }
  ).catch((err) => console.error('[Slot] Failed to release slot:', err.message));
};

module.exports = {
  toISTDateString,
  reserveCitySlot,
  releaseCitySlot,
};