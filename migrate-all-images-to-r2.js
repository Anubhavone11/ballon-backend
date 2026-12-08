
require("dotenv").config();

const mongoose = require("mongoose");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const BUCKET = "decoryy-media";
const ENDPOINT =
  "https://39f13437a0d63874474e795f9bd10c0b.r2.cloudflarestorage.com";
const PROFILE = "decoryy-r2";

const PUBLIC_URL = "https://images.decoryy.com";

const BACKUP_DIR = path.join(__dirname, "all-image-migration-backups");

// Collection aliases are matched without case, spaces or underscores.
const COLLECTION_ALIASES = [
  ["categories"],
  ["subcategories", "subCategories"],
  ["addons", "addOns", "addon"],
  ["banners", "banner"],
  ["herocarousels", "heroCarousels", "heroCarousel", "hero_carousels"]
];

function normalizeName(name) {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function getExistingCollections() {
  const names = mongoose.connection.db
    .listCollections({}, { nameOnly: true })
    .toArray();

  return names;
}

function getR2Objects() {
  console.log("Fetching R2 objects...");

  const output = execFileSync(
    "aws",
    [
      "s3api",
      "list-objects-v2",
      "--bucket", BUCKET,
      "--endpoint-url", ENDPOINT,
      "--profile", PROFILE,
      "--output", "json"
    ],
    { encoding: "utf8", maxBuffer: 50 * 1024 * 1024 }
  );

  const data = JSON.parse(output);
  const keys = new Set((data.Contents || []).map(item => item.Key));

  console.log("R2 objects found:", keys.size);
  return keys;
}

function getCloudinaryKey(url) {
  try {
    const parsed = new URL(url);

    if (!parsed.hostname.endsWith("cloudinary.com")) return null;

    const parts = parsed.pathname.split("/").filter(Boolean);
    const uploadIndex = parts.indexOf("upload");

    if (uploadIndex === -1) return null;

    const remaining = parts.slice(uploadIndex + 1);

    // Find Cloudinary version, e.g. v1790012127.
    const versionIndex = remaining.findIndex(part =>
      /^v\d+$/.test(part)
    );

    if (versionIndex !== -1) {
      return remaining.slice(versionIndex + 1).join("/");
    }

    // Fallback for URLs without a version segment.
    return remaining.slice(1).join("/");
  } catch {
    return null;
  }
}

function getCandidateKeys(url) {
  const originalKey = getCloudinaryKey(url);

  if (!originalKey) return [];

  const candidates = new Set([originalKey]);

  // Also check paths without the decoryy/ prefix.
  if (originalKey.startsWith("decoryy/")) {
    candidates.add(originalKey.replace(/^decoryy\//, ""));
  }

  // Handle older folder naming such as decoryy-categories/.
  if (originalKey.startsWith("decoryy-")) {
    candidates.add(originalKey.replace(/^decoryy-/, ""));
  }

  return [...candidates];
}

function resolveR2Url(url, r2Keys) {
  const candidates = getCandidateKeys(url);

  for (const key of candidates) {
    if (r2Keys.has(key)) {
      return `${PUBLIC_URL}/${key}`;
    }
  }

  return null;
}

// Finds Cloudinary URLs in nested objects and arrays.
function scanDocument(value, r2Keys, currentPath = "", changes = {}) {
  if (typeof value === "string") {
    if (value.includes("res.cloudinary.com")) {
      const newUrl = resolveR2Url(value, r2Keys);

      if (newUrl && newUrl !== value) {
        changes[currentPath] = {
          oldValue: value,
          newValue: newUrl
        };
      } else if (!newUrl) {
        console.log("MISSING R2 IMAGE:", value);
      }
    }

    return changes;
  }

  if (!value || typeof value !== "object" || value instanceof Date) {
    return changes;
  }

  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      const nextPath = currentPath
        ? `${currentPath}.${index}`
        : String(index);

      scanDocument(item, r2Keys, nextPath, changes);
    });

    return changes;
  }

  // Skip MongoDB ObjectIds and other BSON special objects.
  if (value._bsontype || value.constructor?.name === "ObjectId") {
    return changes;
  }

  for (const [key, child] of Object.entries(value)) {
    if (key === "_id" || key === "__v") continue;

    const nextPath = currentPath
      ? `${currentPath}.${key}`
      : key;

    scanDocument(child, r2Keys, nextPath, changes);
  }

  return changes;
}

