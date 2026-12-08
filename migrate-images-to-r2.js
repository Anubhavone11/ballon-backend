
require("dotenv").config();

const mongoose = require("mongoose");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

// ---------------- CONFIGURATION ----------------

const MONGO_URI = process.env.MONGODB_URI;

const COLLECTION = "products";

const BUCKET = "decoryy-media";

const ENDPOINT =
  "https://39f13437a0d63874474e795f9bd10c0b.r2.cloudflarestorage.com";

const AWS_PROFILE = "decoryy-r2";

const PUBLIC_URL =
  "https://pub-3c76434ea373407e98d3078e17fb7988.r2.dev";

const BACKUP_DIR = path.join(__dirname, "r2-migration-backups");

// ---------------- HELPERS ----------------

function getR2Key(url) {
  if (!url || typeof url !== "string") return null;

  // Already migrated
  if (url.startsWith(PUBLIC_URL + "/")) {
    return null;
  }

  if (!url.includes("res.cloudinary.com")) {
    return null;
  }

  try {
    const pathname = decodeURIComponent(new URL(url).pathname);
    const parts = pathname.split("/").filter(Boolean);

    // Find "decoryy" in the original Cloudinary URL.
    const index = parts.indexOf("decoryy");

    if (index === -1 || index === parts.length - 1) {
      return undefined;
    }

    // R2 backup preserves paths after decoryy/
    return parts.slice(index + 1).join("/");
  } catch {
    return undefined;
  }
}

function toPublicUrl(key) {
  return `${PUBLIC_URL}/${key
    .split("/")
    .map(encodeURIComponent)
    .join("/")}`;
}

function makeBackupName() {
  const timestamp = new Date()
    .toISOString()
    .replace(/[:.]/g, "-");

  return path.join(
    BACKUP_DIR,
    `r2-migration-${timestamp}.json`
  );
}

// Read all existing object keys from the specified bucket.
function getR2ObjectKeys() {
  console.log("Checking objects in Cloudflare R2...");

  const output = execFileSync(
    "aws",
    [
      "s3api",
      "list-objects-v2",
      "--bucket", BUCKET,
      "--endpoint-url", ENDPOINT,
      "--profile", AWS_PROFILE,
      "--output", "json"
    ],
    {
      encoding: "utf8",
      maxBuffer: 50 * 1024 * 1024
    }
  );

  const response = JSON.parse(output);

  return new Set(
    (response.Contents || []).map(item => item.Key)
  );
}

// ---------------- MIGRATION ----------------

