
require("dotenv").config();

const mongoose = require("mongoose");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

// ---------------- CONFIGURATION ----------------

const MONGO_URI = process.env.MONGODB_URI;

const BUCKET = "decoryy-media";

const ENDPOINT =
  "https://39f13437a0d63874474e795f9bd10c0b.r2.cloudflarestorage.com";

const AWS_PROFILE = "decoryy-r2";

const PUBLIC_URL = "https://images.decoryy.com";

const BACKUP_DIR = path.join(
  __dirname,
  "category-image-backups"
);

// Only these collections will be modified.
const COLLECTIONS = [
  "categories",
  "subcategories"
];

// ---------------- R2 OBJECTS ----------------

function getR2ObjectKeys() {
  console.log("Fetching R2 objects...");

  const keys = new Set();
  let token = null;

  do {
    const args = [
      "s3api",
      "list-objects-v2",
      "--bucket", BUCKET,
      "--endpoint-url", ENDPOINT,
      "--profile", AWS_PROFILE,
      "--output", "json"
    ];

    if (token) {
      args.push("--continuation-token", token);
    }

    const output = execFileSync("aws", args, {
      encoding: "utf8",
      maxBuffer: 50 * 1024 * 1024
    });

    const result = JSON.parse(output);

    for (const object of result.Contents || []) {
      keys.add(object.Key);
    }

    token = result.IsTruncated
      ? result.NextContinuationToken
      : null;

  } while (token);

  return keys;
}

// ---------------- URL MAPPING ----------------

function getCandidateKeys(url) {
  if (typeof url !== "string") return [];

  try {
    const parsed = new URL(url);

    if (!parsed.hostname.endsWith("cloudinary.com")) {
      return [];
    }

    const parts = parsed.pathname
      .split("/")
      .filter(Boolean)
      .map(decodeURIComponent);

    const uploadIndex = parts.indexOf("upload");

    if (uploadIndex === -1) return [];

    let remaining = parts.slice(uploadIndex + 1);

    // Remove Cloudinary version.
    const versionIndex = remaining.findIndex(
      part => /^v\d+$/.test(part)
    );

    if (versionIndex !== -1) {
      remaining = remaining.slice(versionIndex + 1);
    }

    if (remaining.length === 0) return [];

    const candidates = new Set();

    // Original path after upload/version.
    candidates.add(remaining.join("/"));

    // Standard Decoryy structure:
    // decoryy/categories/file.webp
    if (remaining[0] === "decoryy") {
      candidates.add(remaining.slice(1).join("/"));
    }

    // Older folder structure:
    // decoryy-categories/file.webp
    if (remaining[0].startsWith("decoryy-")) {
      candidates.add(
        remaining[0].slice("decoryy-".length) +
        "/" +
        remaining.slice(1).join("/")
      );
    }

    return [...candidates].filter(Boolean);

  } catch {
    return [];
  }
}

function resolveR2Key(url, r2Keys) {
  const candidates = getCandidateKeys(url);

  const matches = candidates.filter(key => r2Keys.has(key));

  // Avoid guessing if multiple objects match.
  if (matches.length > 1) {
    return { status: "ambiguous", matches };
  }

  if (matches.length === 1) {
    return { status: "found", key: matches[0] };
  }

  return {
    status: candidates.length ? "missing" : "unsupported",
    candidates
  };
}

function toPublicUrl(key) {
  return PUBLIC_URL + "/" +
    key.split("/").map(encodeURIComponent).join("/");
}

// ---------------- BACKUP ----------------

function createBackupPath() {
  const timestamp = new Date()
    .toISOString()
    .replace(/[:.]/g, "-");

  return path.join(
    BACKUP_DIR,
    `category-backup-${timestamp}.json`
  );
}

// ---------------- MIGRATION ----------------

