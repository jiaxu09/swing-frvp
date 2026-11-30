require('dotenv').config();
const { MongoClient } = require('mongodb');

const uri = process.env.mongodb_url || process.env.MONGODB_URL;
const DB_NAME = process.env.MONGODB_DB || 'SwingTrader';

let clientPromise = null;

function getUri() {
  if (!uri) {
    throw new Error('Missing mongodb_url / MONGODB_URL environment variable');
  }
  return uri;
}

async function getDb() {
  if (!clientPromise) {
    const client = new MongoClient(getUri(), { serverSelectionTimeoutMS: 15000 });
    clientPromise = client.connect();
  }
  const client = await clientPromise;
  return client.db(DB_NAME);
}

async function closeDb() {
  if (clientPromise) {
    const client = await clientPromise;
    await client.close();
    clientPromise = null;
  }
}

module.exports = {
  DB_NAME,
  getDb,
  closeDb,
};