function getMatchedCollections(existingNames) {
  const result = [];

  for (const aliases of COLLECTION_ALIASES) {
    const matched = existingNames.find(item =>
      aliases.some(alias =>
        normalizeName(alias) === normalizeName(item.name)
      )
    );

    if (matched) {
      result.push(matched.name);
    } else {
      console.log("COLLECTION NOT FOUND:", aliases.join(" / "));
    }
  }

  return result;
}

function makeBackupPath() {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });

  const timestamp = new Date()
    .toISOString()
    .replace(/[:.]/g, "-");

  return path.join(
    BACKUP_DIR,
    `all-images-backup-${timestamp}.json`
  );
}

async function rollback(backupPath) {
  if (!backupPath || !fs.existsSync(backupPath)) {
    throw new Error("Backup file not found: " + backupPath);
  }

  const backup = JSON.parse(fs.readFileSync(backupPath, "utf8"));

  console.log("Rollback records:", backup.length);

  let restored = 0;

  for (const item of backup) {
    const id = /^[a-f\d]{24}$/i.test(item.id)
      ? new mongoose.Types.ObjectId(item.id)
      : item.id;

    const oldValues = {};

    for (const [field, values] of Object.entries(item.fields)) {
      oldValues[field] = values.oldValue;
    }

    const result = await mongoose.connection.db
      .collection(item.collection)
      .updateOne({ _id: id }, { $set: oldValues });

    restored += result.modifiedCount;
  }

  console.log("Rollback completed.");
  console.log("Documents restored:", restored);
}

async function main() {
  if (!process.env.MONGODB_URI) {
    throw new Error("MONGODB_URI missing in .env");
  }

  await mongoose.connect(process.env.MONGODB_URI);

  console.log("MongoDB connected.");

  const rollbackIndex = process.argv.indexOf("--rollback");

  if (rollbackIndex !== -1) {
    const backupPath = process.argv[rollbackIndex + 1];

    await rollback(backupPath);
    await mongoose.disconnect();
    return;
  }

  const apply = process.argv.includes("--apply");

  const existingNames = await getExistingCollections();
  const collections = getMatchedCollections(existingNames);

  console.log("\nCollections selected:", collections);

  const r2Keys = getR2Objects();

  const backupRecords = [];

  let totalDocuments = 0;
  let readyDocuments = 0;
  let totalUrls = 0;
  let missingDocuments = 0;

  for (const collectionName of collections) {
    const collection = mongoose.connection.db.collection(collectionName);
    const documents = await collection.find({}).toArray();

    console.log(`\nChecking ${collectionName}: ${documents.length} documents`);

    totalDocuments += documents.length;

    for (const doc of documents) {
      const changes = scanDocument(doc, r2Keys);

      const fieldNames = Object.keys(changes);

      if (!fieldNames.length) continue;

      readyDocuments++;
      totalUrls += fieldNames.length;

      backupRecords.push({
        collection: collectionName,
        id: String(doc._id),
        fields: changes
      });

      console.log(
        `READY: ${collectionName} | ${doc.name || doc.title || doc._id} | ${fieldNames.length} image(s)`
      );
    }
  }

  const backupPath = makeBackupPath();

  // Save backup before any database changes.
  fs.writeFileSync(
    backupPath,
    JSON.stringify(backupRecords, null, 2)
  );

  console.log("\n========== MIGRATION REPORT ==========");
  console.log("Collections checked:", collections.length);
  console.log("Total documents scanned:", totalDocuments);
  console.log("Documents ready:", readyDocuments);
  console.log("Image URLs ready:", totalUrls);
  console.log("Backup:", backupPath);

  if (!apply) {
    console.log("\nDRY RUN: MongoDB NOT modified.");
    console.log("Review the report, then run with --apply.");
    await mongoose.disconnect();
    return;
  }

  console.log("\nApplying image URL updates...");

  let modified = 0;

  for (const item of backupRecords) {
    const setValues = {};

    for (const [field, values] of Object.entries(item.fields)) {
      setValues[field] = values.newValue;
    }

    const id = /^[a-f\d]{24}$/i.test(item.id)
      ? new mongoose.Types.ObjectId(item.id)
      : item.id;

    const result = await mongoose.connection.db
      .collection(item.collection)
      .updateOne({ _id: id }, { $set: setValues });

    modified += result.modifiedCount;
  }

  console.log("\n========== MIGRATION COMPLETE ==========");
  console.log("Documents modified:", modified);
  console.log("Image URLs processed:", totalUrls);
  console.log("Backup:", backupPath);

  await mongoose.disconnect();
}

main().catch(async error => {
  console.error("\nMigration failed:", error);

  try {
    await mongoose.disconnect();
  } catch {}

  process.exit(1);
});
