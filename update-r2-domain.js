
require("dotenv").config();

const mongoose = require("mongoose");
const fs = require("fs");
const path = require("path");

// ---------------- CONFIGURATION ----------------

const MONGO_URI = process.env.MONGODB_URI;
const COLLECTION = "products";

const OLD_DOMAIN =
  "https://pub-3c76434ea373407e98d3078e17fb7988.r2.dev";

const NEW_DOMAIN =
  "https://images.decoryy.com";

const BACKUP_DIR = path.join(
  __dirname,
  "r2-domain-backups"
);

// ---------------- HELPERS ----------------

function replaceDomain(url) {
  if (typeof url !== "string") return url;

  // Replace only the exact old R2 domain.
  if (
    url === OLD_DOMAIN ||
    url.startsWith(OLD_DOMAIN + "/")
  ) {
    return NEW_DOMAIN + url.slice(OLD_DOMAIN.length);
  }

  return url;
}

function createBackupPath() {
  const timestamp = new Date()
    .toISOString()
    .replace(/[:.]/g, "-");

  return path.join(
    BACKUP_DIR,
    `domain-backup-${timestamp}.json`
  );
}

// ---------------- UPDATE ----------------

async function migrate(applyChanges) {
  if (!MONGO_URI) {
    throw new Error("MONGODB_URI missing in .env");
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

  const backup = [];
  const operations = [];

  let changedProducts = 0;
  let changedImages = 0;
  let changedGalleryImages = 0;

  for (const product of products) {
    const oldImage = product.image;
    const oldImages = product.images;

    const newImage = replaceDomain(oldImage);

    const newImages = Array.isArray(oldImages)
      ? oldImages.map(replaceDomain)
      : oldImages;

    const imageChanged = newImage !== oldImage;

    const galleryChanged =
      Array.isArray(oldImages) &&
      newImages.some((url, index) => url !== oldImages[index]);

    if (!imageChanged && !galleryChanged) {
      continue;
    }

    changedProducts++;

    if (imageChanged) changedImages++;

    if (galleryChanged) {
      changedGalleryImages += newImages.filter(
        (url, index) => url !== oldImages[index]
      ).length;
    }

    backup.push({
      _id: product._id.toString(),
      oldImage,
      oldImages,
      newImage,
      newImages
    });

    // Protect against concurrent changes.
    const filter = {
      _id: product._id,
      image: Object.prototype.hasOwnProperty.call(product, "image")
        ? oldImage
        : { $exists: false },
      images: Object.prototype.hasOwnProperty.call(product, "images")
        ? oldImages
        : { $exists: false }
    };

    const set = {};

    if (imageChanged) set.image = newImage;
    if (galleryChanged) set.images = newImages;

    operations.push({
      updateOne: {
        filter,
        update: { $set: set }
      }
    });
  }

  fs.mkdirSync(BACKUP_DIR, { recursive: true });

  const backupPath = createBackupPath();

  fs.writeFileSync(
    backupPath,
    JSON.stringify(backup, null, 2),
    "utf8"
  );

  console.log("\n---------- DOMAIN UPDATE REPORT ----------");
  console.log("Products found:", products.length);
  console.log("Products to update:", changedProducts);
  console.log("Main images to update:", changedImages);
  console.log("Gallery images to update:", changedGalleryImages);
  console.log("Backup:", backupPath);

  if (!applyChanges) {
    console.log("\nDRY RUN: Database not modified.");
    return;
  }

  if (operations.length === 0) {
    console.log("\nNo old R2 URLs found. Nothing to update.");
    return;
  }

  console.log("\nUpdating MongoDB...");

  const result = await collection.bulkWrite(
    operations,
    { ordered: false }
  );

  console.log("\n---------- UPDATE COMPLETE ----------");
  console.log("Matched:", result.matchedCount);
  console.log("Modified:", result.modifiedCount);
  console.log("Backup:", backupPath);
}

// ---------------- ROLLBACK ----------------

async function rollback(backupPath) {
  if (!MONGO_URI) {
    throw new Error("MONGODB_URI missing in .env");
  }

  if (!backupPath || !fs.existsSync(backupPath)) {
    throw new Error("Valid backup JSON path required.");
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

    filter.image =
      item.newImage === undefined
        ? { $exists: false }
        : item.newImage;

    filter.images =
      item.newImages === undefined
        ? { $exists: false }
        : item.newImages;

    const set = {};
    const unset = {};

    if (item.oldImage === undefined) {
      unset.image = "";
    } else {
      set.image = item.oldImage;
    }

    if (item.oldImages === undefined) {
      unset.images = "";
    } else {
      set.images = item.oldImages;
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

  console.log("\n---------- ROLLBACK REPORT ----------");
  console.log("Restored:", restored);
  console.log("Conflicts / unchanged:", conflicts);
}

// ---------------- ENTRY POINT ----------------

async function main() {
  try {
    const args = process.argv.slice(2);

    if (args[0] === "--rollback") {
      await rollback(args[1]);
    } else {
      await migrate(args.includes("--apply"));
    }
  } catch (error) {
    console.error("\nFailed:", error.message);
    process.exitCode = 1;
  } finally {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  }
}

main();