async function migrate(applyChanges) {
  if (!MONGO_URI) {
    throw new Error("MONGODB_URI missing in .env");
  }

  await mongoose.connect(MONGO_URI);

  const r2Keys = getR2ObjectKeys();

  console.log("R2 objects found:", r2Keys.size);

  const backup = [];
  const collectionReports = [];

  for (const collectionName of COLLECTIONS) {
    const collection =
      mongoose.connection.db.collection(collectionName);

    const documents = await collection.find({
      image: { $type: "string" }
    }).toArray();

    let ready = 0;
    let missing = 0;
    let unsupported = 0;
    let ambiguous = 0;

    const operations = [];

    console.log(`\nChecking ${collectionName}: ${documents.length} documents`);

    for (const document of documents) {
      const oldImage = document.image;

      if (
        oldImage.startsWith(PUBLIC_URL + "/") ||
        oldImage === PUBLIC_URL
      ) {
        continue;
      }

      const resolution = resolveR2Key(oldImage, r2Keys);

      if (resolution.status === "missing") {
        missing++;
        console.log(
          "MISSING:",
          collectionName,
          document.name,
          resolution.candidates
        );
        continue;
      }

      if (resolution.status === "ambiguous") {
        ambiguous++;
        console.log(
          "AMBIGUOUS:",
          collectionName,
          document.name,
          resolution.matches
        );
        continue;
      }

      if (resolution.status !== "found") {
        unsupported++;
        console.log(
          "UNSUPPORTED:",
          collectionName,
          document.name,
          oldImage
        );
        continue;
      }

      const newImage = toPublicUrl(resolution.key);

      ready++;

      backup.push({
        collection: collectionName,
        _id: document._id.toString(),
        oldImage,
        newImage
      });

      operations.push({
        updateOne: {
          filter: {
            _id: document._id,
            image: oldImage
          },
          update: {
            $set: { image: newImage }
          }
        }
      });
    }

    collectionReports.push({
      collection: collectionName,
      found: documents.length,
      ready,
      missing,
      unsupported,
      ambiguous,
      operations
    });
  }

  fs.mkdirSync(BACKUP_DIR, { recursive: true });

  const backupPath = createBackupPath();

  fs.writeFileSync(
    backupPath,
    JSON.stringify(backup, null, 2),
    "utf8"
  );

  console.log("\n========== MIGRATION REPORT ==========");

  for (const report of collectionReports) {
    console.log(`\n${report.collection.toUpperCase()}`);
    console.log("Documents:", report.found);
    console.log("Ready:", report.ready);
    console.log("Missing R2 images:", report.missing);
    console.log("Unsupported URLs:", report.unsupported);
    console.log("Ambiguous matches:", report.ambiguous);
  }

  console.log("\nBackup:", backupPath);

  const totalReady = collectionReports.reduce(
    (sum, report) => sum + report.ready,
    0
  );

  if (!applyChanges) {
    console.log("\nDRY RUN: MongoDB NOT modified.");
    return;
  }

  if (totalReady === 0) {
    console.log("\nNo images ready for migration.");
    return;
  }

  console.log("\nApplying updates...");

  for (const report of collectionReports) {
    if (report.operations.length === 0) continue;

    const collection =
      mongoose.connection.db.collection(report.collection);

    const result = await collection.bulkWrite(
      report.operations,
      { ordered: false }
    );

    console.log(`\n${report.collection}:`);
    console.log("Matched:", result.matchedCount);
    console.log("Modified:", result.modifiedCount);
  }

  console.log("\n========== MIGRATION COMPLETE ==========");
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

  const backup = JSON.parse(
    fs.readFileSync(backupPath, "utf8")
  );

  let restored = 0;
  let conflicts = 0;

  for (const item of backup) {
    const collection =
      mongoose.connection.db.collection(item.collection);

    const result = await collection.updateOne(
      {
        _id: new mongoose.Types.ObjectId(item._id),
        image: item.newImage
      },
      {
        $set: { image: item.oldImage }
      }
    );

    if (result.modifiedCount === 1) {
      restored++;
    } else {
      conflicts++;
    }
  }

  console.log("\n========== ROLLBACK REPORT ==========");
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
    console.error("\nMigration failed:", error.message);
    process.exitCode = 1;
  } finally {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  }
}

main();
