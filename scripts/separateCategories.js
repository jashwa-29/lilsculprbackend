/**
 * Labels existing categories as "shop" or "gallery" based on what uses them.
 * Never deletes categories, products or gallery items.
 *
 *   node scripts/separateCategories.js            preview only, changes nothing
 *   node scripts/separateCategories.js --apply    save the labels
 *
 * --apply also replaces the old "name must be unique" index, so the same name
 * can be used once in each list. Safe to run more than once.
 */
require('dotenv').config();
const mongoose = require('mongoose');
const Category = require('../models/Category.model');
const Product = require('../models/Product.model');
const GalleryItem = require('../models/GalleryItem.model');

const pickType = (products, galleryItems) => {
  if (products > 0 && galleryItems === 0) return 'shop';
  if (galleryItems > 0 && products === 0) return 'gallery';
  return null; // used by both or by neither: a person has to decide
};

async function run(apply) {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI is not set');
  await mongoose.connect(uri, { autoIndex: false });
  console.log(apply ? 'Applying labels\n' : 'PREVIEW ONLY: nothing will be changed\n');

  for (const cat of await Category.find({ type: null }).sort({ name: 1 })) {
    const products = await Product.countDocuments({ category: cat._id });
    const galleryItems = await GalleryItem.countDocuments({ category: cat._id });
    const type = pickType(products, galleryItems);
    console.log(`${cat.name}: ${products} products, ${galleryItems} gallery items -> ${type || 'SKIPPED (used by both or neither, stays in both lists)'}`);
    if (apply && type) await Category.updateOne({ _id: cat._id }, { $set: { type } });
  }

  if (apply) {
    await Category.createIndexes();
    const indexes = await Category.collection.indexes();
    if (indexes.some((i) => i.name === 'name_1')) await Category.collection.dropIndex('name_1');
    console.log('\nDone.');
  } else {
    console.log('\nRun again with --apply to save.');
  }
}

if (require.main === module) {
  run(process.argv.includes('--apply'))
    .catch((err) => { console.error('Failed:', err.message); process.exitCode = 1; })
    .finally(() => mongoose.disconnect());
}

module.exports = { pickType };
