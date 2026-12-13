// Moves ONLY Cloudinary files into your existing R2 folders and updates MongoDB.
//   node migrate-cloudinary.js                          count only
//   node migrate-cloudinary.js --apply                  migrate
//   node migrate-cloudinary.js --apply --include-orders also fix old orders
//   node migrate-cloudinary.js --rollback <backup.json> restore old links
require("dotenv").config();
const mongoose = require("mongoose");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { S3Client, PutObjectCommand } = require("@aws-sdk/client-s3");
const { EJSON } = mongoose.mongo.BSON;

const NEW_DOMAIN = "https://images.decoryy.com";
const BACKUP_DIR = path.join(__dirname, "r2-domain-backups");

// collection -> existing R2 folder
const FOLDERS = {
  products: "products",
  addons: "addons",
  categories: "categories",
  subcategories: "subcategories",
  bookings: "booking-completion",
  sellers: "seller-profiles"
};

const CLOUDINARY = /https?:\/\/(?:[\w-]+\.)*cloudinary\.com\/[^"'<>\\]+?(?=$|["'<>\\]|\s+https?:|\s*$)/gi;

// Calls fn(url, fieldName) for each Cloudinary link, returns the updated copy
function mapUrls(value, field, fn) {
  if (typeof value === "string") {
    return value.replace(CLOUDINARY, (url) => fn(url, field));
  }
  if (Array.isArray(value)) return value.map((v) => mapUrls(v, field, fn));
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, mapUrls(v, field ? `${field}.${k}` : k, fn)])
    );
  }
  return value;
}

function folderFor(collection, field) {
  if (collection === "orders") return field.startsWith("addOns") ? "addons" : "products";
  return FOLDERS[collection];
}

function createR2() {
  for (const name of ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET"]) {
    if (!process.env[name]) throw new Error(`${name} missing in .env`);
  }
  return new S3Client({
    region: "auto",
    endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: process.env.R2_ACCESS_KEY_ID,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY
    }
  });
}

async function copyToR2(r2, url, folder) {
  const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  const type = (res.headers.get("content-type") || "").split(";")[0];
  if (!/^(image|video)\//.test(type)) throw new Error(`not an image/video: ${type}`);

  // Same folder as your other files. The short hash stops name clashes.
  const file = path.posix.basename(decodeURIComponent(new URL(url).pathname));
  const ext = path.posix.extname(file) || "." + type.split("/")[1].split("+")[0];
  const name = path.posix.basename(file, path.posix.extname(file));
  const hash = crypto.createHash("sha1").update(url).digest("hex").slice(0, 8);
  const key = `${folder}/${name}-${hash}${ext}`;

  await r2.send(new PutObjectCommand({
    Bucket: process.env.R2_BUCKET,
    Key: key,
    Body: Buffer.from(await res.arrayBuffer()),
    ContentType: type
  }));

  const newUrl = NEW_DOMAIN + "/" + key.split("/").map(encodeURIComponent).join("/");
  const check = await fetch(newUrl, { method: "HEAD", signal: AbortSignal.timeout(30000) });
  if (!check.ok) throw new Error(`new URL not reachable: HTTP ${check.status}`);
  return newUrl;
}

async function migrate(db, apply, includeOrders) {
  const names = Object.keys(FOLDERS);
  if (includeOrders) names.push("orders"); // last, so it reuses copied files

  const r2 = apply ? createR2() : null;
  const copied = new Map(); // old URL -> new URL
  const failed = new Map(); // old URL -> reason
  const backup = [];
  const report = [];
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = path.join(BACKUP_DIR, `cloudinary-backup-${stamp}.json`);

  for (const name of names) {
    const collection = db.collection(name);
    const docs = await collection.find({}).toArray();
    const wanted = new Map(); // URL -> folder
    const matched = [];
    let links = 0;

    for (const doc of docs) {
      let has = false;
      mapUrls(doc, "", (url, field) => {
        has = true;
        links++;
        if (!wanted.has(url)) wanted.set(url, folderFor(name, field));
        return url;
      });
      if (has) matched.push(doc);
    }

    const row = { collection: name, docs: matched.length, links, uniqueFiles: wanted.size };
    report.push(row);
    if (!apply || !matched.length) continue;

    let done = 0;
    for (const [url, folder] of wanted) {
      if (!copied.has(url)) {
        try {
          copied.set(url, await copyToR2(r2, url, folder));
          failed.delete(url);
        } catch (error) {
          failed.set(url, error.message);
        }
      }
      console.log(`${name}: ${++done}/${wanted.size}`);
    }

    const changes = [];
    for (const doc of matched) {
      const oldValues = {};
      const newValues = {};
      for (const [key, value] of Object.entries(doc)) {
        if (key === "_id") continue;
        let changed = false;
        const next = mapUrls(value, key, (url) => {
          if (!copied.has(url)) return url;
          changed = true;
          return copied.get(url);
        });
        if (changed) {
          oldValues[key] = value;
          newValues[key] = next;
        }
      }
      if (Object.keys(newValues).length) {
        changes.push({ collection: name, _id: doc._id, oldValues, newValues });
      }
    }
    row.updated = 0;
    if (!changes.length) continue;

    // Save the backup BEFORE updating this collection
    backup.push(...changes);
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    fs.writeFileSync(backupPath, EJSON.stringify(backup, null, 2, { relaxed: false }));

    const result = await collection.bulkWrite(
      changes.map((c) => ({
        updateOne: { filter: { _id: c._id, ...c.oldValues }, update: { $set: c.newValues } }
      })),
      { ordered: false }
    );
    row.updated = result.modifiedCount;
  }

  console.table(report);
  if (!apply) return console.log("DRY RUN: nothing uploaded or changed.");
  console.log("Files copied:", copied.size, " Failed:", failed.size);
  if (failed.size) console.table([...failed].map(([url, reason]) => ({ url, reason })));
  if (backup.length) console.log("Backup:", backupPath);
}

async function rollback(db, file) {
  const backup = EJSON.parse(fs.readFileSync(file, "utf8"), { relaxed: false });
  let restored = 0;
  for (const item of backup) {
    const result = await db.collection(item.collection).updateOne(
      { _id: item._id, ...item.newValues },
      { $set: item.oldValues }
    );
    restored += result.modifiedCount;
  }
  console.log("Restored:", restored, " Not restored:", backup.length - restored);
}

async function main() {
  try {
    const args = process.argv.slice(2);
    if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI missing in .env");
    await mongoose.connect(process.env.MONGODB_URI);
    const db = mongoose.connection.db;
    console.log("Database:", db.databaseName);

    if (args[0] === "--rollback") await rollback(db, args[1]);
    else await migrate(db, args.includes("--apply"), args.includes("--include-orders"));
  } catch (error) {
    console.error("Failed:", error.message);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}

main();