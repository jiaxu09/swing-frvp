/**
 * One-off inspection script: connect to the user's MongoDB cluster using the
 * URI from .env (never printed), list databases/collections, and dump a
 * small sample of whatever collection looks like "key levels" so we can
 * understand its schema before writing a real comparison script.
 *
 * Usage: node scripts/inspect_mongo.js
 */
require('dotenv').config();
const { MongoClient } = require('mongodb');

const uri = process.env.mongodb_url || process.env.MONGODB_URL;

if (!uri) {
  console.error('No mongodb_url found in .env');
  process.exit(1);
}

async function main() {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 });
  try {
    await client.connect();
    console.log('Connected OK.');

    const adminDb = client.db().admin();
    const { databases } = await adminDb.listDatabases();
    console.log('\nDatabases:');
    for (const d of databases) {
      console.log(`  - ${d.name} (${(d.sizeOnDisk / 1024).toFixed(1)} KB)`);
    }

    for (const dbInfo of databases) {
      if (['admin', 'local', 'config'].includes(dbInfo.name)) continue;
      const db = client.db(dbInfo.name);
      const collections = await db.listCollections().toArray();
      console.log(`\nDatabase "${dbInfo.name}" collections:`);
      for (const c of collections) {
        const count = await db.collection(c.name).countDocuments();
        console.log(`  - ${c.name} (${count} docs)`);
      }

      // Look for anything that smells like "key levels"
      for (const c of collections) {
        const nameLower = c.name.toLowerCase();
        if (nameLower.includes('level') || nameLower.includes('key') || nameLower.includes('frvp') || nameLower.includes('vah') || nameLower.includes('val') || nameLower.includes('poc')) {
          console.log(`\n--- Sample docs from "${dbInfo.name}.${c.name}" ---`);
          const docs = await db.collection(c.name).find({}).limit(3).toArray();
          console.log(JSON.stringify(docs, null, 2));
        }
      }
    }
  } finally {
    await client.close();
  }
}

main().catch(err => {
  console.error('Connection/inspection failed:', err.message);
  process.exit(1);
});
