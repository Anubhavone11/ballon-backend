const { Queue } = require('bullmq');
const IORedis = require('ioredis');

const connection = new IORedis(process.env.REDIS_URL || 'redis://127.0.0.1:6379', {
  maxRetriesPerRequest: null, // required by BullMQ
});

const base = { connection };

exports.connection = connection;

exports.dispatchQueue = new Queue('campaign-dispatch', {
  ...base,
  defaultJobOptions: { removeOnComplete: 100, removeOnFail: 500 },
});

exports.webQueue = new Queue('campaign-web', {
  ...base,
  defaultJobOptions: { attempts: 3, backoff: { type: 'exponential', delay: 3000 }, removeOnComplete: true, removeOnFail: 500 },
});

exports.waQueue = new Queue('campaign-wa', {
  ...base,
  defaultJobOptions: { attempts: 5, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: 1000 },
});