async function migrate(applyChanges) {
  if (!MONGO_URI) {
    throw new Error("MONGODB_URI is missing in .env");
  }

  await mongoose.connect(MONGO_URI);

  const collection =
    mongoose.connection.db.collection(COLLECTION);

  const products = await collection.find({
    $or: [
      { image: { $type: "string" } },
      { images: { $type: "array" } }
    ]
  }).toArray();

  console.log("Products found:", products.length);

  const r2Keys = getR2ObjectKeys();

  console.log("R2 objects found:", r2Keys.size);

  const backup = [];
  const operations = [];

  let skipped = 0;
  let missing = 0;

  for (const product of products) {
    const hasImage =
      Object.prototype.hasOwnProperty.call(product, "image");

    const hasImages =
      Object.prototype.hasOwnProperty.call(product, "images");

    const oldImage = product.image;
    const oldImages = product.images;

    let newImage = oldImage;
    let newImages = oldImages;

    let changed = false;
    let invalid = false;

    // Check main image
    if (typeof oldImage === "string") {
      const key = getR2Key(oldImage);

      if (key === undefined) {
        invalid = true;
      } else if (key) {
        if (!r2Keys.has(key)) {
          console.log("Missing R2 image:", key);
          missing++;
          invalid = true;
        } else {
          newImage = toPublicUrl(key);
          changed = true;
        }
      }
    }

    // Check gallery images
    if (Array.isArray(oldImages)) {
      newImages = [];

      for (const url of oldImages) {
        const key = getR2Key(url);

        if (key === undefined) {
          invalid = true;
          newImages.push(url);
          continue;
        }

        if (!key) {
          newImages.push(url);
          continue;
        }

        if (!r2Keys.has(key)) {
          console.log("Missing R2 image:", key);
          missing++;
          invalid = true;
          newImages.push(url);
          continue;
        }

        newImages.push(toPublicUrl(key));
        changed = true;
      }
    }

    // Never partially migrate a product.
    if (invalid || !changed) {
      skipped++;
      continue;
    }

    backup.push({
      _id: product._id.toString(),

      hasImage,
      image: oldImage,

      hasImages,
      images: oldImages,

      newImage,
      newImages
    });

    // Protect against changes made to the document
    // while this migration is running.
    const filter = { _id: product._id };

    filter.image = hasImage
      ? oldImage
      : { $exists: false };

    filter.images = hasImages
      ? oldImages
      : { $exists: false };

    const set = {};

    if (hasImage && newImage !== oldImage) {
      set.image = newImage;
    }

    if (hasImages && JSON.stringify(newImages) !== JSON.stringify(oldImages)) {
      set.images = newImages;
    }

    operations.push({
      updateOne: {
        filter,
        update: { $set: set }
      }
    });
  }

  // Save the original URLs before any database writes.
  fs.mkdirSync(BACKUP_DIR, { recursive: true });

  const backupPath = makeBackupName();

  fs.writeFileSync(
    backupPath,
    JSON.stringify(backup, null, 2),
    "utf8"
  );

  console.log("\n--------------- REPORT ---------------");
  console.log("Products found:", products.length);
  console.log("Products ready:", operations.length);
  console.log("Products skipped:", skipped);
  console.log("Missing R2 objects:", missing);
  console.log("Backup saved:", backupPath);

  if (!applyChanges) {
    console.log("\nDRY RUN: MongoDB was NOT modified.");
    console.log("Run with --apply after reviewing this report.");
    return;
  }

  if (operations.length === 0) {
    console.log("Nothing to migrate.");
    return;
  }

  console.log("\nApplying MongoDB updates...");

  const result = await collection.bulkWrite(
    operations,
    { ordered: false }
  );

  console.log("\n--------------- COMPLETE ---------------");
  console.log("Matched:", result.matchedCount);
  console.log("Modified:", result.modifiedCount);
  console.log("Backup:", backupPath);
  console.log("\nKeep this backup for rollback.");
}

// ---------------- ROLLBACK ----------------

async function rollback(backupPath) {
  if (!MONGO_URI) {
    throw new Error("MONGODB_URI is missing in .env");
  }

  if (!backupPath || !fs.existsSync(backupPath)) {
    throw new Error("Provide a valid migration backup JSON path.");
  }

  await mongoose.connect(MONGO_URI);

  const collection =
    mongoose.connection.db.collection(COLLECTION);

  const backup = JSON.parse(
    fs.readFileSync(backupPath, "utf8")
  );

  let restored = 0;
  let conflicts = 0;

  for (const item of backup) {
    const filter = {
      _id: new mongoose.Types.ObjectId(item._id)
    };

    // Restore only if the current URLs still match
    // what this migration wrote.
    if (item.hasImage) {
      filter.image = item.newImage;
    } else {
      filter.image = { $exists: false };
    }

    if (item.hasImages) {
      filter.images = item.newImages;
    } else {
      filter.images = { $exists: false };
    }

    const set = {};
    const unset = {};

    if (item.hasImage) {
      set.image = item.image;
    } else {
      unset.image = "";
    }

    if (item.hasImages) {
      set.images = item.images;
    } else {
      unset.images = "";
    }

    const update = {};

    if (Object.keys(set).length) update.$set = set;
    if (Object.keys(unset).length) update.$unset = unset;

    const result = await collection.updateOne(filter, update);

    if (result.modifiedCount === 1) {
      restored++;
    } else {
      conflicts++;
    }
  }

  console.log("\n--------------- ROLLBACK REPORT ---------------");
  console.log("Restored:", restored);
  console.log("Conflicts / unchanged:", conflicts);

  console.log("Original Cloudinary URLs restored where safe.");
}

// ---------------- ENTRY POINT ----------------

async function main() {
  try {
    const args = process.argv.slice(2);

    if (args[0] === "--rollback") {
      await rollback(args[1]);
    } else {
      const applyChanges = args.includes("--apply");
      await migrate(applyChanges);
    }
  } catch (error) {
    console.error("\nMigration failed:", error.message);
    process.exitCode = 1;
  } finally {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  }
}

main();
